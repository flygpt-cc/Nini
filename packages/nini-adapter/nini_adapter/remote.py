"""Host-side proxy: expose one adapter process as a `nini_core.api.Runtime`.

Contract §9 fixes the seam; contract §25 fixes the wire. This class is the whole
translation layer between them:

* host calls (`list_sessions`, `prompt`, …) become JSON-RPC requests;
* adapter `event` notifications become wire events in the *service* event log —
  the adapter's ``seq`` is kept for the adapter's own cursor, the daemon's bus
  assigns the wire ``seq`` (two counters, contract §25 "两套序号互不影响");
* a dead child is restarted with exponential backoff, and `sessions.list` is
  re-read afterwards so the session cache is not stale.

Deliberate non-goals: files, diffs, PTY, REST, auth and relay stay in
`apps/nini-service` (contract §25 "职责边界"). ``capabilities.pty=false`` means
the agent has no terminal of its own, so the daemon serves PTY locally.
"""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import logging
import os
from collections import deque
from collections.abc import AsyncIterator, Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, NamedTuple

from nini_protocol import Message as WireMessage
from nini_protocol import Session as WireSession

from .config import AdapterSpec
from .errors import (
    AdapterAuthRequired,
    AdapterFailed,
    AdapterProtocolError,
    AdapterSessionBusy,
    AdapterSessionMissing,
    AdapterTimeout,
    AdapterUnavailable,
    ConsoleLogUnsupported,
    CwdUnsupported,
    DeliveryUnsupported,
    ModelSwitchUnsupported,
    PinUnsupported,
    RenameUnsupported,
    SessionJobsUnsupported,
)
from .protocol import (
    ADAPTER_PROTOCOL,
    INVALID_PARAMS,
    METHOD_NOT_FOUND,
    SESSION_BUSY,
    SESSION_NOT_FOUND,
    AdapterError,
    decode,
    encode,
    is_response,
    message_from_wire,
    request,
    session_from_wire,
    to_wire,
)
from .session_cache import SessionMetaCache, birth_stamp_allows

log = logging.getLogger("nini_adapter.remote")

CLIENT_NAME = "nini"
EVENT_BUFFER = 5000
SUBSCRIBER_QUEUE = 2048
STDERR_TAIL = 20
RECONNECT_WAIT = 5.0
INTERNAL_FAILURE = -32012
"""``adapter_failed`` when the adapter sends an error object without a code."""

OWNER_RECONCILE_PAGE = 200
"""Rows per page while reconciling owner records against the agent (T1040)."""

OWNER_RECONCILE_MAX_PAGES = 10
"""Upper bound on the paging a reconcile may do (a cache fact, not a query)."""

OWNER_RECONCILE_EVENT = "remote.owner_reconcile_cleared"
"""``extra["event"]`` when a reconcile actually drops owner records (T1062)."""

OWNER_RECONCILE_DISPROVED_EVENT = "remote.owner_reconcile_disproved"
"""``extra["event"]`` when ``sessions.get`` contradicts a complete-looking list."""

OWNER_MISSES_BEFORE_DROP = 2
"""Complete lists an id must be missing from before its owner record goes.

An empty or short list is not always proof of a deletion: the ACP bridge *swallows*
a transient agent error and answers an empty list (``_raw_acp_rows`` logs and
returns ``[]``), and dropping owner rows on that would take a live guest's session
away for good. Two independently complete lists is the smallest evidence that
survives one bad read.
"""

ASK_INDEX_CAPACITY = 200
"""How many announced-and-unsettled asks the daemon remembers (T1109).

It is an index of *pending* rows only — a settled ask is dropped by its
``permission.resolved`` — so the bound matches the approval queue's own
(``nini_service.approvals.CAPACITY``): an agent that leaves hundreds of dialogs
open is a broken install, and the oldest rows going first keeps a live one from
being forgotten in favour of a stale one.
"""


def _iso(moment: datetime | None = None) -> str:
    value = moment or datetime.now(UTC)
    return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _short(code: str, keep: int = 8) -> str:
    """A pairing digest is a credential: never log more than its head (T845)."""
    return code if len(code) <= keep else f"{code[:keep]}…"


def _row_ids(payload: Mapping[str, Any]) -> set[str]:
    """Every session id a ``sessions.list`` reply mentions (items + pin block)."""
    found: set[str] = set()
    for key in ("items", "pinned"):
        for row in payload.get(key) or ():
            session_id = row.get("id") if isinstance(row, Mapping) else None
            if isinstance(session_id, str) and session_id:
                found.add(session_id)
    return found


def _page_complete(payload: Mapping[str, Any]) -> bool:
    """Did the adapter itself say this list is the whole list?

    Only an explicit ``has_more: false`` counts (contract §27). A reply that
    omits the key — an adapter built on the stock ``AdapterServer``, which does
    not answer it — or a page that fills the window is **not** evidence of
    completeness, and a reconcile that guessed there could take a live guest's
    session away for a row that simply fell outside the page.
    """
    return payload.get("has_more") is False


class _Owner(NamedTuple):
    """One host-side access-control fact: who created a session (T845/T1007).

    ``since`` is the **birth instant** of the row the owner was stamped on — the
    ``created_at`` the agent answered at create time (T1040). It is the only
    thing that lets a later read tell "the same session" from "the same id, a
    different session" when an agent recycles ids; the comparison itself lives in
    :func:`nini_adapter.session_cache.birth_stamp_allows`.
    """

    code: str
    since: str | None = None


# ---------------------------------------------------------------------------
# Transports
# ---------------------------------------------------------------------------


class _StdioTransport:
    """One child process speaking newline-delimited JSON-RPC on stdin/stdout."""

    kind = "stdio"

    def __init__(self, spec: AdapterSpec) -> None:
        self.spec = spec
        self.proc: asyncio.subprocess.Process | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self.stderr_tail: deque[str] = deque(maxlen=STDERR_TAIL)

    @property
    def pid(self) -> int | None:
        return self.proc.pid if self.proc is not None else None

    @property
    def returncode(self) -> int | None:
        return self.proc.returncode if self.proc is not None else None

    async def open(self) -> None:
        env = dict(os.environ)
        env.update(self.spec.env)
        try:
            self.proc = await asyncio.create_subprocess_exec(
                *(self.spec.command or ()),
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=self.spec.cwd,
                env=env,
                limit=4 * 1024 * 1024,
                start_new_session=True,
            )
        except (FileNotFoundError, PermissionError, OSError) as exc:
            raise AdapterUnavailable(
                f"cannot start adapter {self.spec.describe()!r}: {exc}"
            ) from None
        if self.proc.stderr is not None:
            self._stderr_task = asyncio.create_task(self._drain_stderr(self.proc.stderr))

    async def _drain_stderr(self, stream: asyncio.StreamReader) -> None:
        try:
            while True:
                line = await stream.readline()
                if not line:
                    return
                text = line.decode("utf-8", "replace").rstrip()
                if not text:
                    continue
                self.stderr_tail.append(text)
                log.debug("adapter stderr: %s", text)
        except (asyncio.CancelledError, Exception):  # pragma: no cover - drained on exit
            return

    async def write(self, frame: Mapping[str, Any]) -> None:
        assert self.proc is not None and self.proc.stdin is not None
        payload = encode(frame)
        try:
            self.proc.stdin.write(payload)
            await self.proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError) as exc:
            raise AdapterUnavailable(f"adapter pipe closed: {exc}") from None

    async def read(self) -> dict[str, Any]:
        assert self.proc is not None and self.proc.stdout is not None
        line = await self.proc.stdout.readline()
        if not line:
            raise EOFError("adapter closed stdout")
        return decode(line)

    async def close(self) -> None:
        if self._stderr_task is not None:
            self._stderr_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._stderr_task
            self._stderr_task = None
        proc = self.proc
        if proc is None:
            return
        if proc.stdin is not None:
            with contextlib.suppress(Exception):
                proc.stdin.close()
        if proc.returncode is None:
            proc.terminate()
            try:
                await asyncio.wait_for(proc.wait(), timeout=3.0)
            except TimeoutError:
                with contextlib.suppress(ProcessLookupError, Exception):
                    proc.kill()
                with contextlib.suppress(Exception):
                    await proc.wait()
        self.proc = None


class _WsTransport:
    """One WebSocket carrying the same frames (contract §25 "可选")."""

    kind = "ws"

    def __init__(self, spec: AdapterSpec) -> None:
        self.spec = spec
        self.socket: Any | None = None

    @property
    def pid(self) -> int | None:
        return None

    @property
    def returncode(self) -> int | None:
        return None

    async def open(self) -> None:
        from websockets.asyncio.client import connect

        try:
            self.socket = await connect(self.spec.url, max_size=None)
        except Exception as exc:  # websockets raises a zoo of transport errors
            raise AdapterUnavailable(f"cannot connect to adapter {self.spec.url}: {exc}") from None

    async def write(self, frame: Mapping[str, Any]) -> None:
        import json

        assert self.socket is not None
        await self.socket.send(json.dumps(frame, ensure_ascii=False, separators=(",", ":")))

    async def read(self) -> dict[str, Any]:
        from websockets.exceptions import ConnectionClosed

        assert self.socket is not None
        try:
            raw = await self.socket.recv()
        except ConnectionClosed as exc:
            raise EOFError(f"adapter socket closed: {exc}") from None
        return decode(raw)

    async def close(self) -> None:
        socket, self.socket = self.socket, None
        if socket is not None:
            with contextlib.suppress(Exception):
                await socket.close()


