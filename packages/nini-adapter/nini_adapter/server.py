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
import json
import logging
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

log = logging.getLogger("nini_adapter.server")

JSONRPC = "2.0"
BACKLOG_LIMIT = 1000
DEFAULT_CAPABILITIES: dict[str, Any] = {"tools": True, "pty": False, "resume": True}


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
            await self._send(
                error(request_id, ADAPTER_FAILED, f"{type(exc).__name__}: {exc}")
            )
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
            "capabilities": dict(self.capabilities),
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
        limit = optional_int(params, "limit", 50) or 50
        sessions = await self.list_sessions(limit)
        return {"items": [session_to_wire(item) for item in sessions]}

    async def _rpc_sessions_create(self, params: dict[str, Any]) -> dict[str, Any]:
        session = await self.create_session(
            title=optional_str(params, "title"),
            cwd=optional_str(params, "cwd"),
            model=optional_str(params, "model"),
        )
        return session_to_wire(session)

    async def _rpc_sessions_get(self, params: dict[str, Any]) -> dict[str, Any]:
        return session_to_wire(await self.get_session(require_str(params, "id")))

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
            return {
                "items": messages_to_wire(items),
                "has_more": bool(raw.get("has_more", False)),
                "oldest_seq": raw.get("oldest_seq"),
            }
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
        raw = await self.prompt(
            session_id,
            text,
            client_request_id=optional_str(params, "client_request_id"),
            attachments=optional_list(params, "attachments"),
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

    # ------------------------------------------------------------------- hooks
    @abstractmethod
    async def list_sessions(self, limit: int = 50) -> Sequence[WireSession]: ...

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
    "messages.list": "_rpc_messages_list",
    "snapshot": "_rpc_snapshot",
    "prompt": "_rpc_prompt",
    "abort": "_rpc_abort",
    "permissions.resolve": "_rpc_permissions_resolve",
}
assert set(METHODS) <= set(_HANDLERS), "every contract method needs a handler"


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
