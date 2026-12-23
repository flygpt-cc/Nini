"""Agent-side half of the Runtime Adapter protocol (contract §25).

A Personal Agent subclasses :class:`AdapterServer`, implements the eight
capability hooks below (``snapshot`` has a working default), then calls
``run_stdio()`` from ``--nini-adapter`` (or ``run_ws(url)`` for a socket):

```python
class MyAgent(AdapterServer):
    async def list_sessions(self, limit=50): ...
    async def create_session(self, *, title=None, cwd=None, model=None): ...
    async def get_session(self, session_id): ...
    async def delete_session(self, session_id): ...
    async def list_messages(self, session_id, *, limit=200, before=None): ...
    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None): ...
    async def abort(self, session_id): ...
    async def resolve_permission(
        self, request_id, decision, *, scope="once", tool=None, by=None
    ): ...

asyncio.run(MyAgent().run_stdio())
```

The base class owns everything that must not differ between agents: framing,
``initialize``/``shutdown``, error codes, and the durable event ``seq``.
Methods are dispatched concurrently (a ``prompt`` that streams in the
background does not block ``abort``), so hooks must be coroutines.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import logging
import os
import sys
import threading
import uuid
from abc import ABC, abstractmethod
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from typing import Any
from urllib.parse import urlparse

from nini_protocol import Message as WireMessage
from nini_protocol import Session as WireSession

from .protocol import (
    ADAPTER_FAILED,
    ADAPTER_PROTOCOL,
    INVALID_PARAMS,
    INVALID_REQUEST,
    METHOD_NOT_FOUND,
    METHODS,
    PARSE_ERROR,
    SESSION_NOT_FOUND,
    AdapterError,
    SessionNotFound,
    decode,
    error,
    messages_to_wire,
    notification,
    optional_int,
    optional_list,
    optional_str,
    params_of,
    require_str,
    result,
    session_to_wire,
)
from .seq import SeqStore
from .signature import can_pass, note_drop, params, will_handle

log = logging.getLogger("nini_adapter.server")

JSONRPC = "2.0"
BACKLOG_LIMIT = 1000
DEFAULT_CAPABILITIES: dict[str, Any] = {"tools": True, "pty": False, "resume": True}
PINNED_LIMIT = 50
"""Contract §32: at most this many pinned sessions in one `pinned` block."""
SESSION_TITLE_MAX = 200
"""Contract §35: a session title is `strip()`ed to 1..200 characters."""


def _overrides(cls: type[Any], name: str, base: type[Any]) -> bool:
    """True when ``cls`` replaces ``base.name`` (i.e. implements that hook)."""
    return getattr(cls, name, None) is not getattr(base, name, None)


class AdapterServer(ABC):
    """Base class for a Nini adapter: one agent, one process, nine methods."""

    #: What this agent can do. ``pty`` is whether the *agent* owns a terminal;
    #: the daemon serves files/PTY itself when it is false (contract §25 table).
    capabilities: Mapping[str, Any] = DEFAULT_CAPABILITIES

    def __init__(
        self,
        *,
        name: str | None = None,
        version: str = "0.1.0",
        capabilities: Mapping[str, Any] | None = None,
        seq_path: str | None = None,
        workspace: str | None = None,
        request_id_factory: Callable[[], str] | None = None,
    ) -> None:
        self.name = name or type(self).__name__
        self.version = version
        if capabilities is not None:
            self.capabilities = dict(capabilities)
        self.workspace = workspace
        self.seq_store = SeqStore(seq_path)
        self._id = request_id_factory or (lambda: uuid.uuid4().hex[:12])
        self._write_lock = asyncio.Lock()
        self._sender: Callable[[str], Awaitable[None]] | None = None
        self._backlog: deque[str] = deque(maxlen=BACKLOG_LIMIT)
        self._stopped = asyncio.Event()
        self._pump_tasks: set[asyncio.Task[Any]] = set()
        #: Last ``initialize`` params, for subclasses that want the workspace.
        self.initialize_params: dict[str, Any] = {}
        self.client: dict[str, Any] = {}
        self.requests_served = 0
        #: Whether the subclass's ``list_sessions`` knows the §33 scope keywords.
        #: Cached once: the override is fixed at class definition time, and the
        #: probe decides whether to push `include`/`parent_id` down or filter here.
        self._list_sessions_scoped = {"include_all", "parent_id"} <= params(
            type(self).list_sessions
        )

    # --------------------------------------------------------------- lifecycle
    @property
    def seq(self) -> int:
        """Last emitted event seq (0 before the first event)."""
        return self.seq_store.current

    @property
    def stopped(self) -> bool:
        return self._stopped.is_set()

    async def run_stdio(
        self,
        *,
        stdin: Any = None,
        stdout: Any = None,
        background: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        """Serve newline-delimited JSON-RPC on stdin/stdout until ``shutdown``/EOF."""
        reader = stdin if stdin is not None else getattr(sys.stdin, "buffer", sys.stdin)
        writer = stdout if stdout is not None else getattr(sys.stdout, "buffer", sys.stdout)
        sender = _StreamSender(writer)
        self._attach(sender.send)
        bg = asyncio.create_task(background()) if background is not None else None
        try:
            self._startup()
            async for line in _stdin_lines(reader):
                if self._stopped.is_set():
                    break
                if isinstance(line, str):
                    line = line.encode("utf-8")
                await self._on_line(line)
        finally:
            await self._shutdown(bg)

    async def run_ws(
        self,
        url: str,
        *,
        serve: bool = True,
        host: str | None = None,
        port: int | None = None,
        background: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        """Serve (default) or attach to a WebSocket carrying the same frames.

        ``serve=True`` binds the address in *url* (``ws://127.0.0.1:7788/adapter``)
        — this is what ``[runtime] url = ...`` in ``~/.nini/config.toml`` points at.
        ``serve=False`` dials *url* instead (agent behind an existing server).
        """
        from websockets.asyncio.client import connect
        from websockets.asyncio.server import serve as ws_serve

        parsed = urlparse(url)
        if serve:
            bind_host = host or parsed.hostname or "127.0.0.1"
            bind_port = port or parsed.port or 7788
            self._startup()
            async with ws_serve(self._ws_handler, bind_host, bind_port):
                log.info("adapter %s listening on ws://%s:%s", self.name, bind_host, bind_port)
                await self._stopped.wait()
            await self._shutdown(None)
            return

        self._startup()
        bg = asyncio.create_task(background()) if background is not None else None
        try:
            async with connect(url, max_size=None) as socket:
                self._attach(socket.send)
                async for raw in socket:
                    if self._stopped.is_set():
                        break
                    await self._on_line(raw)
        finally:
            await self._shutdown(bg)

    async def _ws_handler(self, socket: Any) -> None:
        self._attach(socket.send)
        try:
            async for raw in socket:
                if self._stopped.is_set():
                    break
                await self._on_line(raw)
        except Exception:  # pragma: no cover - transport level, host reconnects
            log.warning("adapter websocket closed", exc_info=True)

    def _startup(self) -> None:
        self._stopped.clear()

    async def _shutdown(self, background: asyncio.Task[Any] | None) -> None:
        self._stopped.set()
        for task in list(self._pump_tasks):
            task.cancel()
        self._pump_tasks.clear()
        if background is not None:
            background.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await background
        await self.on_shutdown()

    async def on_shutdown(self) -> None:  # noqa: B027 - optional hook, not abstract
        """Hook: cancel turns, flush state. Runs once when the transport ends."""

    def _attach(self, sender: Callable[[str], Awaitable[None]]) -> None:
        """Bind the transport; frames buffered before it existed are drained in order."""
        self._sender = sender

    # ------------------------------------------------------------------ events
    async def emit(
        self,
        type_: str,
        session: str | None = None,
        data: Mapping[str, Any] | None = None,
    ) -> int:
        """Push one event to the host; returns the adapter-side ``seq``.

        The seq is persisted *before* the frame is written, so after a crash the
        adapter may repeat a number (host dedupes) but never skip one.
        """
        seq = self.seq_store.next()
        frame = notification(
            "event",
            {"seq": seq, "type": type_, "session": session, "data": dict(data or {})},
        )
        await self._send(frame)
        return seq

    def new_id(self, prefix: str) -> str:
        return f"{prefix}_{self._id()}"

    # ------------------------------------------------------------------ frames
    async def _raw_send(self, text: str) -> None:
        sender = self._sender
        if sender is None:
            if len(self._backlog) == self._backlog.maxlen:
                self._backlog.popleft()
            self._backlog.append(text)
            return
        async with self._write_lock:
            # Draining inside the lock keeps a pre-transport event ahead of the
            # first live one instead of racing it through create_task().
            while self._backlog:
                await sender(self._backlog.popleft())
            await sender(text)

    async def _send(self, frame: Mapping[str, Any]) -> None:
        await self._raw_send(json.dumps(frame, ensure_ascii=False, separators=(",", ":")))

    async def _on_line(self, line: bytes | str) -> None:
        try:
            frame = decode(line)
        except AdapterError as exc:
            await self._send(error(None, exc.code, str(exc), exc.data))
            return
        if "method" in frame and "id" in frame:
            await self._handle_request(frame)
        elif "method" in frame:
            await self._handle_notification(frame)
        elif "id" in frame:
            pass  # a response to a host-originated notification: nothing to do
        else:
            await self._send(error(None, INVALID_REQUEST, "frame has no method and no id"))

    async def _handle_notification(self, frame: Mapping[str, Any]) -> None:
        method = frame.get("method")
        if method in {"initialize", "shutdown"}:
            return  # notification form is invalid but harmless; never crash on it
        log.debug("ignoring adapter notification %r", method)

    async def _handle_request(self, frame: Mapping[str, Any]) -> None:
        request_id = frame.get("id")
        method = frame.get("method")
        assert isinstance(method, str)
        handler = _HANDLERS.get(method)
        try:
            if handler is None:
                raise AdapterError(f"unknown method {method!r}", code=METHOD_NOT_FOUND)
            params = params_of(frame)
            payload = await getattr(self, handler)(params)
        except AdapterError as exc:
            await self._send(error(request_id, exc.code, str(exc), exc.data))
        except (LookupError, KeyError) as exc:
            await self._send(
                error(
                    request_id,
                    SESSION_NOT_FOUND,
                    str(exc) or "not found",
                    {"code": "session_not_found"},
                )
            )
        except (ValueError, TypeError) as exc:
            await self._send(error(request_id, INVALID_PARAMS, str(exc) or "invalid params"))
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # never let one bad call kill the adapter
            log.exception("adapter method %s failed", method)
            await self._send(error(request_id, ADAPTER_FAILED, f"{type(exc).__name__}: {exc}"))
        else:
            self.requests_served += 1
            await self._send(result(request_id, payload))

    # ------------------------------------------------------- built-in methods
    async def _rpc_initialize(self, params: dict[str, Any]) -> dict[str, Any]:
        protocol = params.get("protocol")
        if protocol is not None and protocol != ADAPTER_PROTOCOL:
            raise AdapterError(
                f"unsupported adapter protocol {protocol!r} "
                f"(this adapter speaks {ADAPTER_PROTOCOL})",
                code=INVALID_PARAMS,
                data={"supported": ADAPTER_PROTOCOL},
            )
        self.initialize_params = dict(params)
        client = params.get("client")
        self.client = dict(client) if isinstance(client, Mapping) else {}
        if self.workspace is None and isinstance(params.get("workspace"), str):
            self.workspace = params["workspace"]
        response: dict[str, Any] = {
            "name": self.name,
            "version": self.version,
            "capabilities": self.capabilities_for_wire(),
        }
        extra = await self.on_initialize(params)
        if isinstance(extra, Mapping):
            response.update(dict(extra))
        return response

    async def on_initialize(self, params: Mapping[str, Any]) -> Mapping[str, Any] | None:
        """Hook: add fields (e.g. ``model``) to the ``initialize`` result."""
        return None

    async def _rpc_shutdown(self, params: dict[str, Any]) -> dict[str, Any]:
        self._stopped.set()
        return {"ok": True}

    async def _rpc_sessions_list(self, params: dict[str, Any]) -> dict[str, Any]:
        """Contract §33: root-only by default, one aggregate summary per page.

        ``include`` is ``root`` (default) or ``all``; ``parent_id`` asks for one
        parent's direct children. Both mirror ``GET /api/sessions`` so a client
        parses one shape whether it is talking REST or RPC.

        The result carries the `pinned` block next to `items` (contract §32):
        pinned sessions are lifted out of `items` by the engine already, and a
        pinned *subagent* is never filtered out by the root-only default — a pin
        is an explicit user decision, so it must come back.
        """
        limit = optional_int(params, "limit", 50) or 50
        include_all, parent_id = _session_scope(params)
        sessions = await self._list_sessions_for(
            limit, include_all=include_all, parent_id=parent_id
        )
        items = _scope_items(
            [session_to_wire(item) for item in sessions],
            include_all=include_all,
            parent_id=parent_id,
        )
        await self._attach_summaries(items)
        pinned = await self._pinned_payload()
        return {"items": items, "pinned": pinned}

    async def _rpc_sessions_pinned(self, params: dict[str, Any]) -> dict[str, Any]:
        """The `pinned` block on its own (contract §32), for a cheap refresh."""
        limit = optional_int(params, "limit", PINNED_LIMIT) or PINNED_LIMIT
        return {"items": await self._pinned_payload(limit)}

    async def _rpc_sessions_create(self, params: dict[str, Any]) -> dict[str, Any]:
        session = await self.create_session(
            title=optional_str(params, "title"),
            cwd=optional_str(params, "cwd"),
            model=optional_str(params, "model"),
        )
        return session_to_wire(session)

    async def _rpc_sessions_get(self, params: dict[str, Any]) -> dict[str, Any]:
        payload = session_to_wire(await self.get_session(require_str(params, "id")))
        await self._attach_summaries([payload])
        return payload

    async def _rpc_sessions_pin(self, params: dict[str, Any]) -> dict[str, Any]:
        """Pin/unpin (contract §32): ``{id, pinned?}`` → ``{ok, session}``.

        Mirrors ``POST|DELETE /api/sessions/{id}/pin``; the agent owns the store,
        so the adapter only translates. An agent that cannot pin leaves
        :meth:`set_pin` unimplemented and does not advertise ``sessions.pin``.
        """
        session_id = require_str(params, "id")
        pinned = params.get("pinned", True)
        if not isinstance(pinned, bool):
            raise AdapterError("pinned must be a boolean", code=INVALID_PARAMS)
        payload = session_to_wire(await self.set_pin(session_id, pinned=pinned))
        await self._attach_summaries([payload])
        return {"ok": True, "session": payload}

    async def _rpc_sessions_rename(self, params: dict[str, Any]) -> dict[str, Any]:
        """Rename a session (contract §35): ``{id, title}`` → ``{session}``.

        Mirrors ``PATCH /api/sessions/{id}``; the agent owns the store, so the
        adapter only translates and validates the title the contract documents
        (strip → 1..200). Only the title changes — `updated_at` stays put. An
        agent without the hook keeps the base ``METHOD_NOT_FOUND`` and never
        advertises ``sessions.rename``.
        """
        session_id = require_str(params, "id")
        raw = params.get("title")
        if not isinstance(raw, str):
            raise AdapterError("title must be a string", code=INVALID_PARAMS)
        title = raw.strip()
        if not 1 <= len(title) <= SESSION_TITLE_MAX:
            raise AdapterError(
                f"title must be 1..{SESSION_TITLE_MAX} characters after trimming",
                code=INVALID_PARAMS,
            )
        payload = session_to_wire(await self.rename_session(session_id, title))
        await self._attach_summaries([payload])
        return {"session": payload}

    async def _rpc_sessions_cwd(self, params: dict[str, Any]) -> dict[str, Any]:
        """Move a session to another project directory (R2): ``{id, cwd}`` → ``{session}``.

        Mirrors ``PATCH /api/sessions/{id} {"cwd": …}``; the agent owns the
        workspace, so the adapter only validates the non-empty path and
        translates. An agent without :meth:`update_session` keeps the base
        ``METHOD_NOT_FOUND`` and never advertises ``sessions.cwd``.
        """
        session_id = require_str(params, "id")
        raw = params.get("cwd")
        if not isinstance(raw, str):
            raise AdapterError("cwd must be a string", code=INVALID_PARAMS)
        cwd = raw.strip()
        if not cwd:
            raise AdapterError("cwd must be a non-empty path", code=INVALID_PARAMS)
        payload = session_to_wire(await self.update_session(session_id, cwd=cwd))
        await self._attach_summaries([payload])
        return {"session": payload}

    async def _rpc_sessions_model(self, params: dict[str, Any]) -> dict[str, Any]:
        """Switch one session's future turns to ``provider/model`` (contract §35.5).

        ``{id, model}`` → ``{session}``. The agent owns the session row, so this
        only validates the non-empty ref and translates; an agent that cannot
        offer a model config option leaves :meth:`set_session_model`
        unimplemented, keeps ``-32601``, and never advertises ``sessions.model``.
        `updated_at` / `pinned_at` / `status` are the agent's to preserve — the
        contract requires them byte-identical.
        """
        session_id = require_str(params, "id")
        raw = params.get("model")
        if not isinstance(raw, str):
            raise AdapterError("model must be a string", code=INVALID_PARAMS)
        ref = raw.strip()
        if not ref:
            raise AdapterError("model must be a non-empty provider/model", code=INVALID_PARAMS)
        payload = session_to_wire(await self.set_session_model(session_id, ref))
        await self._attach_summaries([payload])
        return {"session": payload}

    async def _rpc_sessions_remote(self, params: dict[str, Any]) -> dict[str, Any]:
        """``sessions.remote``: the agent's **own** sessions, paged (additive).

        Only an agent that overrides :meth:`remote_sessions` answers this and
        advertises ``sessions.remote``; a stock adapter keeps ``-32601``. The
        page shape mirrors ``GET /api/sessions`` (`has_more` / `next_before`) so
        a client parses one envelope whether the rows are Nini's or the agent's.

        ``cwd`` scopes the list to sessions under that directory. A hook that
        predates the parameter still works: the page is filtered here as well
        (the same defensive rule :func:`_scope_items` applies to §33).

        Two additive parameters are forwarded the same way — only to a hook that
        declares them, so an older adapter keeps answering exactly as before:

        * ``scope`` — ``"workspace"`` (default) or ``"all"``. ``"all"`` means
          "do not filter by ``cwd`` at all"; that is the only way to say it,
          because ``cwd=None`` alone means "not given" (an omitted argument is
          not an opt-out). Anything else is ``-32602``.
        * ``include_subagents`` — the ACP bridge's debug switch (its child
          sessions are hidden by default).
        """
        limit = optional_int(params, "limit", 50) or 50
        before = params.get("before")
        if before is not None and not isinstance(before, str):
            raise AdapterError("before must be a string cursor", code=INVALID_PARAMS)
        raw_cwd = params.get("cwd")
        if raw_cwd is not None and not isinstance(raw_cwd, str):
            raise AdapterError("cwd must be a string path", code=INVALID_PARAMS)
        raw_scope = params.get("scope")
        if raw_scope is not None and not isinstance(raw_scope, str):
            raise AdapterError("scope must be 'workspace' or 'all'", code=INVALID_PARAMS)
        scope = (raw_scope or "workspace").strip().lower()
        if scope not in ("workspace", "all"):
            raise AdapterError("scope must be 'workspace' or 'all'", code=INVALID_PARAMS)
        raw_subagents = params.get("include_subagents")
        if raw_subagents is not None and not isinstance(raw_subagents, bool):
            raise AdapterError("include_subagents must be a boolean", code=INVALID_PARAMS)
        cwd = (raw_cwd or "").strip() or None
        remote = type(self).remote_sessions
        options: dict[str, Any] = {"before": before}
        if can_pass(remote, "cwd"):
            options["cwd"] = cwd
        if can_pass(remote, "scope"):
            options["scope"] = scope
        if raw_subagents is not None and can_pass(remote, "include_subagents"):
            options["include_subagents"] = raw_subagents
        if not can_pass(remote, "cwd"):
            log.debug("remote_sessions does not accept cwd; filtering the page here")
        result = await self.remote_sessions(limit, **options)
        payload = dict(result) if isinstance(result, Mapping) else {}
        items = [dict(item) for item in payload.get("items") or () if isinstance(item, Mapping)]
        if cwd is not None and scope != "all":
            # Defensive net for a hook that predates `cwd`: it may have paged
            # without the scope, so this page can come back short (the rows it
            # dropped are out of scope anyway; the client's next page resumes
            # from the upstream cursor). An agent that honours `cwd` filters
            # *before* paging and never hits this branch — and a caller that
            # asked for `scope="all"` is never re-filtered here.
            items = [item for item in items if _under_path(item.get("cwd"), cwd)]
        return {
            "items": items,
            "has_more": bool(payload.get("has_more", False)),
            "next_before": payload.get("next_before"),
        }

    async def _rpc_sessions_adopt(self, params: dict[str, Any]) -> dict[str, Any]:
        """``sessions.adopt``: import one of the agent's sessions as a Nini one.

        ``{id, title?, cwd?}`` → ``{session, already}``. ``already`` tells the
        client nothing was created (the agent, or Nini, already owned this id),
        which makes the call safe to retry after a dropped connection.
        """
        session_id = require_str(params, "id")
        outcome = await self.adopt_session(
            session_id,
            title=optional_str(params, "title"),
            cwd=optional_str(params, "cwd"),
        )
        if isinstance(outcome, tuple) and len(outcome) == 2:
            session, already = outcome
        else:  # a sloppy hook that returns the bare session
            session, already = outcome, False
        payload = session_to_wire(session)
        await self._attach_summaries([payload])
        return {"session": payload, "already": bool(already)}

    async def _rpc_console_log_page(self, params: dict[str, Any]) -> dict[str, Any]:
        """``console.log`` (T1375): one page of `/consolelog` history.

        ``{session, limit?, before?}`` → ``{items, has_more, next_before,
        source?}``, newest first. Mirrors ``GET /api/sessions/{id}/console-log``
        so a client parses one envelope whether the records come from the core
        engine or from an agent (opencode's sqlite mirror). An adapter that
        keeps no model-call history leaves :meth:`console_log_page`
        unimplemented, keeps ``-32601``, and never advertises ``console.log``.
        """
        session_id = require_str(params, "session")
        limit = optional_int(params, "limit", 50) or 50
        before = optional_str(params, "before")
        page = await self.console_log_page(session_id, limit=limit, before=before)
        payload = dict(page) if isinstance(page, Mapping) else {}
        items = [dict(item) for item in payload.get("items") or () if isinstance(item, Mapping)]
        reply: dict[str, Any] = {
            "items": items,
            "has_more": bool(payload.get("has_more", False)),
            "next_before": payload.get("next_before"),
        }
        if isinstance(payload.get("source"), str):
            reply["source"] = payload["source"]
        return reply

    async def _rpc_session_jobs_list(self, params: dict[str, Any]) -> dict[str, Any]:
        """``sessions.jobs.list`` (T1376): background jobs owned by one session.

        ``{session}`` → ``{items: [...]}``. Mirrors ``GET /api/shell/jobs`` so a
        client parses one row shape whether the job is a daemon subprocess or an
        agent-owned background job. Unknown extra keys from the adapter are
        forwarded verbatim; a non-mapping item is dropped.
        """
        session_id = require_str(params, "session")
        raw = await self.list_session_jobs(session_id)
        items = [dict(item) for item in raw or () if isinstance(item, Mapping)]
        return {"items": items}

    async def _rpc_session_jobs_cancel(self, params: dict[str, Any]) -> dict[str, Any]:
        """``sessions.jobs.cancel`` (T1376): cancel one background job.

        ``{id}`` → ``{ok, job_id, status}``. The hook performs the agent's real
        cancel call; this only normalises the envelope so the route can answer
        one shape for daemon and agent jobs alike.
        """
        job_id = require_str(params, "id")
        result = await self.cancel_session_job(job_id)
        payload = dict(result) if isinstance(result, Mapping) else {}
        payload.setdefault("ok", True)
        payload.setdefault("job_id", job_id)
        return payload

    async def _rpc_agents_list(self, params: dict[str, Any]) -> dict[str, Any]:
        """``agents.list`` (ADR-0006): the agents this adapter fronts.

        Optional extension, not one of the frozen 9 methods: an adapter that
        serves a single agent leaves :meth:`agents_list` unimplemented, so the
        call is ``-32601`` and the host keeps treating it as a single agent.
        """
        payload = await self.agents_list()
        if payload is None:
            raise AdapterError(
                "this adapter does not expose an agent registry", code=METHOD_NOT_FOUND
            )
        return dict(payload)

    async def _rpc_sessions_delete(self, params: dict[str, Any]) -> dict[str, Any]:
        await self.delete_session(require_str(params, "id"))
        return {"ok": True}

    async def _rpc_messages_list(self, params: dict[str, Any]) -> dict[str, Any]:
        session_id = require_str(params, "session")
        limit = optional_int(params, "limit", 200) or 200
        before = params.get("before")
        if before is not None and not isinstance(before, (str, int)):
            raise AdapterError("before must be a string or an integer", code=INVALID_PARAMS)
        raw = await self.list_messages(session_id, limit=limit, before=before)
        if isinstance(raw, Mapping):
            items = raw.get("items") or []
            reply: dict[str, Any] = {
                "items": messages_to_wire(items),
                "has_more": bool(raw.get("has_more", False)),
                "oldest_seq": raw.get("oldest_seq"),
            }
            # T1231: a cache that dropped its oldest rows says so; never turn
            # that into a silent "this is the whole history".
            if raw.get("truncated"):
                reply["truncated"] = True
            return reply
        messages = list(raw)
        has_more = len(messages) > limit
        window = messages[-limit:] if has_more else messages
        return {
            "items": messages_to_wire(window),
            "has_more": has_more,
            "oldest_seq": 1 if window else None,
        }

    async def _rpc_snapshot(self, params: dict[str, Any]) -> dict[str, Any]:
        session_id = require_str(params, "session")
        limit = optional_int(params, "limit", 200)
        raw = await self.snapshot(session_id, limit=limit)
        payload = dict(raw)
        payload["session"] = session_to_wire(payload["session"])
        payload["messages"] = messages_to_wire(payload.get("messages") or [])
        payload.setdefault("last_seq", self.seq)
        return payload

    async def _rpc_prompt(self, params: dict[str, Any]) -> dict[str, Any]:
        session_id = require_str(params, "session")
        text = params.get("text")
        if not isinstance(text, str):
            raise AdapterError("text must be a string", code=INVALID_PARAMS)
        # §36: an adapter that declared the capability and accepts the kwarg
        # gets the same values core gets, verbatim. A stock adapter (no such
        # parameter) is never handed kwargs it cannot take — the daemon's
        # `_accepts_delivery` already refused the call before it reached here.
        prompt_hook = self.prompt
        extra: dict[str, Any] = {}
        # T1026: §36 delivery / §28 queue+priority / T847 author are commitments,
        # not just safe-passing: a `**kwargs` sink accepts the value and may
        # ignore it (a "fake steer" / fake queue / dropped identity). Only a hook
        # that *names* the keyword gets it; anything else is said out loud.
        _delivery_messages = {
            "delivery": (
                "prompt carries a §36 'delivery' but this adapter's prompt does not "
                "declare it: dropping delivery for session %s (it is not steerable)"
            ),
            "queue": (
                "prompt carries 'queue' but this adapter's prompt does not declare it: "
                "dropping queue for session %s (it will not be queued)"
            ),
            "priority": (
                "prompt carries 'priority' but this adapter's prompt does not declare it: "
                "dropping priority for session %s"
            ),
            "author": (
                "prompt carries an 'author' but this adapter's prompt does not declare it: "
                "dropping the speaker identity for session %s (its messages will read "
                "back {'kind': 'unknown'})"
            ),
        }
        for name in ("delivery", "queue", "priority"):
            if name not in params:
                continue
            # T1026: commitment
            if will_handle(prompt_hook, name):
                extra[name] = params[name]
            else:
                note_drop(
                    log,
                    self,
                    "server.prompt",
                    name,
                    _delivery_messages[name],
                    session_id,
                )
        # T847: the speaker identity (T816) travels the same way. The daemon only
        # sends it to an adapter that declared ``prompt.author``; using the
        # commitment predicate here too keeps a **kwargs wrapper from swallowing
        # the identity silently.
        if "author" in params:
            # T1026: commitment
            if will_handle(prompt_hook, "author"):
                extra["author"] = params["author"]
            else:
                note_drop(
                    log,
                    self,
                    "server.prompt",
                    "author",
                    _delivery_messages["author"],
                    session_id,
                )
        raw = await self.prompt(
            session_id,
            text,
            client_request_id=optional_str(params, "client_request_id"),
            attachments=optional_list(params, "attachments"),
            **extra,
        )
        if isinstance(raw, Mapping):
            message_id = raw.get("message_id")
        else:
            message_id = raw
        if not isinstance(message_id, str) or not message_id:
            raise AdapterError("prompt must return a message_id")
        return {"message_id": message_id}

    async def _rpc_abort(self, params: dict[str, Any]) -> dict[str, Any]:
        aborted = await self.abort(require_str(params, "session"))
        return {"ok": True, "aborted": bool(aborted)}

    async def _rpc_permissions_resolve(self, params: dict[str, Any]) -> dict[str, Any]:
        request_id = require_str(params, "request_id")
        decision = require_str(params, "decision")
        if decision not in {"allow", "deny"}:
            raise AdapterError("decision must be 'allow' or 'deny'", code=INVALID_PARAMS)
        scope = params.get("scope") or "once"
        if scope not in {"once", "turn", "session"}:
            raise AdapterError("scope must be once|turn|session", code=INVALID_PARAMS)
        stored = await self.resolve_permission(
            request_id,
            decision,
            scope=scope,
            tool=optional_str(params, "tool"),
            by=optional_str(params, "by"),
        )
        payload = dict(stored) if isinstance(stored, Mapping) else {}
        payload.setdefault("ok", True)
        return payload

    async def _rpc_questions_list(self, params: dict[str, Any]) -> dict[str, Any]:
        """``questions.list {session?}`` → ``{items: [Request…]}`` (T1361 §40).

        Pending decision cards the agent holds, optionally narrowed to one
        session. An adapter that cannot list cards never advertises ``questions``
        and keeps answering ``-32601``.
        """
        session_id = optional_str(params, "session")
        rows = await self.list_questions(session_id)
        return {"items": [dict(row) for row in (rows or []) if isinstance(row, Mapping)]}

    async def _rpc_questions_resolve(self, params: dict[str, Any]) -> dict[str, Any]:
        """``questions.resolve`` — validate the §40 wire shape, then call the hook.

        ``answers`` is strict: a list of lists of strings (anything else is
        ``-32602``). ``by`` defaults to ``cli`` and is restricted to the three
        connected-client values (``system`` is the engine's, never a caller's).
        An unknown card id is the adapter's ``LookupError``/``KeyError`` sentinel
        and dispatch maps it to ``-32010 session_not_found`` so the host turns
        it into ``KeyError`` → ``404 unknown_question``.
        """
        request_id = require_str(params, "request_id")
        answers = params.get("answers")
        if not isinstance(answers, list) or not all(
            isinstance(group, list) and all(isinstance(entry, str) for entry in group)
            for group in answers
        ):
            raise AdapterError("answers must be an array of arrays of strings", code=INVALID_PARAMS)
        by = params.get("by")
        if by is None:
            by = "cli"
        if by not in {"cli", "web", "mobile"}:
            raise AdapterError("by must be cli|web|mobile", code=INVALID_PARAMS)
        reason = params.get("reason")
        if reason is not None and not isinstance(reason, str):
            raise AdapterError("reason must be a string", code=INVALID_PARAMS)
        stored = (
            await self.resolve_question(request_id, answers, by)
            if reason is None
            else await self.resolve_question(request_id, answers, by, reason=reason)
        )
        payload = dict(stored) if isinstance(stored, Mapping) else {}
        return payload

    # ------------------------------------------------------------ §32/§33 glue
    def capabilities_for_wire(self) -> dict[str, Any]:
        """Handshake capabilities, with the optional features this agent implements.

        The daemon decides what ``/api/info`` advertises from what it can call,
        so a capability is declared here only when the matching hook is actually
        overridden: a stock :class:`AdapterServer` stays exactly ``tools/pty/resume``.
        """
        caps = dict(self.capabilities)
        cls = type(self)
        if _overrides(cls, "subagent_summaries", AdapterServer):
            caps.setdefault("sessions.subagents", True)
        if _overrides(cls, "set_pin", AdapterServer):
            caps.setdefault("sessions.pin", True)
        if _overrides(cls, "rename_session", AdapterServer):
            caps.setdefault("sessions.rename", True)
        if _overrides(cls, "update_session", AdapterServer):
            caps.setdefault("sessions.cwd", True)
        if _overrides(cls, "set_session_model", AdapterServer):
            caps.setdefault("sessions.model", True)
        if _overrides(cls, "agents_list", AdapterServer):
            caps.setdefault("agents.multi", True)
        if _overrides(cls, "remote_sessions", AdapterServer):
            caps.setdefault("sessions.remote", True)
        if _overrides(cls, "adopt_session", AdapterServer):
            caps.setdefault("sessions.adopt", True)
        if _overrides(cls, "list_questions", AdapterServer) and _overrides(
            cls, "resolve_question", AdapterServer
        ):
            caps.setdefault("questions", True)
        if _overrides(cls, "console_log_page", AdapterServer):
            caps.setdefault("console.log", True)
        if _overrides(cls, "list_session_jobs", AdapterServer) and _overrides(
            cls, "cancel_session_job", AdapterServer
        ):
            caps.setdefault("sessions.jobs", True)
        # T847: "this adapter can persist who spoke", answered from the hook's own
        # signature — the same rule `_rpc_prompt` uses before forwarding `author`.
        # T1026: commitment
        if will_handle(self.prompt, "author"):
            caps.setdefault("prompt.author", True)
        if getattr(cls, "message_cursor_trusted", False):
            caps.setdefault("messages.paging", True)
        return caps

    async def _list_sessions_for(
        self, limit: int, *, include_all: bool, parent_id: str | None
    ) -> Sequence[Any]:
        """Call ``list_sessions`` with the §33 scope, tolerating an old override.

        A hook written before §33 only takes ``limit``; asking it for
        ``include=all`` cannot be honoured (it never returns children), so we
        call it the old way and let :func:`_scope_items` filter defensively.
        """
        if self._list_sessions_scoped:
            return await self.list_sessions(limit, include_all=include_all, parent_id=parent_id)
        sessions = await self.list_sessions(limit)
        if include_all or parent_id:
            log.debug(
                "list_sessions does not accept include_all/parent_id; "
                "answering from the default root page"
            )
        return sessions

    async def _collect_summaries(self, session_ids: Sequence[str]) -> dict[str, Any]:
        """``subagent_summaries(ids)`` in **one** call — never one per session.

        Degrades to ``{}`` on any failure: a read model must not fail the list
        (same rule the service's REST layer follows).
        """
        ids = [str(item) for item in session_ids if item]
        hook = getattr(self, "subagent_summaries", None)
        if not callable(hook) or not ids:
            return {}
        try:
            result = hook(ids)
            if inspect.isawaitable(result):
                result = await result
        except Exception:  # noqa: BLE001 - read-only decoration, never fatal
            log.warning("subagent_summaries failed", exc_info=True)
            return {}
        return dict(result) if isinstance(result, Mapping) else {}

    async def _attach_summaries(self, payloads: list[dict[str, Any]]) -> None:
        """Attach ``subagent_summary`` to payloads that actually have children.

        A leaf keeps its pre-§33 shape byte-for-byte (only a parent gains the
        key), exactly like ``GET /api/sessions``.
        """
        summaries = await self._collect_summaries([str(item.get("id")) for item in payloads])
        for payload in payloads:
            summary = summaries.get(str(payload.get("id")))
            if summary and summary.get("total"):
                payload["subagent_summary"] = summary

    async def _pinned_payload(self, limit: int = PINNED_LIMIT) -> list[dict[str, Any]]:
        """The `pinned` block (contract §32) or ``[]`` when the agent cannot pin."""
        hook = getattr(self, "list_pinned_sessions", None)
        if not callable(hook):
            return []
        try:
            sessions = hook(limit)
            if inspect.isawaitable(sessions):
                sessions = await sessions
        except Exception:  # noqa: BLE001 - a pin block must not break the list
            log.warning("list_pinned_sessions failed", exc_info=True)
            return []
        payloads = [session_to_wire(item) for item in sessions or ()]
        # Pinned subagents are *not* filtered out: the pin is an explicit user
        # decision taken before §33 folding existed (contract §32 + §33.4).
        await self._attach_summaries(payloads)
        return payloads

    # ------------------------------------------------------------------- hooks
    @abstractmethod
    async def list_sessions(
        self,
        limit: int = 50,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
    ) -> Sequence[WireSession]:
        """One page of sessions, newest first.

        Contract §33: **roots only** by default (``WHERE parent_id IS NULL``);
        ``include_all`` returns every session and ``parent_id`` one parent's
        direct children. An implementation that predates §33 may take ``limit``
        alone — the base class then falls back to the old call and filters.
        """
        ...

    @abstractmethod
    async def create_session(
        self,
        *,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
    ) -> WireSession: ...

    @abstractmethod
    async def get_session(self, session_id: str) -> WireSession: ...

    @abstractmethod
    async def delete_session(self, session_id: str) -> None: ...

    @abstractmethod
    async def list_messages(
        self,
        session_id: str,
        *,
        limit: int = 200,
        before: str | int | None = None,
    ) -> Sequence[WireMessage] | Mapping[str, Any]: ...

    @abstractmethod
    async def prompt(
        self,
        session_id: str,
        text: str,
        *,
        client_request_id: str | None = None,
        attachments: list[Any] | None = None,
    ) -> str | Mapping[str, Any]: ...

    @abstractmethod
    async def abort(self, session_id: str) -> bool | None: ...

    @abstractmethod
    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        *,
        scope: str = "once",
        tool: str | None = None,
        by: str | None = None,
    ) -> Mapping[str, Any] | None: ...

    async def subagent_summaries(self, parent_ids: Sequence[str]) -> Mapping[str, Any]:
        """Optional hook (contract §33): ``{parent_id: summary}`` in one batch.

        Return only the parents that actually have children; a missing key means
        "no subagents". ``sessions.list`` / ``sessions.get`` call this **once**
        per page (never per session) and attach the result as
        ``subagent_summary``. The default answers ``{}``, which tells the daemon
        this agent has no subagent support (``sessions.subagents`` stays off).
        """
        return {}

    async def list_pinned_sessions(self, limit: int = PINNED_LIMIT) -> Sequence[WireSession]:
        """Optional hook (contract §32): the `pinned` block, newest pin first.

        Must include pinned **sub-sessions** as well: a pin is an explicit user
        decision and the root-only list default never applies to it.
        """
        return []

    async def set_pin(self, session_id: str, *, pinned: bool = True) -> WireSession:
        """Optional hook (contract §32): pin/unpin one session, idempotently.

        Returns the session with the new ``pinned_at``. The default refuses, so
        an agent that cannot pin never advertises ``sessions.pin``.
        """
        raise AdapterError("this adapter cannot pin sessions", code=METHOD_NOT_FOUND)

    async def rename_session(self, session_id: str, title: str) -> WireSession:
        """Optional hook (contract §35): rename one session, returning it.

        Only the title may change — `updated_at`/`pinned_at`/`status` must stay
        as they are. The default refuses, so an agent that cannot rename never
        advertises ``sessions.rename``.
        """
        raise AdapterError("this adapter cannot rename sessions", code=METHOD_NOT_FOUND)

    async def update_session(self, session_id: str, *, cwd: str) -> WireSession:
        """Optional hook (R2): move one session to another project directory.

        Returns the session with its new ``cwd``. The default refuses, so an
        agent that cannot move leaves ``sessions.cwd`` off its handshake and
        keeps ``METHOD_NOT_FOUND``.
        """
        raise AdapterError("this adapter cannot move sessions", code=METHOD_NOT_FOUND)

    async def set_session_model(self, session_id: str, ref: str) -> WireSession:
        """Optional hook (contract §35.5): point a session's future turns at ``ref``.

        Only ``sessions.model`` may change — `updated_at`/`pinned_at`/`status`
        must stay byte-identical (an edit must never reorder the list, move a
        pinned row or invalidate a paging cursor). The default refuses, so an
        agent without a model config option never advertises ``sessions.model``
        and an in-conversation switch is a typed 501, never a silent no-op.
        """
        raise AdapterError("this adapter cannot switch a session's model", code=METHOD_NOT_FOUND)

    async def remote_sessions(
        self,
        limit: int = 50,
        *,
        before: str | None = None,
        cwd: str | None = None,
    ) -> Mapping[str, Any]:
        """Optional hook (agent history): the sessions **the agent itself** keeps.

        This is the agent's own store — opencode's CLI history, a chat app's
        past threads — not what Nini created. Return
        ``{"items": [...], "has_more": bool, "next_before": str|None}`` where an
        item is ``{id, title, cwd, updated_at, messages?}`` (``messages`` is a
        count, only when the agent knows it). ``before`` is an opaque cursor the
        agent minted; the host only echoes it back.

        ``cwd`` is a **scope filter**: return only rows whose own ``cwd`` is that
        path or below it (``realpath`` prefix); ``None`` means "no filter" (the
        host's explicit ``scope=all``). A hook written before this parameter is
        still called the old way and the base class filters the page itself.

        The default refuses, so an adapter that cannot browse its history never
        advertises ``sessions.remote`` and answers ``-32601``.
        """
        raise AdapterError("this adapter cannot list its own sessions", code=METHOD_NOT_FOUND)

    async def adopt_session(
        self, session_id: str, *, title: str | None = None, cwd: str | None = None
    ) -> tuple[WireSession, bool]:
        """Optional hook (agent history): turn one agent session into a Nini one.

        Returns ``(session, already)``. ``id`` is reused verbatim (the ids are
        the agent's own), and the call must be idempotent: an id this agent
        already exposes answers ``already=True`` with the same session and
        creates nothing. The default refuses, so ``sessions.adopt`` stays off.
        """
        raise AdapterError("this adapter cannot adopt its own sessions", code=METHOD_NOT_FOUND)

    async def agents_list(self) -> Mapping[str, Any] | None:
        """Optional hook (ADR-0006): the agents behind this one adapter.

        A multi-agent adapter (an ACP bridge fronting several profiles) returns
        ``{"items": [...], "default": "<id>"}``; a single-agent adapter returns
        ``None`` and never advertises ``agents.multi``. The host keeps treating
        the latter as one agent, so no existing adapter has to change.
        """
        return None

    async def list_questions(self, session_id: str | None = None) -> Sequence[Mapping[str, Any]]:
        """Optional hook (T1361, contract §40): pending decision cards.

        Returns §40 ``Request`` rows, optionally narrowed to one session. The
        default refuses, so an adapter that does not override **both** this and
        :meth:`resolve_question` never advertises ``questions`` and keeps
        answering ``-32601``.
        """
        raise AdapterError("this adapter cannot list decision cards", code=METHOD_NOT_FOUND)

    async def resolve_question(
        self,
        request_id: str,
        answers: Any,
        by: str = "cli",
        *,
        reason: str | None = None,
    ) -> Mapping[str, Any] | None:
        """Optional hook (T1361, contract §40): deliver one decision-card answer.

        ``answers`` is already validated (list of lists of strings). An unknown
        card id must surface as ``KeyError``/``LookupError`` (the adapter
        not-found sentinel); other failures propagate. The default refuses, so
        the capability stays off unless both question hooks are overridden.
        """
        raise AdapterError("this adapter cannot resolve decision cards", code=METHOD_NOT_FOUND)

    async def console_log_page(
        self, session_id: str, *, limit: int = 50, before: str | None = None
    ) -> Mapping[str, Any]:
        """Optional hook (T1375): one page of model-call history (`/consolelog`).

        Returns ``{"items": [...], "has_more": bool, "next_before": str|None,
        "source": "db"|"memory"}``, newest first. ``limit`` is 1..200 and
        ``before`` is the ``id`` of the last record the caller already has
        (exclusive). The default refuses, so an agent with no model-call history
        never advertises ``console.log`` and keeps answering ``-32601``.
        """
        raise AdapterError("this adapter keeps no `/consolelog` history", code=METHOD_NOT_FOUND)

    async def list_session_jobs(self, session_id: str) -> Sequence[Mapping[str, Any]]:
        """Optional hook (T1376): background jobs owned by one session.

        The rows are the same shell-job shape the daemon's
        ``GET /api/shell/jobs?session=`` emits (``job_id`` / ``id`` /
        ``command`` / ``status`` / ``started_at`` …). Subagent runs are not
        included here: they are listed by ``subagent_summaries``. The default
        refuses, so an agent with no background jobs never advertises
        ``sessions.jobs``.
        """
        raise AdapterError("this adapter cannot list session jobs", code=METHOD_NOT_FOUND)

    async def cancel_session_job(self, job_id: str) -> Mapping[str, Any]:
        """Optional hook (T1376): cancel one background job (idempotent).

        Returns ``{"ok": True, "job_id": <id>, "status": "cancelled"}`` (or a
        fuller row) after the agent's real cancel call succeeded. The default
        refuses, so an agent without a real cancel path never advertises
        ``sessions.jobs``.
        """
        raise AdapterError("this adapter cannot cancel session jobs", code=METHOD_NOT_FOUND)

    async def snapshot(self, session_id: str, *, limit: int | None = None) -> Mapping[str, Any]:
        """Cold-start payload; compose from the other hooks unless overridden."""
        session = await self.get_session(session_id)
        messages = await self.list_messages(session_id, limit=limit or 200)
        if isinstance(messages, Mapping):
            messages = list(messages.get("items") or [])
        return {"session": session, "messages": list(messages), "last_seq": self.seq}

    # ------------------------------------------------------------------ extras
    def not_found(self, session_id: str) -> SessionNotFound:
        return SessionNotFound(f"unknown session {session_id!r}")


_HANDLERS: dict[str, str] = {
    "initialize": "_rpc_initialize",
    "shutdown": "_rpc_shutdown",
    "sessions.list": "_rpc_sessions_list",
    "sessions.create": "_rpc_sessions_create",
    "sessions.get": "_rpc_sessions_get",
    "sessions.delete": "_rpc_sessions_delete",
    "sessions.pinned": "_rpc_sessions_pinned",
    "sessions.pin": "_rpc_sessions_pin",
    "sessions.rename": "_rpc_sessions_rename",
    "sessions.cwd": "_rpc_sessions_cwd",
    "sessions.model": "_rpc_sessions_model",
    "sessions.remote": "_rpc_sessions_remote",
    "sessions.adopt": "_rpc_sessions_adopt",
    "messages.list": "_rpc_messages_list",
    "snapshot": "_rpc_snapshot",
    "prompt": "_rpc_prompt",
    "abort": "_rpc_abort",
    "permissions.resolve": "_rpc_permissions_resolve",
    "agents.list": "_rpc_agents_list",
    "questions.list": "_rpc_questions_list",
    "questions.resolve": "_rpc_questions_resolve",
    "console.log": "_rpc_console_log_page",
    "sessions.jobs.list": "_rpc_session_jobs_list",
    "sessions.jobs.cancel": "_rpc_session_jobs_cancel",
}
assert set(METHODS) <= set(_HANDLERS), "every contract method needs a handler"


def _session_scope(params: Mapping[str, Any]) -> tuple[bool, str | None]:
    """Parse ``include`` / ``parent_id`` exactly like ``GET /api/sessions``.

    ``include`` is ``root`` (default) or ``all``; anything else is
    ``-32602 invalid_params`` rather than a silently ignored filter.
    """
    raw = params.get("include")
    if raw is None:
        include_all = False
    elif isinstance(raw, str) and raw.strip().lower() in ("root", ""):
        include_all = False
    elif isinstance(raw, str) and raw.strip().lower() == "all":
        include_all = True
    else:
        raise AdapterError("include must be 'root' or 'all'", code=INVALID_PARAMS)
    parent_id = optional_str(params, "parent_id")
    parent_id = (parent_id or "").strip() or None
    return include_all, parent_id


def _under_path(path: Any, root: Any) -> bool:
    """True when *path* is *root* or inside it, after ``realpath`` on both.

    Same rule the ACP bridge applies to its own rows: symlinked roots must
    compare equal (``/tmp`` vs ``/private/tmp``), and a relative path is refused
    — a session's cwd is absolute, and resolving a relative one against the
    host's process cwd could match a workspace by accident.
    """
    if not isinstance(path, str) or not isinstance(root, str):
        return False
    if not path.strip() or not root.strip() or not os.path.isabs(path):
        return False
    try:
        target = os.path.realpath(path)
        base = os.path.realpath(root)
    except OSError:  # pragma: no cover - realpath rarely fails on a string
        return False
    return target == base or target.startswith(base.rstrip(os.sep) + os.sep)


def _scope_items(
    payloads: list[dict[str, Any]], *, include_all: bool, parent_id: str | None
) -> list[dict[str, Any]]:
    """Defensive root/subagent filter on the wire payloads.

    The engine already scopes the page; a hook that predates §33 (or one that
    ignores the filter) must not leak children into a default list, so the same
    rule is applied once more on the wire shape. ``parent_id`` in a payload is
    absent for a root, which keeps leaf payloads unchanged.
    """
    if parent_id is not None:
        return [item for item in payloads if item.get("parent_id") == parent_id]
    if include_all:
        return payloads
    return [item for item in payloads if not item.get("parent_id")]


class _StreamSender:
    """Write one frame to a binary stream (stdio transport)."""

    def __init__(self, stream: Any) -> None:
        self.stream = stream

    async def send(self, text: str) -> None:
        # Newline-delimited framing is the contract: the reader splits on "\n".
        payload = (text if text.endswith("\n") else text + "\n").encode("utf-8")
        try:
            self.stream.write(payload)
            await asyncio.to_thread(self.stream.flush)
        except (BrokenPipeError, ValueError):
            raise AdapterError("host closed the pipe", code=ADAPTER_FAILED) from None


async def _stdin_lines(stream: Any) -> AsyncIterator[bytes]:
    """Yield stdin lines from a daemon thread (a blocking read must not pin exit)."""
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[bytes] = asyncio.Queue()

    def pump() -> None:
        try:
            while True:
                line = stream.readline()
                if not line:
                    break
                loop.call_soon_threadsafe(queue.put_nowait, line)
        except Exception:  # pragma: no cover - closed stdin
            pass
        finally:
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(queue.put_nowait, b"")

    threading.Thread(target=pump, name="nini-adapter-stdin", daemon=True).start()
    while True:
        line = await queue.get()
        if not line:
            return
        yield line


__all__ = ["AdapterServer", "DEFAULT_CAPABILITIES", "METHODS", "PARSE_ERROR"]