def _make_transport(spec: AdapterSpec) -> _StdioTransport | _WsTransport:
    return _WsTransport(spec) if spec.transport == "ws" else _StdioTransport(spec)


#: Optional adapter RPCs the proxy can serve, keyed by the **public** method a
#: caller may probe with ``getattr``: ``public → (capability bit, private impl)``.
#:
#: Every entry names an impl that exists on :class:`RemoteRuntime` and a public
#: method with the same name (minus the leading underscore). All of them are
#: :class:`_CapabilityHook` descriptors, so ``getattr`` follows the live
#: handshake. ``test_remote_caps`` reflects over this map: a capability without a
#: public entry point is exactly the bug that made ``PATCH /api/sessions/{id}``
#: answer 500 (``AttributeError``), so the test adds the next one as a failure
#: instead of a production incident.
OPTIONAL_CAPABILITIES: dict[str, tuple[str, str]] = {
    "subagent_summaries": ("sessions.subagents", "_subagent_summaries"),
    "subagent_summary": ("sessions.subagents", "_subagent_summary"),
    "pin_session": ("sessions.pin", "_pin_session"),
    "rename_session": ("sessions.rename", "_rename_session"),
    "update_session": ("sessions.cwd", "_update_session"),
    "set_session_model": ("sessions.model", "_set_session_model"),
    # ADR-0006: only a multi-agent adapter answers `agents.list`, so the proxy
    # exposes `agents()` exactly when the capability is declared.
    "agents": ("agents.multi", "_agents"),
    # Agent history: browse the agent's own sessions and import one. A stock
    # adapter declares neither bit, so neither method exists — the daemon can
    # tell "cannot do it" apart from "not asked yet".
    "remote_sessions": ("sessions.remote", "_remote_sessions"),
    "adopt_session": ("sessions.adopt", "_adopt_session"),
    # T1361: decision cards over an adapter (contract §40). Only an adapter that
    # declared the `questions` capability bit exposes these hooks; a stock
    # adapter keeps them absent so `/api/info` never advertises a card UI that
    # can only answer 501.
    "list_questions": ("questions", "_list_questions"),
    "question_row": ("questions", "_question_row"),
    "resolve_question": ("questions", "_resolve_question"),
    # T1375: `/consolelog` history over the adapter seam. Only an agent that
    # overrides `console_log_page` declares the bit and exposes the hook; a
    # stock adapter keeps it absent so `/api/info` never advertises a window
    # that can only answer 501.
    "console_log_page": ("console.log", "_console_log_page"),
    # T1376: background jobs owned by an agent session (opencode's job table).
    # Only an adapter that overrides both list + cancel declares the bit and
    # exposes the hooks; a stock adapter keeps them absent so `/api/info` and
    # `/api/agents` never advertise a panel that can only answer 501.
    "list_session_jobs": ("sessions.jobs", "_list_session_jobs"),
    "cancel_session_job": ("sessions.jobs", "_cancel_session_job"),
}


class _CapabilityHook:
    """A public hook that only materialises when its capability is declared.

    `/api/info` decides whether a client may offer pin / rename / model-switch by
    probing ``getattr(runtime, name)`` (``nini_service.routes.info``). Binding
    these hooks unconditionally would advertise an operation the agent can only
    answer 501 to; *not* binding them at all is what let `AgentRouter` reach
    ``runtime.rename_session`` on an old proxy and turn an ``AttributeError`` into
    an HTTP 500.

    This descriptor keeps both promises: the public method is a real attribute of
    the class (reflection sees it, and :data:`OPTIONAL_CAPABILITIES` can be checked
    exhaustively), while attribute access answers ``AttributeError`` unless the
    live handshake declared the bit — so every ``getattr(..., None)`` probe stays
    honest and the caller's typed 501 path is the only way to ask.
    """

    def __init__(self, capability: str, impl: str) -> None:
        self.capability = capability
        self.impl = impl
        self.name = impl.lstrip("_")
        self.__doc__ = f"Public hook for {capability!r} (delegates to ``{impl}``)."

    def __set_name__(self, owner: type[Any], name: str) -> None:
        self.name = name

    def __get__(self, instance: Any, owner: type[Any] | None = None) -> Any:
        if instance is None:
            return self
        if not instance.capabilities.get(self.capability):
            # Hidden on purpose: the daemon must not offer it, and a caller that
            # forgot `getattr` gets "no such method" here — the router guards that
            # and raises a typed `*_unsupported` (501) instead of letting the
            # AttributeError escape as a 500.
            raise AttributeError(self.name)
        return getattr(instance, self.impl)


# ---------------------------------------------------------------------------
# RemoteRuntime
# ---------------------------------------------------------------------------


class RemoteRuntime:
    """A `nini_core.api.Runtime` backed by one adapter (§9 + §25)."""

    kind = "adapter"

    #: Optional hooks (contract §32/§33/§35/§35.5/ADR-0006). They are
    #: capability-guarded descriptors, not plain methods: the daemon's
    #: `/api/info` (and `AgentRouter`) decides what it may offer with
    #: ``getattr(runtime, name)``, so a hook an agent can only answer 501 to must
    #: not exist *at all*. Every entry of :data:`OPTIONAL_CAPABILITIES` has one —
    #: see ``test_remote_caps``' reflection test.
    subagent_summaries = _CapabilityHook("sessions.subagents", "_subagent_summaries")
    subagent_summary = _CapabilityHook("sessions.subagents", "_subagent_summary")
    pin_session = _CapabilityHook("sessions.pin", "_pin_session")
    rename_session = _CapabilityHook("sessions.rename", "_rename_session")
    update_session = _CapabilityHook("sessions.cwd", "_update_session")
    set_session_model = _CapabilityHook("sessions.model", "_set_session_model")
    agents = _CapabilityHook("agents.multi", "_agents")
    remote_sessions = _CapabilityHook("sessions.remote", "_remote_sessions")
    adopt_session = _CapabilityHook("sessions.adopt", "_adopt_session")
    list_questions = _CapabilityHook("questions", "_list_questions")
    question_row = _CapabilityHook("questions", "_question_row")
    resolve_question = _CapabilityHook("questions", "_resolve_question")
    console_log_page = _CapabilityHook("console.log", "_console_log_page")
    list_session_jobs = _CapabilityHook("sessions.jobs", "_list_session_jobs")
    cancel_session_job = _CapabilityHook("sessions.jobs", "_cancel_session_job")

    def __init__(
        self,
        spec: AdapterSpec,
        *,
        workspace: str | None = None,
        protocol: int = ADAPTER_PROTOCOL,
        version: str = "0.1.0",
        reconnect_wait: float = RECONNECT_WAIT,
        event_buffer: int = EVENT_BUFFER,
        capabilities: Mapping[str, Any] | None = None,
        owners_path: str | Path | None = None,
    ) -> None:
        self.spec = spec
        self.workspace = workspace
        self.protocol = protocol
        self.host_version = version
        self.reconnect_wait = reconnect_wait

        self.name: str | None = None
        self.agent_version: str | None = None
        # Seeded from the startup probe so the daemon knows (e.g. for the PTY
        # decision) *before* `start()`; refreshed by every handshake.
        self.capabilities: dict[str, Any] = dict(capabilities or {})

        self._transport: _StdioTransport | _WsTransport | None = None
        self._reader_task: asyncio.Task[None] | None = None
        self._restart_task: asyncio.Task[None] | None = None
        self._pending: dict[int, asyncio.Future[Any]] = {}
        self._next_id = 0
        self._ready = asyncio.Event()
        self._started = False
        self._closing = False
        self._restarts = 0

        # Local view of the agent's state (kept in sync by responses + events).
        self._sessions: dict[str, WireSession] = {}
        #: ``session id → _Owner`` of the **guest** that created it (T845).
        #: A host-side fact: the agent has no concept of a pairing code and is
        #: never told one (the digest is a credential — `pairing_store.code_sha256`),
        #: so it can only be remembered here and stamped back onto every row this
        #: runtime reads. The router persists the same fact in its metadata file;
        #: a bare `RemoteRuntime` (single-adapter mode) keeps it for this process.
        #:
        #: T1040: an owner is only applied to a live row it *belongs* to — the
        #: record carries the row's birth instant and every stamp is checked
        #: against it (`_owner_for`), and records whose id the agent no longer
        #: lists are dropped (`_reconcile_owners`). The agent mints the ids, so a
        #: recycled id must never inherit a previous guest's access.
        self._owners: dict[str, _Owner] = {}
        #: T1040: how many consecutive *complete* lists missed an owner id, per
        #: id. An owner row goes only after :data:`OWNER_MISSES_BEFORE_DROP`.
        self._owner_misses: dict[str, int] = {}
        #: T1062: ids for which a complete-looking list was already contradicted
        #: by a direct ``sessions.get`` (warn once per id).
        self._owner_disproved: set[str] = set()
        #: T1007: the durable home of ``_owners``, when the wiring gave us one.
        #:
        #: In the **router** topology the digest is persisted by the router in
        #: ``agent_sessions.json`` (T845), so a restart keeps it. A bare
        #: `RemoteRuntime` (one profile, no router) is the *only* host-side
        #: holder of the fact, and keeping it in a dict alone meant a restart
        #: took every guest's own session away (a 404 for the guest that had
        #: just created it — fail-closed, but still "my session vanished").
        #: ``owners_path`` points this runtime at the **same** metadata file the
        #: router would use, so both topologies read and write one schema and a
        #: home moved between them keeps the fact. ``None`` keeps the old
        #: process-lifetime behaviour (a probe, a test double, an embedder).
        #:
        #: T1038: one file with two writers no longer loses updates — the store
        #: merges each write over a fresh read (`SessionMetaCache.flush`), so a
        #: runtime and a router pointed at the same path cannot erase each
        #: other's rows. The multi-adapter factory still leaves this unset, for
        #: a different reason: this runtime seeds ``_owners`` **once, at
        #: construction**, so a second reader would answer from a stale snapshot
        #: while the router owns the live view. Sharing the *file* is safe now;
        #: sharing the *memory map* is what a second reader would get wrong.
        #: T1087: that is a contract precondition, not a bug — one topology at a
        #: time, switching topology requires a restart (contract §25).
        self._owner_store: SessionMetaCache | None = (
            SessionMetaCache(owners_path) if owners_path is not None else None
        )
        if self._owner_store is not None:
            # Seed the read path from disk: an id created before this process
            # existed must answer its guest immediately (the whole point). The
            # birth stamp comes with it, so a later read can still refuse to
            # apply the owner to a *different* session on the same id (T1040).
            self._owners.update(
                {
                    session_id: _Owner(meta.owner_code_id, meta.owner_since)
                    for session_id, meta in self._owner_store.all().items()
                    if meta.owner_code_id
                }
            )
        #: Contract §33 aggregates, cached per parent from the last read that
        #: carried them (``sessions.list`` / ``sessions.get`` / pin). The service
        #: asks for the same page it just listed, so this is a cache hit and the
        #: agent's one batch query is never repeated.
        self._summaries: dict[str, dict[str, Any]] = {}
        #: Contract §32 pinned block from the last ``sessions.list`` (the agent
        #: answers it in the same reply, so no second round trip is needed).
        self._pinned: list[dict[str, Any]] = []
        #: ``_pinned`` is a *complete* snapshot (a list/pin reply filled it), so an
        #: empty block means "nothing pinned", not "never asked".
        self._pinned_known = False
        #: T847: whether the "this adapter cannot store an author" warning was
        #: already emitted. The drop is reported once per adapter (a warning) and
        #: then at debug level, so an ACP install that simply cannot attribute
        #: speakers neither hides the fact nor floods the log on every prompt.
        self._author_drop_logged = False
        #: T1109: the daemon's only view of the **agent's** approval queue.
        #: ``request_id → {tool, author}``, learned from the ``permission.requested``
        #: events the agent pushes and dropped when it settles one. The ledger
        #: itself lives in the agent's process (it is the one that runs the tool),
        #: so this index cannot be a source of truth — only the "who opened this
        #: turn" the agent chose to echo (``PermissionRequest.author``), plus the
        #: tool name a refusal can quote. A row here without an author is the
        #: pre-T1109 adapter: the daemon refuses a guest's signature on it.
        self._asks: dict[str, dict[str, Any]] = {}
        #: T1361: the daemon's only view of the **agent's** pending decision
        #: cards (contract §40). ``request_id → {id, session, tool_call_id,
        #: author}``, learned from the ``question.requested`` events the agent
        #: pushes and dropped by ``question.resolved``. ``author`` is kept *as
        #: announced* — absent stays ``None``, never invented as ``unknown``.
        #: ``question_row`` derives ``attributed`` from it exactly like the
        #: approval ledger (T1109/T1124): an adapter that cannot name the
        #: initiator leaves the card host-only.
        self._question_cards: dict[str, dict[str, Any]] = {}
        self._last_adapter_seq = 0
        # Wire-side view: the service bus owns the real numbering; this ring is
        # only what `replay()` can answer from (contract §9 completeness).
        self._wire_seq = 0
        self._events: deque[dict[str, Any]] = deque(maxlen=event_buffer)
        self._subs: set[asyncio.Queue[dict[str, Any]]] = set()
        self._runtime_error: str | None = None
        self._apply_capabilities()

    # ------------------------------------------------------------- properties
    @property
    def agent_id(self) -> str | None:
        """`AgentSpec.id`, or `None` for a bare `AdapterSpec`.

        Sessions answered by this runtime get it stamped on ``Session.agent`` so
        the daemon can route a stored session back here (ADR-0006).
        """
        return getattr(self.spec, "id", None)

    @property
    def pid(self) -> int | None:
        return self._transport.pid if self._transport is not None else None

    @property
    def connected(self) -> bool:
        return self._transport is not None and self._ready.is_set()

    @property
    def supports_pty(self) -> bool:
        """``capabilities.pty``: ``False`` means the daemon serves PTY itself."""
        return bool(self.capabilities.get("pty", False))

    @property
    def delivery_supported(self) -> bool:
        """§36: True only when the handshake declared ``prompt.delivery``."""
        return bool(self.capabilities.get("prompt.delivery"))

    def _require_delivery(self) -> None:
        if not self.delivery_supported:
            self._require("prompt.delivery")

    def _require_queue(self) -> None:
        if not self.capabilities.get("prompt.queue"):
            self._require("prompt.queue")

    @property
    def restarts(self) -> int:
        return self._restarts

    @property
    def runtime_error(self) -> str | None:
        return self._runtime_error

    def info(self) -> dict[str, Any]:
        """`/api/info` payload: the model stays the agent's business, not ours."""
        return {
            "name": self.name,
            "version": self.agent_version,
            "model": None,
            "model_source": "adapter",
            "provider_id": None,
            "adapter": self.spec.describe(),
            # The handshake's capability bits as a list the service tests with
            # ``in`` (same shape as ``AgentRouter.info()``). It is what makes
            # ``/api/info``'s runtime-level bits (`turn.events`, …) truthful in
            # the single-adapter path, where the runtime *is* this proxy.
            "capabilities": [*self.capabilities],
        }

    # -------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        if self._started and self.connected:
            return
        self._closing = False
        self._started = True
        try:
            await self._connect()
        except Exception:
            self._started = False
            raise

    async def stop(self) -> None:
        self._closing = True
        self._started = False
        restart, self._restart_task = self._restart_task, None
        if restart is not None:
            restart.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await restart
        transport, self._transport = self._transport, None
        self._ready.clear()
        if transport is not None:
            with contextlib.suppress(Exception):
                await asyncio.wait_for(transport.write(request(self._new_id(), "shutdown")), 1.0)
            await self._fail_pending(AdapterUnavailable("adapter stopped"))
            await transport.close()
        reader, self._reader_task = self._reader_task, None
        if reader is not None:
            reader.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await reader
        self._subs.clear()

    # -------------------------------------------------------------- transport
    async def _connect(self) -> dict[str, Any]:
        transport = _make_transport(self.spec)
        await transport.open()
        # The reader must be live *before* the handshake: every response is
        # delivered by it, so waiting for `initialize` without one deadlocks.
        self._transport = transport
        reader = asyncio.create_task(self._read_loop(transport))
        self._reader_task = reader
        try:
            result = await self._call_on(
                transport,
                "initialize",
                {
                    "protocol": self.protocol,
                    "workspace": self.workspace,
                    "client": {"name": CLIENT_NAME, "version": self.host_version},
                },
                timeout=self.spec.handshake_timeout,
            )
        except Exception as exc:
            self._transport = None
            self._reader_task = None
            reader.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await reader
            await self._fail_pending(AdapterUnavailable(f"handshake failed: {exc}"))
            await transport.close()
            raise
        if not isinstance(result, Mapping):
            self._transport = None
            self._reader_task = None
            reader.cancel()
            await transport.close()
            raise AdapterProtocolError("initialize result must be an object")
        self.name = str(result.get("name") or "adapter")
        self.agent_version = str(result.get("version") or "")
        capabilities = result.get("capabilities")
        self.capabilities = dict(capabilities) if isinstance(capabilities, Mapping) else {}
        self._apply_capabilities()
        self._ready.set()
        self._runtime_error = None
        log.info(
            "adapter connected: %s %s (transport=%s, pty=%s)",
            self.name,
            self.agent_version,
            transport.kind,
            self.supports_pty,
        )
        return dict(result)

    async def _read_loop(self, transport: _StdioTransport | _WsTransport) -> None:
        reason = "closed"
        try:
            while True:
                try:
                    frame = await transport.read()
                except EOFError as exc:
                    reason = str(exc)
                    break
                except (ConnectionError, OSError) as exc:
                    reason = f"{type(exc).__name__}: {exc}"
                    break
                except AdapterError as exc:
                    log.warning("adapter sent an undecodable frame: %s", exc)
                    continue
                await self._on_frame(frame)
        except asyncio.CancelledError:
            raise
        except Exception:  # pragma: no cover - defensive
            log.exception("adapter reader crashed")
            reason = "reader crashed"
        finally:
            if not self._closing and self._transport is transport:
                await self._on_disconnect(transport, reason)

    async def _on_frame(self, frame: Mapping[str, Any]) -> None:
        if is_response(frame):
            request_id = frame.get("id")
            future = self._pending.pop(request_id, None) if isinstance(request_id, int) else None
            if future is None or future.done():
                return
            if "error" in frame:
                payload = frame.get("error") or {}
                code = payload.get("code")
                future.set_exception(
                    _RemoteError(
                        int(code) if isinstance(code, int) else INTERNAL_FAILURE,
                        str(payload.get("message") or "adapter error"),
                        dict(payload.get("data") or {}),
                    )
                )
            else:
                future.set_result(frame.get("result"))
            return
        method = frame.get("method")
        if method == "event":
            params = frame.get("params")
            if isinstance(params, Mapping):
                self._on_event(params)
            return
        log.debug("ignoring adapter frame %r", method)

    async def _on_disconnect(self, transport: _StdioTransport | _WsTransport, reason: str) -> None:
        if self._transport is transport:
            self._transport = None
        self._ready.clear()
        tail = ""
        if isinstance(transport, _StdioTransport) and transport.stderr_tail:
            tail = f" (stderr: {transport.stderr_tail[-1]})"
        self._runtime_error = f"adapter disconnected: {reason}{tail}"
        log.warning("adapter %s disconnected: %s%s", self.name or "agent", reason, tail)
        await self._fail_pending(AdapterUnavailable(self._runtime_error))
        await transport.close()
        if self._reader_task is asyncio.current_task():
            self._reader_task = None
        # Only a link that worked once is worth restarting: a failed handshake is
        # the caller's problem (the daemon falls back to the stub and says so).
        if not self._closing and self.spec.restart and self._started and self.name is not None:
            self._restart_task = asyncio.create_task(self._restart_loop())

    async def _restart_loop(self) -> None:
        delays = self.spec.restart_backoff or (1.0,)
        attempt = 0
        while not self._closing:
            delay = delays[min(attempt, len(delays) - 1)]
            attempt += 1
            log.info("restarting adapter in %.2fs (attempt %d)", delay, attempt)
            await asyncio.sleep(delay)
            if self._closing:
                return
            try:
                await self._connect()
            except Exception as exc:  # keep trying until stopped
                log.warning("adapter restart failed: %s", exc)
                continue
            self._restarts += 1
            log.info("adapter restarted (total %d), re-aligning sessions", self._restarts)
            await self._realign()
            return

    async def _realign(self) -> None:
        """After a restart the agent re-owns its state: refresh + heal session status."""
        before = dict(self._sessions)
        try:
            sessions = await self.list_sessions(limit=500)
        except Exception as exc:
            log.warning("sessions.list after restart failed: %s", exc)
            return
        current = {session.id: session for session in sessions}
        self._sessions = current
        for session_id, previous in before.items():
            if previous.status != "running":
                continue
            fresh = current.get(session_id)
            if fresh is None:
                continue
            # The turn died with the process; say so instead of leaving a spinner.
            self._publish("session.updated", session_id, {"session": to_wire(fresh)})

    async def _fail_pending(self, exc: Exception) -> None:
        pending, self._pending = self._pending, {}
        for future in pending.values():
            if not future.done():
                future.set_exception(exc)

    # ----------------------------------------------------------------- events
    def _on_event(self, params: Mapping[str, Any]) -> None:
        type_ = params.get("type")
        if not isinstance(type_, str) or not type_:
            return
        seq = params.get("seq")
        if isinstance(seq, int) and not isinstance(seq, bool):
            if seq <= self._last_adapter_seq:
                # Adapter may repeat one seq after a crash (persist-then-send);
                # the wire log must never carry the same event twice.
                return
            self._last_adapter_seq = seq
        session = params.get("session")
        data = params.get("data")
        self._publish(
            type_,
            session if isinstance(session, str) else None,
            dict(data) if isinstance(data, Mapping) else {},
        )

    def _publish(self, type_: str, session: str | None, data: dict[str, Any]) -> dict[str, Any]:
        self._wire_seq += 1
        event = {
            "v": 1,
            "seq": self._wire_seq,
            "ts": _iso(),
            "type": type_,
            "session": session,
            "data": data,
        }
        self._events.append(event)
        self._track(type_, session, data)
        for queue in list(self._subs):
            try:
                queue.put_nowait(event)
            except asyncio.QueueFull:
                with contextlib.suppress(asyncio.QueueEmpty):
                    queue.get_nowait()
                with contextlib.suppress(asyncio.QueueFull):
                    queue.put_nowait(event)
        return event

    def _track(self, type_: str, session: str | None, data: Mapping[str, Any]) -> None:
        if type_ in {"session.created", "session.updated"}:
            raw = data.get("session")
            if isinstance(raw, Mapping):
                with contextlib.suppress(Exception):
                    parsed = session_from_wire(raw)
                    self._sessions[parsed.id] = parsed
        elif type_ == "session.deleted":
            key = data.get("session_id") or session
            if isinstance(key, str):
                self._sessions.pop(key, None)
                self._summaries.pop(key, None)
                self._pinned = [item for item in self._pinned if item.get("id") != key]
        elif type_ == "session.subagents":
            # Contract §33: the parent's aggregate is pushed on its own stream.
            parent = data.get("session_id") or session
            if isinstance(parent, str) and data.get("total"):
                summary = {key: value for key, value in data.items() if key != "session_id"}
                self._summaries[parent] = summary
        elif type_ == "permission.requested":
            request = data.get("request")
            if isinstance(request, Mapping):
                self._remember_ask(request, session)
        elif type_ == "permission.resolved":
            key = data.get("request_id")
            if not isinstance(key, str):
                request = data.get("request")
                key = request.get("id") if isinstance(request, Mapping) else None
            if isinstance(key, str):
                self._asks.pop(key, None)
        elif type_ == "question.requested":
            request = data.get("request")
            if isinstance(request, Mapping):
                self._remember_question(request, session)
        elif type_ == "question.resolved":
            key = data.get("request_id")
            if isinstance(key, str):
                self._question_cards.pop(key, None)

    def _remember_ask(self, request: Mapping[str, Any], session: str | None) -> None:
        """Index one announced ask (T1109); a stale twin is replaced, not merged.

        ``author`` is kept **as announced**: the daemon must be able to tell "the
        agent said this was the host" from "the agent said nothing", so an absent
        key stays absent rather than becoming ``{"kind": "unknown"}``.
        """
        request_id = request.get("id")
        if not isinstance(request_id, str) or not request_id:
            return
        author = request.get("author")
        row_session = request.get("session")
        tool = request.get("tool")
        self._asks.pop(request_id, None)
        self._asks[request_id] = {
            "id": request_id,
            "session": row_session if isinstance(row_session, str) else session,
            "tool": tool if isinstance(tool, str) else None,
            "author": dict(author) if isinstance(author, Mapping) else None,
        }
        while len(self._asks) > ASK_INDEX_CAPACITY:
            self._asks.pop(next(iter(self._asks)))

    def _remember_question(self, request: Mapping[str, Any], session: str | None) -> None:
        """Index one announced decision card (T1361); ``author`` as announced.

        An absent author stays ``None`` rather than becoming ``{"kind":
        "unknown"}``: the daemon must tell "the agent named nobody" from "the
        agent said unknown" and fail closed on both.
        """
        request_id = request.get("id")
        if not isinstance(request_id, str) or not request_id:
            return
        author = request.get("author")
        row_session = request.get("session")
        tool_call_id = request.get("tool_call_id")
        self._question_cards.pop(request_id, None)
        self._question_cards[request_id] = {
            "id": request_id,
            "session": row_session if isinstance(row_session, str) else session,
            "tool_call_id": tool_call_id if isinstance(tool_call_id, str) else None,
            "author": dict(author) if isinstance(author, Mapping) else None,
        }
        while len(self._question_cards) > ASK_INDEX_CAPACITY:
            self._question_cards.pop(next(iter(self._question_cards)))

    async def replay(self, since: int, limit: int = 5000) -> list[dict[str, Any]]:
        since = max(int(since or 0), 0)
        events = [event for event in self._events if event["seq"] > since]
        return events[:limit]

    async def subscribe(self) -> AsyncIterator[dict[str, Any]]:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=SUBSCRIBER_QUEUE)
        self._subs.add(queue)
        try:
            while True:
                yield await queue.get()
        finally:
            self._subs.discard(queue)

    # ------------------------------------------------------------------- calls
    def _new_id(self) -> int:
        self._next_id += 1
        return self._next_id

    async def _call_on(
        self,
        transport: _StdioTransport | _WsTransport,
        method: str,
        params: Mapping[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        request_id = self._new_id()
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        budget = timeout if timeout is not None else self.spec.request_timeout
        try:
            await transport.write(request(request_id, method, params))
            return await asyncio.wait_for(future, timeout=budget)
        except TimeoutError:
            raise AdapterTimeout(f"adapter did not answer {method} within {budget:g}s") from None
        finally:
            self._pending.pop(request_id, None)

    async def _ensure_ready(self) -> None:
        if self.connected:
            return
        if not self._started or self._closing:
            raise AdapterUnavailable(self._runtime_error or "adapter is not running")
        try:
            await asyncio.wait_for(self._ready.wait(), timeout=self.reconnect_wait)
        except TimeoutError:
            raise AdapterUnavailable(self._runtime_error or "adapter is restarting") from None

    async def _rpc(self, method: str, params: Mapping[str, Any] | None = None) -> Any:
        await self._ensure_ready()
        transport = self._transport
        if transport is None:
            raise AdapterUnavailable(self._runtime_error or "adapter is not connected")
        try:
            return await self._call_on(transport, method, params)
        except _RemoteError as exc:
            raise self._translate(exc) from None

    @staticmethod
    def _translate(exc: _RemoteError) -> Exception:
        if exc.code == SESSION_NOT_FOUND:
            return KeyError(exc.message)
        if exc.code == SESSION_BUSY:
            return AdapterSessionBusy(exc.message)
        if exc.code == INVALID_PARAMS:
            return ValueError(exc.message)
        if exc.code == METHOD_NOT_FOUND:
            return NotImplementedError(f"adapter does not implement {exc.message}")
        # An adapter's `auth_required` is *actionable* (open this URL), not a
        # generic failure: carry the detail across the seam instead of dropping
        # it, or the client can never show the login link.
        if exc.data.get("code") == "auth_required":
            return AdapterAuthRequired(
                exc.message,
                auth_url=_str_or_none(exc.data.get("auth_url")),
                method=_str_or_none(exc.data.get("method")),
                available=exc.data.get("available")
                if isinstance(exc.data.get("available"), list)
                else None,
                acp_message=_str_or_none(exc.data.get("acp_message")),
                data=dict(exc.data),
            )
        # `session_missing` is the same kind of detail: the agent lost the
        # session (restart / deleted on its side) while Nini still has the row,
        # so it must not become a bare `adapter_failed` 502 — the client needs
        # the code to offer "start a new session" instead of "retry".
        if exc.data.get("code") == "session_missing":
            return AdapterSessionMissing(exc.message, data=dict(exc.data))
        return AdapterFailed(f"[{exc.name}] {exc.message}")

    # -------------------------------------------------------------- Runtime API
    def _apply_capabilities(self) -> None:
        """Drop any legacy instance override after a handshake.

        Every optional hook is now a :class:`_CapabilityHook` descriptor on the
        class, so an *un*declared capability simply makes the attribute vanish
        (``getattr(runtime, name)`` → ``None``), which is exactly what the
        daemon's capability probes and ``AgentRouter`` expect. Nothing is bound
        per instance; this only clears a stale override an older code path (or a
        subclass) may have written, so a re-handshake that drops a bit is
        honoured instead of leaving the method visible.
        """
        for name in OPTIONAL_CAPABILITIES:
            self.__dict__.pop(name, None)

    def _require(self, capability: str) -> None:
        """Raise the typed 501 for a bit the live handshake did not declare.

        The descriptors already hide the public name, so this is the defence for
        a direct private call (tests, a subclass, a stale instance binding): an
        unsupported capability must always surface as ``*_unsupported`` with
        ``501``, never as ``AttributeError`` → 500.
        """
        if self.capabilities.get(capability):
            return
        errors: dict[str, type[Exception]] = {
            "sessions.pin": PinUnsupported,
            "sessions.rename": RenameUnsupported,
            "sessions.cwd": CwdUnsupported,
            "sessions.model": ModelSwitchUnsupported,
            "console.log": ConsoleLogUnsupported,
            "sessions.jobs": SessionJobsUnsupported,
            "prompt.delivery": DeliveryUnsupported,
            "prompt.queue": DeliveryUnsupported,
        }
        error = errors.get(capability)
        if error is None:  # pragma: no cover - only the optional writers use this
            raise AdapterFailed(f"agent did not declare {capability!r}")
        raise error(f"agent {self.agent_id!r} does not support {capability!r}")

    def _adopt(self, raw: Any) -> WireSession:
        """Parse a session reply, cache it and record its §33 aggregate.

        A reply that omits `subagent_summary` means "this session has no
        children now", so the cached entry is dropped; that keeps a stale
        aggregate from surviving a child being deleted.
        """
        session = session_from_wire(raw)
        # Host-owned provenance: the agent does not need to know its own id.
        session.agent = self.agent_id
        # T845: the same is true of the guest that created it. A row read back
        # from the agent never carries the digest (it is never sent there), so
        # it is re-stamped from the local view on every read; an id this
        # process never created keeps whatever the wire said (a proxied core
        # daemon does report its own `owner_code_id`).
        # T1040: only a row that *is* the session the fact was recorded for is
        # stamped — the birth stamp in the record decides, so a recycled id
        # cannot inherit a previous guest's access (fail closed).
        owner = self._owner_for(session)
        if owner is not None:
            session.owner_code_id = owner
        self._sessions[session.id] = session
        summary = raw.get("subagent_summary") if isinstance(raw, Mapping) else None
        if isinstance(summary, Mapping) and summary.get("total"):
            self._summaries[session.id] = dict(summary)
        else:
            self._summaries.pop(session.id, None)
        return session

    async def list_sessions(self, limit: int = 50) -> list[WireSession]:
        asked = max(int(limit), 1)
        payload = await self._rpc("sessions.list", {"limit": asked})
        result = payload if isinstance(payload, Mapping) else {}
        sessions = [self._adopt(raw) for raw in result.get("items") or ()]
        pinned = result.get("pinned")
        self._pinned = [dict(item) for item in pinned or () if isinstance(item, Mapping)]
        self._pinned_known = True
        for raw in self._pinned:
            with contextlib.suppress(Exception):
                self._adopt(raw)
        # T1040: an owner row for an id the agent no longer lists describes a
        # session that is gone (it was deleted or reaped *outside* the host, so
        # `delete_session` never ran). Keeping it would let a later id recycle
        # hand that guest someone else's new session; drop it while the evidence
        # is in hand. Only ever done against a list that is known complete.
        await self._reconcile_owners(result)
        return sessions

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
        *,
        owner_code_id: str | None = None,
    ) -> WireSession:
        """Create a session on the agent, remembering who asked for it (T845).

        ``owner_code_id`` is **optional and additive**: every pre-T845 caller
        passes three arguments and gets byte-identical behaviour. It is a
        host-side access-control fact (the pairing digest of the guest that
        asked, T803) and is therefore **never put on the wire** — the ACP
        `sessions.create` has no such field and the digest must not leave the
        host. It is stamped onto the reply here, exactly like ``session.agent``
        is host-owned provenance, and remembered so every later read through
        this runtime still answers it (T1007: in memory *and*, when this runtime
        was wired with ``owners_path``, in ``agent_sessions.json`` — so it also
        survives a restart, the same way the router's copy does).

        T1040: the agent mints the id, so the id alone does not promise this is
        a *new* session. An id this runtime already holds an owner record for is
        proof the agent recycled it (the previous session is gone from the
        agent's side — its cleanup never went through :meth:`delete_session`):
        the old record is dropped with a warning, and the new row is stamped
        only for the guest that asked for it now. Without that, a host-made "new
        chat" on a recycled id would be handed to the previous guest.
        """
        payload = await self._rpc("sessions.create", {"title": title, "cwd": cwd, "model": model})
        fresh = session_from_wire(payload)
        if fresh.id in self._owners:
            self._clear_owner(
                fresh.id,
                reason="the agent handed out a session id it had already used "
                "(recycled id: the previous session is gone from the agent's own store)",
            )
        session = self._adopt(fresh)
        if owner_code_id:
            self._remember_owner(session.id, str(owner_code_id), since=_iso(session.created_at))
            session.owner_code_id = str(owner_code_id)
        return session

    async def get_session(self, session_id: str) -> WireSession:
        return self._adopt(await self._rpc("sessions.get", {"id": session_id}))

    async def delete_session(self, session_id: str) -> None:
        await self._rpc("sessions.delete", {"id": session_id})
        self._sessions.pop(session_id, None)
        self._summaries.pop(session_id, None)
        self._owners.pop(session_id, None)
        if self._owner_store is not None:
            # Same rule the router applies (T845): once the agent says the id is
            # gone, its owner row goes too — an id the agent later recycles must
            # not come back owned by the previous guest.
            self._owner_store.drop(session_id)
        self._pinned = [item for item in self._pinned if item.get("id") != session_id]

    def _remember_owner(self, session_id: str, owner_code_id: str, *, since: str | None) -> None:
        """Keep a guest's digest in memory **and**, when wired, on disk (T1007)."""
        self._owners[session_id] = _Owner(owner_code_id, since)
        self._owner_misses.pop(session_id, None)
        if self._owner_store is not None:
            self._owner_store.set_owner(session_id, owner_code_id, since=since)

    def _owner_for(self, session: WireSession) -> str | None:
        """The digest to stamp on *session*, or ``None`` when the guard refuses.

        The owner record is applied only when the live row can be the session it
        was recorded for (T1040). A row that provably belongs to a *different*
        incarnation of the same id — its ``created_at`` predates the recorded
        birth stamp — is answered **without** the owner, the stale record is
        dropped, and one warning records why (a silent drop would leave the next
        reader guessing). An id with no record, or a record with no stamp (one
        written before T1040), keeps the old behaviour: an unknown is not a
        mismatch, or every pre-existing guest session would lose its owner.
        """
        record = self._owners.get(session.id)
        if record is None:
            return None
        # T1061: a derived ``created_at`` (``sessions.birth_time`` false) cannot
        # prove a different incarnation — the comparison is disabled for it.
        verifiable = self.capabilities.get("sessions.birth_time") is not False
        if birth_stamp_allows(record.since, session.created_at, verifiable=verifiable):
            return record.code
        self._clear_owner(
            session.id,
            reason=(
                "the live row's created_at "
                f"({_iso(session.created_at)}) predates the owner's birth stamp "
                f"({record.since}): the agent reused the id for another session"
            ),
        )
        return None

    def _clear_owner(self, session_id: str, *, reason: str) -> None:
        """Drop one stale owner row (memory + file) and log why (T1040).

        The whole row goes, not just the digest: it described a session the
        agent no longer has (or a *different* session now holding the id), so its
        pin/title belong to nothing either. This is the same cleanup
        :meth:`delete_session` does when the host is the one that learns first.
        """
        record = self._owners.pop(session_id, None)
        self._owner_misses.pop(session_id, None)
        if self._owner_store is not None:
            self._owner_store.drop(session_id)
        if record is not None:
            log.warning(
                "not stamping owner %s on session %s: %s; the record is dropped",
                _short(record.code),
                session_id,
                reason,
            )

    async def _reconcile_owners(self, payload: Mapping[str, Any]) -> None:
        """Drop owner records whose session the agent no longer lists (T1040).

        A cache fact must never fail a read, and it must never invent a
        deletion: the check runs only when the adapter itself answered
        ``has_more: false`` — silence about completeness is not completeness.
        Paging is followed up to :data:`OWNER_RECONCILE_MAX_PAGES` while unknown
        owner ids remain, and an id must miss :data:`OWNER_MISSES_BEFORE_DROP`
        complete lists before its record goes (one empty or short reply — a
        bridge that swallowed an agent error — must not take a live guest's
        session away).
        """
        if not self._owners:
            return
        try:
            seen = _row_ids(payload)
            complete = _page_complete(payload)
            cursor = payload.get("next_before")
            pages = 0
            while (
                not complete
                and set(self._owners) - seen
                and pages < OWNER_RECONCILE_MAX_PAGES
                and isinstance(cursor, str)
                and cursor
            ):
                pages += 1
                page = await self._rpc(
                    "sessions.list", {"limit": OWNER_RECONCILE_PAGE, "before": cursor}
                )
                if not isinstance(page, Mapping):
                    return
                seen |= _row_ids(page)
                complete = _page_complete(page)
                cursor = page.get("next_before")
        except Exception as exc:  # a cache fact never breaks a read
            log.debug("owner reconcile skipped for %s: %s", self.agent_id, exc)
            return
        if not complete:
            return
        stale: list[str] = []
        for session_id in self._owners:
            if session_id in seen:
                self._owner_misses.pop(session_id, None)
                self._owner_disproved.discard(session_id)
                continue
            misses = self._owner_misses.get(session_id, 0) + 1
            if misses < OWNER_MISSES_BEFORE_DROP:
                self._owner_misses[session_id] = misses
                continue
            stale.append(session_id)
        # T1062: a list that lies about completeness must not clear a live
        # guest's record. Confirm every candidate with a direct `sessions.get`:
        # a row still there disproves the list (logged as a stable event), a
        # not-found confirms the deletion, and any other error leaves the record
        # alone (unknown is not evidence).
        confirmed: list[str] = []
        for session_id in stale:
            try:
                await self._rpc("sessions.get", {"id": session_id})
            except (KeyError, AdapterSessionMissing):
                confirmed.append(session_id)
            except Exception as exc:  # noqa: BLE001 - a cache fact never breaks a read
                log.debug("owner reconcile could not confirm %s: %s", session_id, exc)
                continue
            else:
                self._owner_misses.pop(session_id, None)
                if session_id not in self._owner_disproved:
                    self._owner_disproved.add(session_id)
                    log.warning(
                        "keeping owner record for session %s: a complete-looking list "
                        "missed it but sessions.get still answers the row (the adapter's "
                        "list is incomplete or its has_more is false)",
                        session_id,
                        extra={
                            "event": OWNER_RECONCILE_DISPROVED_EVENT,
                            "agent": self.agent_id,
                            "session_id": session_id,
                        },
                    )
        for session_id in confirmed:
            self._clear_owner(
                session_id,
                reason=f"the agent no longer lists the session in {OWNER_MISSES_BEFORE_DROP} "
                "complete lists (deleted or reaped outside the host, so its owner "
                "record is stale)",
            )
        if confirmed:
            log.warning(
                "dropped %d stale owner record(s) for %s: %s",
                len(confirmed),
                self.agent_id or self.name or "adapter",
                ", ".join(confirmed),
                extra={
                    "event": OWNER_RECONCILE_EVENT,
                    "agent": self.agent_id,
                    "count": len(confirmed),
                    "session_ids": confirmed,
                },
            )

    # ------------------------------------------------- §33 subagents (read-only)
    async def _subagent_summaries(self, parent_ids: Sequence[str]) -> dict[str, dict[str, Any]]:
        """``{parent_id: summary}`` for a whole page — served from the read cache.

        The service asks right after the list/detail read that populated it, so
        no extra round trip is made and the agent's single batch query is never
        repeated per session. Parents with no children are absent (contract
        §33.4), exactly like ``runtime.subagent_summaries`` in nini-core.
        """
        found: dict[str, dict[str, Any]] = {}
        for parent_id in parent_ids:
            summary = self._summaries.get(str(parent_id))
            if summary and summary.get("total"):
                found[str(parent_id)] = dict(summary)
        return found

    async def _subagent_summary(self, parent_id: str) -> dict[str, Any]:
        """One parent's aggregate (what ``GET /api/sessions/{id}/children`` needs).

        Served from the read cache; a miss is one ``sessions.get`` (which carries
        the summary) rather than a second RPC design. A parent with no children
        answers the empty aggregate, exactly like ``runtime.subagent_summary``.
        """
        key = str(parent_id)
        if key not in self._summaries:
            with contextlib.suppress(Exception):
                await self.get_session(key)
        summary = self._summaries.get(key)
        if summary and summary.get("total"):
            return dict(summary)
        return {"total": 0, "running": 0, "descendants": 0, "children": []}

    # ------------------------------------------------------ §32 pinning (write)
    async def list_pinned_sessions(self, limit: int = 50) -> list[WireSession]:
        """The `pinned` block (contract §32).

        ``sessions.list`` already carries it, so the cached block is authoritative
        until the next list; the dedicated RPC is only used when the cache is
        empty (e.g. another client pinned something) and the agent supports it.
        """
        size = max(int(limit), 1)
        if not self._pinned_known:
            try:
                payload = await self._rpc("sessions.pinned", {"limit": size})
            except NotImplementedError:
                self._pinned_known = True
                return []
            items = payload.get("items") if isinstance(payload, Mapping) else None
            self._pinned = [dict(item) for item in items or () if isinstance(item, Mapping)]
            self._pinned_known = True
        return [self._adopt(raw) for raw in self._pinned[:size]]

    async def _pin_session(self, session_id: str, pinned: bool = True) -> WireSession:
        """Pin/unpin (contract §32); bound only when the agent declares it."""
        self._require("sessions.pin")
        payload = await self._rpc("sessions.pin", {"id": session_id, "pinned": bool(pinned)})
        raw = payload.get("session") if isinstance(payload, Mapping) else payload
        session = self._adopt(raw)
        # The cached pin block is stale in both directions now; drop the row and
        # put it back on top when it is still pinned (pin order is newest first).
        self._pinned = [item for item in self._pinned if item.get("id") != session_id]
        if session.pinned_at is not None:
            self._pinned.insert(0, session.model_dump(mode="json"))
        return session

    async def _rename_session(self, session_id: str, title: str) -> WireSession:
        """Rename (contract §35); bound only when the agent declares it.

        The agent owns the store, so this only forwards ``sessions.rename`` and
        adopts the returned session (which may carry a §33 summary). Untouched
        fields — `updated_at` in particular — come straight from the agent.
        """
        self._require("sessions.rename")
        payload = await self._rpc("sessions.rename", {"id": session_id, "title": title})
        raw = payload.get("session") if isinstance(payload, Mapping) else payload
        return self._adopt(raw)

    async def _update_session(self, session_id: str, **fields: Any) -> WireSession:
        """Move/rename one session through the optional hooks (R2 / §35).

        ``cwd`` is the agent-side workspace move (``sessions.cwd``); ``title``
        stays on ``sessions.rename``. A caller may pass either or both — the
        move is applied first so the rename answers for the session at its new
        location. No fields at all is a caller bug (``ValueError``).
        """
        cwd = fields.get("cwd")
        title = fields.get("title")
        if cwd is None and title is None:
            raise ValueError("update_session requires cwd or title")
        session: WireSession | None = None
        if cwd is not None:
            self._require("sessions.cwd")
            payload = await self._rpc("sessions.cwd", {"id": session_id, "cwd": cwd})
            raw = payload.get("session") if isinstance(payload, Mapping) else payload
            session = self._adopt(raw)
        if title is not None:
            session = await self._rename_session(session_id, str(title))
        assert session is not None
        return session

    async def _set_session_model(self, session_id: str, ref: str) -> WireSession:
        """Switch an existing session's future turns to ``ref`` (contract §35.5).

        Only an agent that declared ``sessions.model`` can serve this; the
        descriptor hides the name otherwise and :meth:`_require` raises
        :class:`ModelSwitchUnsupported` (``501 model_switch_unsupported``) for a
        direct call. The agent owns the session row, so the reply is adopted like
        a rename: `updated_at` / `pinned_at` / `status` stay exactly as the agent
        reported them.
        """
        self._require("sessions.model")
        payload = await self._rpc("sessions.model", {"id": session_id, "model": ref})
        raw = payload.get("session") if isinstance(payload, Mapping) else payload
        return self._adopt(raw)

    async def _agents(self) -> dict[str, Any]:
        """ADR-0006: the agent catalogue a multi-agent adapter publishes."""
        payload = await self._rpc("agents.list")
        return dict(payload) if isinstance(payload, Mapping) else {}

    # ------------------------------------------------ agent history (optional)
    async def _remote_sessions(
        self,
        limit: int = 50,
        before: str | None = None,
        cwd: str | None = None,
        scope: str = "workspace",
        include_subagents: bool = False,
    ) -> dict[str, Any]:
        """The agent's own sessions (``sessions.remote``), newest first, paged.

        ``scope`` is ``workspace`` (default: ``cwd``, i.e. the daemon workspace)
        or ``all`` (no cwd filtering at all). ``cwd=None`` is *not* "everything":
        an omitted argument is not an opt-out, so the explicit ``scope="all"`` is
        the only way to ask for the machine-wide list. ``include_subagents`` is
        forwarded to an agent that filters its child sessions (the ACP bridge
        hides them by default); a plain adapter simply never sees the key. Rows
        are passed through as the agent reported them — they are *not* Nini
        sessions yet (no binding, no transcript), so they must not enter the
        session cache the way ``list_sessions`` rows do. ``adopt_session`` turns
        one into a Nini session.
        """
        params: dict[str, Any] = {"limit": max(int(limit), 1), "scope": scope}
        if before:
            params["before"] = before
        if cwd:
            params["cwd"] = cwd
        if include_subagents:
            params["include_subagents"] = True
        payload = await self._rpc("sessions.remote", params)
        result = payload if isinstance(payload, Mapping) else {}
        items = [dict(item) for item in result.get("items") or () if isinstance(item, Mapping)]
        return {
            "items": items,
            "has_more": bool(result.get("has_more", False)),
            "next_before": result.get("next_before"),
        }

    async def _adopt_session(
        self, session_id: str, *, title: str | None = None, cwd: str | None = None
    ) -> tuple[WireSession, bool]:
        """Import one of the agent's sessions (``sessions.adopt``), idempotently.

        The reply is adopted into the session cache and stamped with this
        runtime's agent id, exactly like a create — the router binds the id, so
        the next ``messages.list`` (and the first ``session/load`` it triggers)
        routes back to this agent.
        """
        params: dict[str, Any] = {"id": session_id}
        if title:
            params["title"] = title
        if cwd:
            params["cwd"] = cwd
        payload = await self._rpc("sessions.adopt", params)
        body = payload if isinstance(payload, Mapping) else {}
        raw = body.get("session", payload)
        return self._adopt(raw), bool(body.get("already"))

    async def list_messages(self, session_id: str, limit: int = 200) -> list[WireMessage]:
        payload = await self._rpc(
            "messages.list", {"session": session_id, "limit": max(int(limit), 1)}
        )
        items = (payload or {}).get("items") if isinstance(payload, Mapping) else None
        return [message_from_wire(item) for item in items or []]

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        """Cold-start payload (§11.2); degrades to the two primitive reads."""
        try:
            payload = await self._rpc("snapshot", {"session": session_id})
        except NotImplementedError:
            session = await self.get_session(session_id)
            messages = await self.list_messages(session_id, limit=1000)
            return {"session": session, "messages": messages, "last_seq": self._wire_seq}
        if not isinstance(payload, Mapping):
            raise AdapterProtocolError("snapshot result must be an object")
        session = session_from_wire(payload.get("session"))
        messages = [message_from_wire(item) for item in payload.get("messages") or []]
        self._sessions[session.id] = session
        return {
            "session": session,
            "messages": messages,
            "last_seq": int(payload.get("last_seq") or 0),
        }

    async def history_page(
        self,
        session_id: str,
        *,
        limit: int,
        before: str | None = None,
        window: int = 1000,
    ) -> dict[str, Any] | None:
        """One page from an adapter that declared a trusted message cursor (T1231).

        Only an adapter whose handshake carries ``messages.paging`` (meaning its
        ``messages.list`` really honours ``before`` and reports a truthful
        ``has_more`` / ``oldest_seq`` / optional ``truncated``) is read through
        its cursor. An untrusted adapter answers ``None`` so the service falls
        back to its local window (which says ``truncated`` instead of guessing).
        """
        if not self.capabilities.get("messages.paging"):
            return None
        size = max(1, min(int(limit), int(window)))
        params: dict[str, Any] = {"session": session_id, "limit": size}
        if before not in (None, ""):
            params["before"] = before
        payload = await self._rpc("messages.list", params)
        if not isinstance(payload, Mapping):
            return None
        items = payload.get("items") or []
        oldest = payload.get("oldest_seq")
        if items and not isinstance(oldest, int):
            return None
        messages = [message_from_wire(item) for item in items]
        return {
            "items": messages,
            "has_more": bool(payload.get("has_more")),
            "oldest_seq": int(oldest) if isinstance(oldest, int) else None,
            "truncated": bool(payload.get("truncated", False)),
        }

    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict[str, Any]] | None = None,
        *,
        client_request_id: str | None = None,
        delivery: str | None = None,
        queue: bool = False,
        priority: bool = False,
        author: dict[str, Any] | None = None,
    ) -> str:
        """Deliver a prompt, forwarding §36 values **only** when declared.

        The standard is the core engine's: an agent that can take a mid-turn
        message says so in its handshake (``prompt.delivery`` + ``prompt.queue``)
        and then receives the same kwargs core gets. A bridge that declares
        neither is told the truth (``DeliveryUnsupported`` → 409
        `delivery_unsupported`); the daemon never invents steer semantics for it.

        ``author`` (T816/T847) is message metadata, so it rides the **nini** RPC,
        never the ACP wire: an adapter that can persist who spoke declares
        ``prompt.author`` in its handshake (an `AdapterServer` does that
        automatically when its ``prompt`` names the kwarg), and only then is the
        identity sent. A bridge (ACP, OpenCode's HTTP API) has nowhere to store
        it and never sees it — the drop is logged here, in the daemon's own log,
        instead of disappearing at a hop the operator cannot see.
        """
        params: dict[str, Any] = {"session": session_id, "text": text}
        if client_request_id:
            params["client_request_id"] = client_request_id
        if attachments:
            params["attachments"] = attachments
        if author is not None:
            if self.capabilities.get("prompt.author"):
                params["author"] = author
            elif not self._author_drop_logged:
                # Once per adapter, not once per message: an install whose agent
                # simply cannot store an author would otherwise flood the log on
                # every guest prompt. The first drop is the trace an operator
                # needs; the rest are debug (T847: never silent, never a storm).
                self._author_drop_logged = True
                log.warning(
                    "adapter %s did not declare 'prompt.author': dropping the speaker identity "
                    "for session %s (its messages read back {'kind': 'unknown'}; further drops "
                    "are logged at debug level)",
                    self.agent_id or self.name or self.spec.describe(),
                    session_id,
                )
            else:
                log.debug(
                    "adapter %s dropped the speaker identity for session %s (no prompt.author)",
                    self.agent_id or self.name or self.spec.describe(),
                    session_id,
                )

        if delivery is not None:
            self._require_delivery()
            params["delivery"] = delivery
        if queue:
            self._require_queue()
            params["queue"] = True
        if priority:
            params["priority"] = True
        payload = await self._rpc("prompt", params)
        message_id = payload.get("message_id") if isinstance(payload, Mapping) else None
        if not isinstance(message_id, str) or not message_id:
            raise AdapterProtocolError("prompt result must carry a message_id")
        return message_id

    async def abort(self, session_id: str) -> bool:
        payload = await self._rpc("abort", {"session": session_id})
        if isinstance(payload, Mapping):
            return bool(payload.get("aborted", True))
        return True

    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        by: str = "cli",
        scope: str = "once",
        tool: str | None = None,
    ) -> dict[str, Any] | None:
        payload = await self._rpc(
            "permissions.resolve",
            {
                "request_id": request_id,
                "decision": decision,
                "by": by,
                "scope": scope,
                "tool": tool,
            },
        )
        return dict(payload) if isinstance(payload, Mapping) else None

    async def permission_row(self, request_id: str) -> dict[str, Any] | None:
        """The T1028/T1109 attribution read, answered from what the agent announced.

        The row itself is the **agent's** (it is the process that runs the tool),
        so this is not a ledger read like ``SqliteRuntime.permission_row``: it is
        the announcement this runtime saw, replayed with one derived fact —
        ``attributed``, meaning *the agent positively named the initiator*. That
        flag is what keeps the two "no author" cases apart:

        * core: no initiator recorded (a direct ``start()``) is a positive
          statement about a row the daemon owns — the visitor keeps its grant;
        * adapter: no ``author`` on the request is an **absence** of information
          (an adapter written before the field existed) — the daemon, which never
          saw the row, must not let a visitor settle it.

        An unknown id answers ``None`` like any runtime that has no row for it.
        """
        row = self._asks.get(request_id)
        if row is None:
            return None
        author = row.get("author")
        kind = author.get("kind") if isinstance(author, Mapping) else None
        return {
            "id": row["id"],
            "session": row.get("session"),
            "tool": row.get("tool"),
            "author": dict(author) if isinstance(author, Mapping) else None,
            # `unknown` is not an attribution: it says the agent could not tell.
            "attributed": bool(kind) and kind != "unknown",
        }

    async def _console_log_page(
        self, session_id: str, *, limit: int = 50, before: str | None = None
    ) -> dict[str, Any]:
        """One page of `/consolelog` history from the agent (``console.log``).

        T1375: opencode keeps its calls in its own sqlite mirror; the adapter
        answers the same page shape the core engine's history does. The page is
        forwarded verbatim so the route never invents `has_more`/`next_before`.
        An agent that did not declare the capability is refused with the typed
        ``501 console_log_unsupported``, never an ``AttributeError`` 500.
        """
        self._require("console.log")
        size = max(1, min(int(limit), 200))
        params: dict[str, Any] = {"session": session_id, "limit": size}
        if before not in (None, ""):
            params["before"] = before
        payload = await self._rpc("console.log", params)
        if not isinstance(payload, Mapping):
            raise AdapterProtocolError("console.log result must be an object")
        return dict(payload)

    async def _list_session_jobs(self, session_id: str) -> list[dict[str, Any]]:
        """T1376: background jobs owned by one session (``sessions.jobs``).

        ``sessions.jobs.list {session}`` → ``{items: [...]}``. Mirrors the
        daemon's ``GET /api/shell/jobs?session=`` row shape. An agent that did
        not declare ``sessions.jobs`` is refused with the typed
        ``501 session_jobs_unsupported``, never ``AttributeError``.
        """
        self._require("sessions.jobs")
        payload = await self._rpc("sessions.jobs.list", {"session": session_id})
        rows = payload.get("items") if isinstance(payload, Mapping) else payload
        return [dict(item) for item in rows or () if isinstance(item, Mapping)]

    async def _cancel_session_job(self, job_id: str) -> dict[str, Any]:
        """T1376: cancel one agent-owned background job (``sessions.jobs``).

        ``sessions.jobs.cancel {id}`` → ``{ok, job_id, status}``. The hook on
        the agent performs the real cancel call; this only forwards the reply.
        """
        self._require("sessions.jobs")
        payload = await self._rpc("sessions.jobs.cancel", {"id": job_id})
        result = dict(payload) if isinstance(payload, Mapping) else {}
        result.setdefault("ok", True)
        result.setdefault("job_id", job_id)
        return result

    async def _list_questions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        """T1361: pending decision cards from the agent's ``questions.list`` RPC."""
        self._require("questions")
        params: dict[str, Any] = {}
        if session_id is not None:
            params["session"] = session_id
        payload = await self._rpc("questions.list", params)
        raw = payload.get("items") if isinstance(payload, Mapping) else payload
        if not isinstance(raw, (list, tuple)):
            return []
        rows: list[dict[str, Any]] = []
        for item in raw:
            if not isinstance(item, Mapping):
                continue
            row = dict(item)
            card = self._question_cards.get(str(row.get("id") or ""))
            if card is not None:
                # Internal enrichment only (the service strips `author` from the
                # list response): an adapter that listed a form without an author
                # still gets the one it announced on `question.requested`.
                if row.get("author") is None and card.get("author") is not None:
                    row["author"] = dict(card["author"])
                if row.get("tool_call_id") is None and card.get("tool_call_id"):
                    row["tool_call_id"] = card["tool_call_id"]
            rows.append(row)
        return rows

    async def _question_row(self, request_id: str) -> dict[str, Any] | None:
        """T1361/T1124: the announced card's attribution, answered from events.

        Like :meth:`permission_row` this is not a ledger read (the card lives in
        the agent's process): it is the ``question.requested`` announcement
        replayed with ``attributed`` — the agent positively named the initiator.
        An absent author, or ``{"kind": "unknown"}``, is **not** an attribution;
        the service then treats the card as host-only (fail-closed).
        """
        self._require("questions")
        row = self._question_cards.get(request_id)
        if row is None:
            return None
        author = row.get("author")
        kind = author.get("kind") if isinstance(author, Mapping) else None
        return {
            "id": row["id"],
            "session": row.get("session"),
            "tool_call_id": row.get("tool_call_id"),
            "author": dict(author) if isinstance(author, Mapping) else None,
            "attributed": bool(kind) and kind != "unknown",
        }

    async def _resolve_question(
        self,
        request_id: str,
        answers: Any,
        by: str = "cli",
        *,
        reason: str | None = None,
    ) -> dict[str, Any] | None:
        """T1361: deliver one §40 answer through ``questions.resolve``.

        An unknown card comes back as the adapter's ``session_not_found`` error,
        which :meth:`_rpc` translates to ``KeyError`` — the sentinel the service
        maps to ``404 unknown_question``.
        """
        self._require("questions")
        params: dict[str, Any] = {
            "request_id": request_id,
            "answers": answers,
            "by": by,
        }
        if reason is not None:
            params["reason"] = reason
        payload = await self._rpc("questions.resolve", params)
        return dict(payload) if isinstance(payload, Mapping) else None

    # ------------------------------------------------------------------ extras
    @property
    def wire_seq(self) -> int:
        """Last wire-ish seq stamped on `replay()`/`subscribe()` events."""
        return self._wire_seq


def _str_or_none(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


class _RemoteError(Exception):
    """Internal carrier for a JSON-RPC `error` object."""

    def __init__(self, code: int, message: str, data: Mapping[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = dict(data or {})

    @property
    def name(self) -> str:
        raw = self.data.get("code")
        return str(raw) if raw else "adapter_failed"


# ---------------------------------------------------------------------------
# Handshake probe (used by the daemon before it commits to an adapter)
# ---------------------------------------------------------------------------


async def probe(
    spec: AdapterSpec,
    *,
    workspace: str | None = None,
    timeout: float | None = None,
) -> dict[str, Any]:
    """Spawn/attach once and hand the adapter back if it says hello.

    The daemon uses this before switching off the stub: a broken adapter must be
    a loud startup error, never a daemon that answers every request with 503.
    """
    # A probe must never mutate the caller's spec: `restart` is the daemon's
    # decision for the *live* runtime, not for a one-shot handshake check.
    probe_spec = dataclasses.replace(spec, restart=False)
    runtime = RemoteRuntime(probe_spec, workspace=workspace)
    budget = timeout or spec.handshake_timeout
    try:
        await asyncio.wait_for(runtime.start(), timeout=max(budget, 1.0) + 1.0)
        return {
            "name": runtime.name,
            "version": runtime.agent_version,
            "capabilities": dict(runtime.capabilities),
            "transport": spec.transport,
        }
    finally:
        with contextlib.suppress(Exception):
            await runtime.stop()


def probe_sync(
    spec: AdapterSpec,
    *,
    workspace: str | None = None,
    timeout: float | None = None,
) -> dict[str, Any] | None:
    """:func:`probe` for a synchronous caller (``create_runtime`` in the daemon).

    When an event loop is already running (a test that builds an app inside
    ``async def``), ``asyncio.run`` cannot be used; the caller gets ``None`` and
    the real handshake happens in ``start()``.
    """
    import asyncio as _asyncio

    try:
        _asyncio.get_running_loop()
    except RuntimeError:
        pass
    else:  # pragma: no cover - only reachable from an async test harness
        return None
    return _asyncio.run(probe(spec, workspace=workspace, timeout=timeout))


__all__ = ["OPTIONAL_CAPABILITIES", "RemoteRuntime", "probe", "probe_sync"]
