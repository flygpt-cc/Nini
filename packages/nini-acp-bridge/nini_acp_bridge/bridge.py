"""Nini adapter (contract §25) implemented on top of the Agent Client Protocol.

The bridge is a pure translation layer:

```text
nini-service ──JSON-RPC──▶ AcpBridge ──ACP frames──▶ `opencode acp`
      ▲                        │
      └──── event{seq,…} ◀─────┘   (SeqStore persists the seq before sending)
```

Nine methods map onto ACP (see ``docs/ACP-BRIDGE.md`` for the full table)::

    initialize            → ACP initialize
    sessions.create       → session/new (+ session/set_config_option for model)
    sessions.list         → ACP session/list + local UI metadata (paged)
    sessions.get          → the merged list above
    sessions.delete       → a local tombstone only (never ACP session/delete)
    messages.list         → in-memory transcript, paged (session/load on first read)
    snapshot              → in-memory transcript, latest page (session/load on first read)
    prompt                → session/load first when the agent lacks the id, then session/prompt
    abort                 → session/cancel notification
    permissions.resolve   → answer to session/request_permission

**The agent is the only source of truth for sessions.** ``sessions.list`` is the
agent's own ``session/list`` (plus the sessions this process just created, plus
the optional sqlite index another layer may supply), overlaid with the few things
ACP has no concept of and the bridge therefore owns in ``sessions.json``: the pin
(§32), a user title override (§35) and the last known model (§35.5). A session the
agent no longer reports is simply gone from the list — there is no durable Nini
copy to resurrect it from. Rows in ``sessions.json`` that are neither in the
agent's list nor created by this process are filtered out (they used to open onto
"no messages"). A local *tombstone* records "the user deleted this in Nini" so a
deleted agent session stays hidden without touching the agent's history.

``sessions.remote`` is kept as the *browse / import* view (``session/list`` minus
everything the bridge already owns). It is now redundant for browsing — those
rows are visible in ``sessions.list`` any way — but hosts still use it to tell
"not imported yet" apart, and ``sessions.adopt`` remains the explicit import.

``session/list`` is *wider* than "the user's conversations": an agent that
delegates (opencode) reports every subagent session there — 84 of 100 rows on a
working machine, each tagged ``_meta["opencode/child-session"]``. Those belong
to a parent turn, not to the user's list, so ``sessions.remote`` skips them by
default (``{include_subagents: true}`` opts back in). ``sessions.list`` has no
such filter: it shows exactly what the agent reports.

An agent that keeps its index in **sqlite** and answers ``session/list`` with
``-32601`` (WorkBuddy: ``~/.workbuddy/workbuddy.db``) is not history-less: it
still honours ``session/load``, so every id is resumable and only enumeration is
missing. ``--session-db PATH`` points the bridge at that file and
``sessions.remote`` / ``sessions.adopt`` turn on as if the agent listed — the
sqlite rows are re-spelled as ``session/list`` rows and merged (ACP wins on an
id both sides know) before the one existing paging path runs. The database is
opened read-only and a broken one only means "empty history" plus one warning.

``messages.list`` / ``snapshot`` answer from an **in-memory** transcript cache
(see ``history.py``; 200 sessions LRU, 2000 messages / 4000 parts per session).
Nothing is written to disk any more. The first read of a session this process has
no messages for replays ACP ``session/load`` once and caches it; every later read
pages that cache (≤1000 rows per response). A bridge restart drops the cache, so
the first read after a restart replays again — slower, never stale.
``session/load`` makes the agent replay its whole transcript synchronously before
answering, which is the only end-of-replay marker ACP gives us.

Having the transcript is **not** the same as the agent having the session. ACP
sessions live in the agent process's memory while the transcript lives in this
process's cache, so an id can still be cached here and be unknown to the agent:
``session/prompt`` then answers ``-32602 session not found``. ``prompt``
therefore calls :meth:`AcpBridge._ensure_acp_loaded` first: one ``session/load``
per agent process with a **null recorder** (nothing is recorded, nothing is
emitted: history is read from the cache, so a replay kept here would only
duplicate the messages the turn itself mints), and ``session_missing`` when the
agent really no longer knows the id.

Deliberate non-goals: image parts, fork/resume, and any Nini business rule
(queueing, budgets, approvals) — those stay in the host. Rename/pin (§32/§35)
are supported as **bridge-local metadata** in ``sessions.json`` (the agent is
not told); the model switch (§35.5) is ACP ``session/set_config_option`` and is
declared only when the agent really offers a ``model`` config option.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import time
from collections import OrderedDict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nini_adapter import AdapterError, AdapterServer
from nini_adapter.protocol import (
    ADAPTER_FAILED,
    INVALID_PARAMS,
    METHOD_NOT_FOUND,
    SessionBusy,
    messages_to_wire,
    optional_int,
    require_str,
    session_to_wire,
)
from nini_adapter.server import PINNED_LIMIT, SESSION_TITLE_MAX, _scope_items, _session_scope
from nini_protocol import Message, Part, Session, SessionStatus, TurnReason, utcnow

from . import mapping, paging
from .authstate import (
    DEFAULT_AUTH_COOLDOWN,
    AuthAttempt,
    clear_auth_attempt,
    cooldown_remaining,
    read_auth_attempt,
    record_auth_attempt,
    remember_auth_url,
)
from .history import ReplayRecorder, TranscriptCache, clamp_page
from .session_db import SessionDB
from .session_index import SESSION_INDEX_CAPACITY, SessionIndex
from .supervisor import AcpSupervisor
from .transcript import SessionState, TranscriptStore
from .transport import (
    DEFAULT_PROMPT_IDLE_TIMEOUT,
    AcpError,
    AcpProcessExited,
    AcpRpcError,
    AcpTimeout,
    AcpUnavailable,
)

log = logging.getLogger("nini_acp_bridge.bridge")

DEFAULT_REQUEST_TIMEOUT = 30.0
"""Flat budget for one ACP request — short calls only (see the turn budget)."""

# ``DEFAULT_PROMPT_IDLE_TIMEOUT`` (how long a **turn** may stay silent before it
# fails, ``--prompt-timeout``, re-exported below) is imported from `.transport`:
#
# ``request_timeout`` (30s) is the right budget for the short calls that back the
# UI (``initialize``, ``session/new``, ``session/load``, ``sessions.list``), but it
# is the wrong budget for ``session/prompt``: a normal turn ("model thinks, then
# runs tools") routinely outlives 30s *without* being stuck, and ACP keeps sending
# ``session/update`` frames all the way through. So a prompt is bounded by
# **silence**, not by the wall clock: every frame about that session re-arms the
# clock, and only that many seconds of no-progress fails the turn.
DEFAULT_PERMISSION_TIMEOUT = 60.0
"""With no answer from any client, deny after this (T1142).

Strictly shorter than ``DEFAULT_PROMPT_IDLE_TIMEOUT`` (120s): the ask must be
denied while the turn is still alive, so a visitor sees "approval timed out,
turn finished" rather than the turn's own ``acp_error: made no progress``."""
DEFAULT_ABORT_TIMEOUT = 10.0
DEFAULT_AUTH_TIMEOUT = 1800.0
"""``authenticate`` may block while a human finishes a browser login (30 min)."""
DEFAULT_AUTH_RETRY_WAIT = 120.0
"""How long one **turn** waits for an in-flight login before reporting auth_required."""
DEFAULT_SESSION_NEW_AUTH_WAIT = 10.0
"""How long ``session/new`` waits for an in-flight login before failing fast.

A *turn* may legitimately wait for a human (a prompt the user already sent);
creating a *session* is the moment the UI has nothing to show but a spinner, so
it must return the login URL quickly instead of holding ``POST /api/sessions``
for the full :data:`DEFAULT_AUTH_RETRY_WAIT`. The background login keeps running;
finishing it in the browser is enough for the retry.
"""
DEFAULT_SESSION_PAGE = 50
MAX_SESSION_PAGE = SESSION_INDEX_CAPACITY
"""``sessions.list`` walks at most the persisted index; one page never exceeds it."""

LOAD_UNSUPPORTED = "unsupported"
"""The agent does not advertise ACP ``loadSession``: history reads are empty."""

LOAD_UNKNOWN = "unknown"
"""The id is neither in Nini's index nor in the agent's ``session/list``."""

AUTH_REQUIRED = "auth_required"
"""``error.data.code`` for "this agent wants ``authenticate`` first".

The numeric code stays ``adapter_failed`` (-32012): the adapter contract's error
table is frozen, so the extra detail rides in ``data`` (``code`` is overridden by
:class:`AcpAuthRequired`) together with ``method`` / ``available`` / ``auth_url``.
"""

SESSION_MISSING = "session_missing"
"""``error.data.code`` for "the agent no longer knows this session id".

ACP keeps its sessions **in memory on the agent side**: a restarted agent no
longer knows an id this bridge may still have cached, so ``session/prompt`` for
it answers ``-32602 Invalid params: session not found``. The numeric code stays
``adapter_failed`` (-32012) for the same reason as :data:`AUTH_REQUIRED`; hosts
switch on ``data.code`` instead of re-reading that JSON-RPC text.
"""

_SESSION_MISSING_TEXT = "这条会话在 {agent} 里已不存在（可能已在 agent 侧被删除）"


class AcpAuthRequired(AdapterError):
    """The agent refuses to work until ACP ``authenticate`` succeeds.

    Raised for the three ways a configured ``--acp-auth`` can fail: the method is
    not advertised, ``authenticate`` errors out, or the agent keeps answering
    ``Authentication required`` after an authenticate + retry. The login URL (when
    the agent published one via an ``authUrl`` notification) travels in the error
    so the host can show it instead of a bare "failed".
    """

    code = ADAPTER_FAILED

    def __init__(
        self,
        message: str,
        *,
        method: str | None = None,
        available: Sequence[str] | None = None,
        auth_url: str | None = None,
        acp_code: int | None = None,
        acp_message: str | None = None,
        last_attempt: str | None = None,
        retry_after: float | None = None,
    ) -> None:
        data: dict[str, Any] = {"code": AUTH_REQUIRED}
        if method is not None:
            data["method"] = method
        if available is not None:
            data["available"] = list(available)
        if auth_url:
            data["auth_url"] = auth_url
        if acp_code is not None:
            data["acp_code"] = acp_code
        if acp_message:
            data["acp_message"] = acp_message
        if last_attempt:
            # Set when the cooldown (not a live login) is why nothing was started:
            # the host can show "上次尝试 20:52" instead of a bare "failed".
            data["last_attempt"] = last_attempt
        if retry_after is not None:
            data["retry_after"] = int(max(0.0, retry_after))
        super().__init__(message, data=data)


class SessionMissing(AdapterError):
    """The agent does not know this session id any more.

    Raised **before** a turn starts (from :meth:`AcpBridge._ensure_acp_loaded`),
    so the client gets a synchronous, typed answer instead of a turn whose first
    frame is a bare ``-32602``. The numeric code stays ``adapter_failed``
    (-32012) — the adapter contract's error table is frozen — and the
    machine-readable reason rides in ``error.data.code`` (``session_missing``),
    together with the agent's own words in ``acp_code`` / ``acp_message``.
    """

    code = ADAPTER_FAILED

    def __init__(
        self,
        agent: str,
        *,
        acp_code: int | None = None,
        acp_message: str | None = None,
    ) -> None:
        data: dict[str, Any] = {"code": SESSION_MISSING}
        if acp_code is not None:
            data["acp_code"] = acp_code
        if acp_message:
            data["acp_message"] = acp_message
        super().__init__(_SESSION_MISSING_TEXT.format(agent=agent), data=data)


MODEL_PROBE_SESSION = "__nini_model_probe__"
"""Sentinel session id for the one-shot `set_config_option` probe.

It is never created, so the call can only answer the *method-exists* question:
opencode replies ``-32602 session not found`` (method there), an agent without
model support replies ``-32601`` (method missing). No session is mutated.
"""


@dataclass
class _Turn:
    """One in-flight ``prompt`` (the ACP session runs one turn at a time)."""

    session_id: str
    user_message_id: str
    started: float
    assistants: list[Message] = field(default_factory=list)
    parts: dict[str, Part] = field(default_factory=dict)
    tools: dict[str, Part] = field(default_factory=dict)
    tool_started: dict[str, float] = field(default_factory=dict)
    tool_done: set[str] = field(default_factory=set)
    plan_part: Part | None = None
    steps: int = 0
    finished: bool = False
    #: Who opened this turn (T1145): the ``author`` the daemon put on ``prompt``
    #: (T816/T847, ``capability: prompt.author``), kept only so a
    #: ``session/request_permission`` raised **inside** this turn can echo it back
    #: (contract §25 ``PermissionRequest.author``). ACP has no field for it — the
    #: agent's own ``session/request_permission`` never carries an identity, and
    #: ``_meta`` is explicitly not something the spec lets a client rely on — so
    #: the turn is the only place the fact can live between the two frames. ACP's
    #: wire is untouched by this.
    author: dict[str, Any] | None = None

    @property
    def assistant(self) -> Message | None:
        return self.assistants[-1] if self.assistants else None


@dataclass
class _PendingPermission:
    request_id: str
    session_id: str
    tool: str
    options: list[dict[str, Any]]
    future: asyncio.Future[dict[str, Any]]


class _NullRecorder:
    """A ``session/load`` recorder that persists nothing (and emits nothing).

    ``_ensure_acp_loaded`` replays a transcript only to make the *agent* accept a
    prompt for this id, never to build one: this process reads history from its
    own in-memory cache (``history.py``), a cold cache is replayed by the read
    path itself. Emitting these frames would re-render a history the client
    already has, and recording them into the cache would write the agent's
    replayed transcript next to the rows this turn mints (the replay is history,
    not a copy of the turn, but the prompt path has no reason to fill the cache).
    T1081 measured the earlier "a second copy of every message" inference
    (``tests/test_t1081_null_recorder_experiment.py``): swapping this recorder
    for a real ``ReplayRecorder`` on a tool-call turn produced no duplicate row
    per message id (``insert_message`` is idempotent by id — replaying the same
    frames a second time keeps the same count), but it did add the replayed
    rows to the cache. ``_on_session_update`` prefers a registered recorder over
    emitting events, so a null one is the "consume, do not record" switch.
    """

    def feed(self, update: Mapping[str, Any]) -> None:
        return None


class AcpBridge(AdapterServer):
    """AdapterServer that drives an ACP agent as if it were a native Nini agent."""

    # T1061: ACP ``session/list`` rows only carry ``updatedAt`` when the agent
    # reports no ``createdAt``, so ``created_at`` is derived, not a birth time.
    capabilities = {
        "tools": True,
        "pty": False,
        "resume": True,
        "sessions.birth_time": False,
    }
    # T1231: ``messages.list`` pages through 1-based seqs and reports
    # ``has_more`` / ``oldest_seq`` (plus ``truncated`` when the cache dropped
    # its head) honestly.
    message_cursor_trusted = True

    def __init__(
        self,
        *,
        command: str | Sequence[str] | None = None,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        http_url: str | None = None,
        http_connect: str | None = None,
        http_headers: Mapping[str, str] | None = None,
        state_dir: str | Path | None = None,
        seq_path: str | None = None,
        name: str = "OpenCode (ACP)",
        version: str = "0.1.0",
        request_timeout: float = DEFAULT_REQUEST_TIMEOUT,
        prompt_timeout: float = DEFAULT_PROMPT_IDLE_TIMEOUT,
        permission_timeout: float = DEFAULT_PERMISSION_TIMEOUT,
        abort_timeout: float = DEFAULT_ABORT_TIMEOUT,
        default_model: str | None = None,
        allow_fs: bool = False,
        auto_approve: bool = False,
        live: bool = False,
        list_remote: bool = False,
        session_db: str | Path | None = None,
        auth_method: str | None = None,
        auth_timeout: float = DEFAULT_AUTH_TIMEOUT,
        auth_retry_wait: float = DEFAULT_AUTH_RETRY_WAIT,
        session_new_auth_wait: float = DEFAULT_SESSION_NEW_AUTH_WAIT,
        auth_cooldown: float = DEFAULT_AUTH_COOLDOWN,
        max_restarts: int = 3,
        restart_window: float = 300.0,
        backoff: Sequence[float] = (0.25, 0.5, 1.0),
        transport_factory: Any = None,
    ) -> None:
        # Programmatic default is still a stdio `opencode acp`; the CLI requires
        # an explicit `--acp-command` or `--acp-http` (see `__main__`).
        if command is None and http_url is None:
            command = "opencode acp"
        state = Path(state_dir or "~/.nini/acp-bridge").expanduser()
        state.mkdir(parents=True, exist_ok=True)
        super().__init__(
            name=name,
            version=version,
            capabilities=dict(self.capabilities),
            seq_path=seq_path or str(state / "seq.json"),
            workspace=cwd,
        )
        self.command = command
        self.request_timeout = float(request_timeout)
        self.prompt_timeout = float(prompt_timeout)
        """Idle budget for one turn (``--prompt-timeout``): the clock restarts on
        every ``session/update`` for that session, so a long turn that keeps
        making progress is never cut off. ``request_timeout`` still applies to
        every other ACP method."""
        self.permission_timeout = float(permission_timeout)
        # T1142: the two clocks must never race. `permission_timeout` has to
        # fire strictly before the turn's idle budget, and a pending approval
        # additionally holds that idle clock (see `_handle_permission`). A
        # configuration that would guarantee the old collision is refused at
        # startup instead of surfacing as `acp_error: made no progress` later.
        if self.permission_timeout <= 0:
            raise ValueError(f"permission_timeout must be > 0, got {self.permission_timeout:g}s")
        if self.prompt_timeout > 0 and self.permission_timeout >= self.prompt_timeout:
            raise ValueError(
                f"permission_timeout ({self.permission_timeout:g}s) must be smaller than "
                f"prompt_timeout ({self.prompt_timeout:g}s): an unanswered approval must "
                "be denied before the turn's idle clock expires (T1142)"
            )
        self.abort_timeout = float(abort_timeout)
        self.default_model = default_model
        self.allow_fs = bool(allow_fs)
        # `opencode 不设限` (user decision 2026-12-09): answer every
        # `session/request_permission` with the agent's allow option instead of
        # forwarding a dialog. The agent's own tool permissions still apply on
        # its side; this only removes Nini's extra approval step.
        self.auto_approve = bool(auto_approve)
        # opencode live mirror (user decision 2026-12-09): subscribe to the
        # service's `/api/event` SSE so a turn driven by opencode's own TUI/CLI
        # still shows status, text and reasoning here. ACP remains authoritative
        # for turns this bridge drives (see `_live_event`).
        self.live = bool(live)
        self._live_parts: dict[tuple[str, str, str, int], Part] = {}
        #: Override for tests (the real DB path is discovered by `live.db_path()`).
        self.live_db: Path | None = None
        self.list_remote = bool(list_remote)
        self.session_db = SessionDB(session_db) if session_db else None
        """``--session-db``: an agent whose own index is a sqlite file **and**
        which does not answer ACP ``session/list`` (WorkBuddy)."""
        self.session_db_ok = bool(self.session_db is not None and self.session_db.ok)
        """Probed once at startup: the capability bit behind ``sessions.remote``."""
        # Deprecated ``--list-remote``: kept so an old command line still parses.
        # Agent history is now always part of ``sessions.list`` (the agent is the
        # source of truth), so the flag no longer changes behaviour.
        self.auth_method = (auth_method or "").strip() or None
        """``--acp-auth``: the ACP ``authMethods[].id`` to authenticate with (or None)."""
        self.auth_timeout = float(auth_timeout)
        self.auth_retry_wait = float(auth_retry_wait)
        self.session_new_auth_wait = float(session_new_auth_wait)
        """`session/new`'s bounded login wait; a turn keeps ``auth_retry_wait``."""
        self.auth_cooldown = max(0.0, float(auth_cooldown))
        """Seconds one ``--acp-auth`` method may be attempted only once (10 min).

        Recorded in ``<state-dir>/auth-attempt.json`` so the rule spans *processes*:
        a bridge restarted two minutes after a login attempt must not make the
        provider send the user another "本次登录请求来自 CodeBuddy CLI" mail.
        """
        self.state_dir = state
        self._auth_defer_logged: float | None = None
        """``epoch`` of the attempt whose "deferred (cooldown)" line was already logged."""
        self._auth_generation: int | None = None
        """``supervisor.generation`` of the agent process we authenticated against.

        ACP credentials are **per process** (no durable file): a restarted agent
        starts logged out. Comparing the spawn generation is therefore the signal
        that ``authenticate`` must run again — see :meth:`_ensure_agent`. Keeping
        a generation (not a bool) is what makes "authenticated" follow the process
        instead of the bridge instance.
        """
        self._auth_lock = asyncio.Lock()
        self._auth_start_lock = asyncio.Lock()
        self._auth_task: asyncio.Task[None] | None = None
        """The one background login for the current agent process (never awaited by
        ``initialize``; cancelled in :meth:`on_shutdown`)."""
        self._last_auth_error: str | None = None
        """Why the last background ``authenticate`` failed (``None`` while it ran)."""
        self._auth_failed_generation: int | None = None
        """The process generation whose login already failed (no blind retries)."""
        self._last_auth_url: str | None = None
        self._seen_notifications: set[str] = set()
        self._seen_requests: set[str] = set()

        self.store = TranscriptStore(capacity=SESSION_INDEX_CAPACITY)
        self.index = SessionIndex(state / "sessions.json", capacity=SESSION_INDEX_CAPACITY)
        for restored in self.index.sessions():
            # UI metadata only (pin / title override / model): the transcript is
            # rebuilt from the agent as turns stream in, or on the first read.
            self.store.put(SessionState(session=restored))
        # Process-local transcripts: nothing is written to disk. An old
        # `transcripts.db` in this directory is left as-is and never read.
        self.history = TranscriptCache()
        self._loading: dict[str, ReplayRecorder] = {}
        self._load_locks: dict[str, asyncio.Lock] = {}
        self._created: OrderedDict[str, None] = OrderedDict()
        """Sessions this process created: they have no cold ACP history to load."""
        self._acp_loaded: set[str] = set()
        """Ids the **live agent process** accepts a ``session/prompt`` for.

        ACP sessions are in-memory on the agent side, so this is per (bridge,
        agent) *process*, not per transcript: the transcript cache says "we have
        the messages" and this set says "the agent has the session". A restart
        clears it (a fresh set here, ``clear()`` in :meth:`_on_agent_exit`) and
        the next prompt re-loads the id — see :meth:`_ensure_acp_loaded`.
        """

        self.supervisor = AcpSupervisor(
            command,
            cwd=cwd,
            env=env,
            state_dir=state,
            http_url=http_url,
            http_connect=http_connect,
            http_headers=http_headers,
            request_timeout=request_timeout,
            prompt_idle_timeout=prompt_timeout,
            client_capabilities=self._client_capabilities(),
            max_restarts=max_restarts,
            restart_window=restart_window,
            backoff=backoff,
            transport_factory=transport_factory,
            on_notification=self._on_session_update,
            on_request=self._on_agent_request,
            on_exit=self._on_agent_exit,
        )

        self._turns: dict[str, _Turn] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._permissions: dict[str, _PendingPermission] = {}
        self._resolved: dict[str, dict[str, Any]] = {}
        self._prompt_keys: dict[tuple[str, str], str] = {}
        self._event_lock = asyncio.Lock()

        self.agent_info: dict[str, Any] = {}
        self.auth_methods: list[dict[str, Any]] = []
        self.acp_capabilities: dict[str, Any] = {}
        #: ``sessions.model`` (§35.5): decided once per process from what the
        #: agent itself advertises. ``None`` = not probed yet, ``True`` = the
        #: agent has a ``model`` config option, ``False`` = it does not.
        self._model_support: bool | None = None

    # ------------------------------------------------------------- handshake
    def _client_capabilities(self) -> dict[str, Any]:
        return {
            "fs": {"readTextFile": self.allow_fs, "writeTextFile": self.allow_fs},
            "terminal": False,
        }

    async def on_initialize(self, params: Mapping[str, Any]) -> Mapping[str, Any]:
        await self._ensure_agent()
        # `sessions.model` must be honest in the handshake: an agent that has no
        # model config option cannot switch a session's model, and advertising it
        # anyway would turn a click into a 501. `_ensure_agent` cannot know this
        # (ACP's initialize carries no model catalogue for opencode), so probe the
        # `session/set_config_option` method once before answering.
        await self._probe_model_support()
        return {
            # T1145: `capabilities_for_wire()`, not `dict(self.capabilities)`.
            # The base implementation derives bits from the hooks that implement
            # them — `prompt.author` from `prompt()`'s signature in particular —
            # and answering with the raw dict silently replaced that map, so the
            # daemon never learned the bridge could carry an identity and dropped
            # it (`did not declare 'prompt.author'`). Every other bit is already
            # stated explicitly in `_apply_capabilities`, which `setdefault`
            # lets win, so this only adds the derived ones.
            "capabilities": self.capabilities_for_wire(),
            "agent": self.agent_info,
            "auth_methods": self.auth_methods,
            "acp": {
                "protocolVersion": 1,
                "capabilities": self.acp_capabilities,
                "clientCapabilities": self._client_capabilities(),
            },
            "health": self.supervisor.health(),
        }

    async def _ensure_agent(self) -> None:
        try:
            await self.supervisor.ensure()
        except (AcpUnavailable, AcpTimeout, AcpProcessExited, AcpError) as exc:
            raise self._failure("initialize", exc) from None
        self._capture_identity()
        if not self.auth_method:
            return
        # A bad method id is a configuration error: fail here, loudly, forever.
        self._require_auth_method()
        # Deliberately **no** login here. `_ensure_agent` backs every RPC —
        # `initialize`, `sessions.list`, `sessions.get`, `sessions.remote`,
        # `snapshot`, `messages.list` — and none of them needs credentials: ACP
        # `session/list` / `session/load` answer while logged out (measured on
        # opencode and WorkBuddy). Starting `authenticate` from a passive call is
        # what made the provider mail the user "本次登录请求来自 CodeBuddy CLI"
        # every 2–4 minutes: a poll → a fresh bridge/agent process → a new login.
        # A login now starts only from a user action: `_prime_auth` (prompt) or
        # `_wait_for_auth` (the agent rejected that action as unauthenticated).

    # ------------------------------------------------------------------- auth
    def _require_auth_method(self) -> None:
        """Raise ``auth_required`` now when ``--acp-auth`` names an absent method."""
        method = self.auth_method
        assert method is not None
        available = self._auth_method_ids()
        if method in available:
            return
        # Never silently skip: an unsupported method would turn into a puzzling
        # "-32000 Authentication required" on the first prompt instead.
        raise AcpAuthRequired(
            f"ACP agent does not advertise auth method {method!r}; "
            f"available: {', '.join(available) if available else '(none)'}",
            method=method,
            available=available,
        )

    async def _prime_auth(self) -> AuthAttempt | None:
        """Start the login for this process from a **prompt** (returns the blocker).

        A prompt is the user asking for a turn, so answering "sign in" is right.
        ``None`` means "nothing to report" (already logged in, a login is already
        running, or one was just started). A returned :class:`AuthAttempt` means
        the cooldown forbids a second login and the caller must raise
        ``auth_required`` *before* sending anything to the agent.
        """
        if not self.auth_method:
            return None
        self._require_auth_method()
        if self.supervisor.generation == self._auth_generation:
            return None  # this agent process is already logged in
        task = self._auth_task
        if task is not None and not task.done():
            return None  # a login is already running; the turn will wait for it
        blocked = self._auth_cooldown_block()
        if blocked is not None:
            self._defer_auth(blocked)
            return blocked
        await self._start_auth_task()
        return None

    def _auth_cooldown_block(self) -> AuthAttempt | None:
        """The previous attempt for this method while its cooldown is still running."""
        if not self.auth_method or self.auth_cooldown <= 0:
            return None
        attempt = read_auth_attempt(self.state_dir)
        if attempt is None or attempt.method != self.auth_method:
            return None
        if cooldown_remaining(attempt, cooldown=self.auth_cooldown) <= 0:
            return None
        return attempt

    def _defer_auth(self, attempt: AuthAttempt) -> None:
        """One ``auth deferred`` line per cooldown window — not one per request."""
        if self._auth_defer_logged == attempt.epoch:
            return
        self._auth_defer_logged = attempt.epoch
        log.info(
            "auth deferred (cooldown): method=%s attempted %s (%ds ago, %ds left); "
            "not calling ACP authenticate again",
            attempt.method,
            attempt.at,
            int(attempt.age()),
            int(cooldown_remaining(attempt, cooldown=self.auth_cooldown)),
        )

    def _cooldown_auth_required(self, attempt: AuthAttempt) -> AcpAuthRequired:
        """``auth_required`` that explains the previous attempt instead of retrying."""
        remaining = cooldown_remaining(attempt, cooldown=self.auth_cooldown)
        where = f" at {attempt.url}" if attempt.url else ""
        failure = f"; that attempt failed: {self._last_auth_error}" if self._last_auth_error else ""
        return AcpAuthRequired(
            f"ACP login for {attempt.method!r} was already attempted at {attempt.at} "
            f"({int(attempt.age())}s ago); another login is deferred for {int(remaining)}s. "
            f"Finish that sign-in{where} (or sign in manually in the agent) — a new "
            f"login request would only mail the same prompt again{failure}.",
            method=attempt.method,
            available=self._auth_method_ids(),
            auth_url=attempt.url or self._last_auth_url,
            last_attempt=attempt.at,
            retry_after=remaining,
        )

    async def _start_auth_task(self, *, force: bool = False) -> asyncio.Task[None] | None:
        """Create (or keep) the background ``authenticate`` task for this process.

        Only two callers may start a login: :meth:`_prime_auth` (a prompt — the
        user asked for a turn, so a browser login is a fair answer) and
        :meth:`_wait_for_auth` (the agent itself rejected a user action —
        ``session/prompt`` or ``session/new`` — as unauthenticated). A passive
        RPC never gets here.

        ``force`` bypasses the per-process rules (an actual auth rejection is new
        information) but **never** the cross-process cooldown: the provider mails
        the user for every ``authenticate``, so a "retry" 30s after the last
        attempt is exactly the noise this is meant to stop.
        """
        if not self.auth_method:
            return None
        async with self._auth_start_lock:
            task = self._auth_task
            if task is not None and not task.done():
                return task  # one login at a time
            generation = self.supervisor.generation
            if not force:
                if generation == self._auth_generation:
                    return None  # this process is already authenticated
                if generation == self._auth_failed_generation:
                    return None  # this process already failed; wait for a turn
            blocked = self._auth_cooldown_block()
            if blocked is not None:
                self._defer_auth(blocked)
                return None
            self._last_auth_error = None
            self._auth_failed_generation = None
            record_auth_attempt(self.state_dir, self.auth_method, url=self._last_auth_url)
            task = asyncio.create_task(
                self._authenticate_guarded(force=force), name="acp-authenticate"
            )
            self._auth_task = task
            # One scheduling tick: the request reaches the wire before the caller
            # sends its own first request, so `initialize → authenticate →
            # session/new` keeps its order without await-ing the response.
            await asyncio.sleep(0)
            return task

    async def _authenticate_guarded(self, *, force: bool = False) -> None:
        """Background body: never let a failed login take the bridge down."""
        try:
            await self._authenticate(force=force)
        except asyncio.CancelledError:
            raise
        except AcpAuthRequired as exc:
            self._last_auth_error = str(exc)
            self._auth_failed_generation = self.supervisor.generation
            log.warning(
                "ACP authenticate for %r failed; turns will report auth_required: %s",
                self.auth_method,
                exc,
            )
        except Exception as exc:  # noqa: BLE001 - a login bug must not kill the bridge
            self._last_auth_error = f"{type(exc).__name__}: {exc}"
            self._auth_failed_generation = self.supervisor.generation
            log.exception("ACP authenticate for %r crashed", self.auth_method)

    async def _authenticate(self, *, force: bool = False) -> None:
        """Run ACP ``authenticate`` for ``--acp-auth`` (once per agent process).

        WorkBuddy / CodeBuddy Code answer ``session/prompt`` with ``-32000
        Authentication required`` until ``authenticate`` succeeds, and its two
        outcomes are both normal: an immediate ``result`` (the machine already has
        a session) or an ``authUrl`` notification followed by a long block while
        the user finishes the browser login. So the budget is
        :data:`DEFAULT_AUTH_TIMEOUT` (30 min), not ``request_timeout``.

        Only ever awaited by :meth:`_authenticate_guarded` (the background task)
        and by :meth:`_wait_for_auth` (bounded): nothing waits on a browser login
        with the host's handshake or turn clock.
        """
        method = self.auth_method
        assert method is not None
        self._require_auth_method()
        available = self._auth_method_ids()
        async with self._auth_lock:
            if not force and self.supervisor.generation == self._auth_generation:
                return  # already authenticated against this very agent process
            log.info("ACP authenticate (methodId=%s)", method)
            try:
                result = await self.supervisor.call(
                    "authenticate", {"methodId": method}, timeout=self.auth_timeout
                )
            except AcpError as exc:
                raise AcpAuthRequired(
                    f"ACP authenticate {method!r} failed: {exc.code}: {exc.message}",
                    method=method,
                    available=available,
                    auth_url=self._last_auth_url,
                    acp_code=exc.code,
                    acp_message=exc.message,
                ) from None
            except (AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
                raise AcpAuthRequired(
                    f"ACP authenticate {method!r} did not complete: {type(exc).__name__}: {exc}",
                    method=method,
                    available=available,
                    auth_url=self._last_auth_url,
                ) from None
            self._auth_generation = self.supervisor.generation
            # A finished login ends the cooldown: a later turn must be able to log
            # in again if this credential expires.
            clear_auth_attempt(self.state_dir, method=method)
            user = _authenticated_user(result)
            if user:
                log.info("ACP authenticated as %s", user)
            # Tell the host the login it may have been showing is done. Without
            # this event the host only learns "still required" from the next
            # rejection and a stale login badge would outlive a successful login.
            await self._event(
                "adapter.auth_ok",
                None,
                {"method": method, **({"user": user} if user else {})},
            )

    def _auth_method_ids(self) -> list[str]:
        ids: list[str] = []
        for item in self.auth_methods:
            value = item.get("id")
            if isinstance(value, str) and value.strip():
                ids.append(value)
        return ids

    async def _wait_for_auth(self, *, limit: float | None = None) -> None:
        """Give the in-flight login a bounded chance, or raise ``auth_required``.

        Called after the agent rejected a request as unauthenticated. The login may
        legitimately be waiting for a human (``authUrl`` + browser), so this waits
        at most ``limit`` (``auth_retry_wait`` when omitted) and then reports the
        URL — **the background task keeps running**, so finishing the login in the
        browser is enough for the next turn; nothing is cancelled and nothing is
        lost. ``session/new`` passes a much shorter ``limit`` (see
        :data:`DEFAULT_SESSION_NEW_AUTH_WAIT`): it is the call made right after
        "new session", where the UI would otherwise spin for two minutes.
        """
        method = self.auth_method
        assert method is not None
        available = self._auth_method_ids()
        budget = self.auth_retry_wait if limit is None else max(float(limit), 0.0)
        task = await self._start_auth_task(force=True)
        if task is None:
            if self.supervisor.generation == self._auth_generation:
                return
            blocked = self._auth_cooldown_block()
            if blocked is not None:
                raise self._cooldown_auth_required(blocked)
            raise AcpAuthRequired(
                f"ACP authenticate {method!r} did not start: "
                f"{self._last_auth_error or 'a previous attempt is still pending'}",
                method=method,
                available=available,
                auth_url=self._last_auth_url,
            )
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=budget)
        except TimeoutError:
            raise AcpAuthRequired(
                f"ACP is still waiting for the {method!r} login after "
                f"{budget:g}s"
                + (f"; finish it at {self._last_auth_url}" if self._last_auth_url else ""),
                method=method,
                available=available,
                auth_url=self._last_auth_url,
            ) from None
        if self._last_auth_error:
            raise AcpAuthRequired(
                f"ACP authenticate {method!r} failed: {self._last_auth_error}",
                method=method,
                available=available,
                auth_url=self._last_auth_url,
            )

    async def _call(
        self,
        method: str,
        params: Mapping[str, Any] | None = None,
        *,
        timeout: float | None = None,
        idle_timeout: float | None = None,
        auth_wait: float | None = None,
        allow_auth: bool = False,
    ) -> Any:
        """``supervisor.call`` + at most one bounded login retry on an auth rejection.

        ``allow_auth`` is the only way a *reactive* login can start, and only a
        user action passes it (``session/prompt``, ``session/new``). Everything
        else — the passive reads that back the UI — gets an ``auth_required`` that
        says "send a message to sign in" instead of a login request nobody asked
        for.

        ``idle_timeout`` is the turn budget: only ``session/prompt`` passes it, so
        a turn is bounded by *silence* while every other method keeps the flat
        ``request_timeout``.
        """
        try:
            return await self.supervisor.call(
                method, params, timeout=timeout, idle_timeout=idle_timeout
            )
        except (AcpError, AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
            if not self.auth_method or not _is_auth_error(exc):
                raise
            if not allow_auth:
                raise AcpAuthRequired(
                    f"ACP {method} requires authentication; the bridge only starts a "
                    "login on a prompt — send a message once to sign in",
                    method=self.auth_method,
                    available=self._auth_method_ids(),
                    auth_url=self._last_auth_url,
                    acp_code=getattr(exc, "code", None),
                    acp_message=getattr(exc, "message", None),
                ) from None
            log.info(
                "ACP %s was rejected as unauthenticated; authenticating and retrying once",
                method,
            )
            await self._wait_for_auth(limit=auth_wait)
            try:
                return await self.supervisor.call(
                    method, params, timeout=timeout, idle_timeout=idle_timeout
                )
            except (AcpError, AcpTimeout, AcpProcessExited, AcpUnavailable) as retry_exc:
                if not _is_auth_error(retry_exc):
                    raise
                # Authenticated and still refused: report it once, with the URL,
                # and stop — a loop here would hang the turn forever.
                raise AcpAuthRequired(
                    f"ACP {method} still requires authentication after re-authenticating",
                    method=self.auth_method,
                    available=self._auth_method_ids(),
                    auth_url=self._last_auth_url,
                    acp_code=getattr(retry_exc, "code", None),
                    acp_message=getattr(retry_exc, "message", None),
                ) from None

    def _capture_identity(self) -> None:
        result = self.supervisor.init_result or {}
        info = result.get("agentInfo")
        if isinstance(info, Mapping):
            self.agent_info = dict(info)
        methods = result.get("authMethods")
        if isinstance(methods, Sequence) and not isinstance(methods, (str, bytes)):
            self.auth_methods = [dict(item) for item in methods if isinstance(item, Mapping)]
        caps = result.get("agentCapabilities")
        if isinstance(caps, Mapping):
            self.acp_capabilities = dict(caps)
        self.capabilities = {
            "tools": True,
            "pty": False,
            # ACP `loadSession`/`resume` only exist when the agent advertises them.
            "resume": bool(self.acp_capabilities.get("loadSession", True)),
            # §29: the bridge emits `turn.started` / `turn.finished` itself (see
            # `_finish_turn`), so the bit is ours to declare regardless of agent.
            "turn.events": True,
            # §35 / §32: ACP has no rename or pin. Both are **bridge-local
            # metadata** in `sessions.json`; the agent is never told, and a turn
            # does not carry them. They are therefore always available.
            "sessions.rename": True,
            "sessions.pin": True,
            # §35.5: only when the agent really offers a `model` config option —
            # never optimistically (see `_probe_model_support` / `_set_model`).
            "sessions.model": self._model_supported(),
            # Agent history (§25 extension): browsing needs `session/list` and
            # importing needs `loadSession` for the transcript, so both bits
            # require both ACP capabilities. False keeps `capabilities_for_wire`
            # from adding them just because this class overrides the hooks.
            "sessions.remote": self._remote_supported(),
            "sessions.adopt": self._remote_supported(),
            # T1061: see the class comment — ACP's created_at is derived when
            # the agent sends no createdAt.
            "sessions.birth_time": False,
        }

    # ------------------------------------------------------ §35.5 model config
    def _model_supported(self) -> bool:
        """True when the agent offers a `model` config option (§35.5).

        Decided from evidence only: the probe in :meth:`_probe_model_support`, a
        config option ACP already returned, or an initialize result that lists
        models. An agent that never said any of that gets ``False`` — the bit is
        not set optimistically, so a client never sees a switch that would 501.
        """
        if self._model_support is not None:
            return self._model_support
        return _advertises_model(self.supervisor.init_result)

    def _note_model_options(self, options: Any) -> None:
        """Remember that this agent really has a `model` config option."""
        if mapping.current_model(options) is not None or _has_model_option(options):
            self._model_support = True
            if "sessions.model" in self.capabilities:
                self.capabilities["sessions.model"] = True

    async def _probe_model_support(self) -> None:
        """One-shot probe for "does this agent implement `set_config_option`?".

        ACP has no model-catalogue call: opencode's ``initialize`` says nothing
        about models and only ``session/set_config_option`` reveals them. When
        initialize advertises no model, ask that method with a sentinel (never
        created) session id: ``-32601`` is "method not implemented" → no model
        switch; any other answer means the method exists (opencode answers
        ``-32602 session not found``) → switching is possible per session.
        Timeouts/transport failures mean "unknown" and are answered with ``False``
        so the handshake never claims more than it can serve.
        """
        if self._model_support is not None:
            return
        if _advertises_model(self.supervisor.init_result):
            self._model_support = True
            return
        try:
            await self.supervisor.call(
                "session/set_config_option",
                {"sessionId": MODEL_PROBE_SESSION, "configId": "model", "value": ""},
            )
        except AcpError as exc:
            # -32601 = the agent does not implement the method at all.
            self._model_support = exc.code != -32601
        except (AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
            log.debug("model capability probe failed: %s", exc)
            self._model_support = False
        else:
            self._model_support = True
        if self._model_support:
            self.capabilities["sessions.model"] = True

    # ------------------------------------------------------------------ events
    async def _event(
        self, type_: str, session: str | None = None, data: Mapping[str, Any] | None = None
    ) -> int:
        """Serialize bridge events so a turn's frames keep their causal order."""
        async with self._event_lock:
            return await self.emit(type_, session, data)

    # ----------------------------------------------------- opencode live mirror
    async def run_live(self) -> None:
        """Mirror opencode's own `/api/event` SSE until cancelled (option 3).

        ACP only streams a turn to the client that called `session/prompt`; this
        fills in turns driven by opencode's TUI/CLI. It never replaces ACP: a
        session already in `_turns` is skipped, so a Nini-driven turn cannot be
        emitted twice.
        """
        if not self.live:
            return
        from .live import EventStream, discover

        service = discover()
        if service is None:
            log.info("opencode live: no service registration; mirror off")
            return
        log.info("opencode live: mirroring %s (pid %s)", service.url, service.pid or "?")
        async for event in EventStream(service).events():
            try:
                await self._live_event(event)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - one bad frame never kills the mirror
                log.debug("opencode live event failed", exc_info=True)

    async def _live_event(self, event: Mapping[str, Any]) -> None:
        kind = event.get("type")
        if not isinstance(kind, str):
            return
        data = event.get("data")
        if not isinstance(data, Mapping):
            data = {}
        session_id = _live_session_id(data)
        if not session_id:
            return
        # ACP owns turns this bridge drives; the mirror only fills in the rest.
        if session_id in self._turns:
            return
        state = self.store.peek(session_id)
        if state is None:
            return
        if kind == "session.text.delta":
            await self._live_delta(state, data, "text")
        elif kind == "session.reasoning.delta":
            await self._live_delta(state, data, "reasoning")
        elif kind in ("session.execution.started", "session.status"):
            await self._live_status(state, running=True)
        elif kind in (
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.idle",
        ):
            await self._live_status(state, running=False)

    async def _live_delta(
        self, state: SessionState, data: Mapping[str, Any], part_type: str
    ) -> None:
        text = data.get("delta")
        if not isinstance(text, str) or not text:
            return
        raw_id = data.get("assistantMessageID") or data.get("assistant_message_id")
        message_id = mapping.normalize_message_id(raw_id) or self.new_id("msg")
        ordinal = data.get("ordinal")
        ordinal = int(ordinal) if isinstance(ordinal, (int, float)) else 0
        message = next((item for item in state.messages if item.id == message_id), None)
        if message is None:
            message = Message(id=message_id, session=state.session.id, role="assistant", parts=[])
            state.add_message(message)
            self.history.insert_message(message)
            await self._event(
                "message.created",
                message.session,
                {"message": message.model_dump(mode="json", exclude={"parts"})},
            )
        key = (state.session.id, message.id, part_type, ordinal)
        part = self._live_parts.get(key)
        if part is None:
            part = Part(id=self.new_id("prt"), message_id=message.id, type=part_type, text="")
            self._live_parts[key] = part
            state.append_part(message, part)
            self.history.upsert_part(part)
            await self._event(
                "part.updated",
                message.session,
                {"message_id": message.id, "part": _dump(part)},
            )
        part.text = (part.text or "") + text
        self.history.upsert_part(part)
        await self._event(
            "part.delta",
            message.session,
            {"message_id": message.id, "part_id": part.id, "delta": text},
        )

    async def _live_status(self, state: SessionState, *, running: bool) -> None:
        status = SessionStatus.RUNNING if running else SessionStatus.IDLE
        if running:
            await self._live_user_message(state)
        if state.session.status == status:
            return
        state.set_status(status)
        await self._event(
            "session.updated", state.session.id, {"session": session_to_wire(state.session)}
        )
        if running:
            await self._event("turn.started", state.session.id, {"message_id": None})
        else:
            await self._event("turn.finished", state.session.id, {"reason": "completed"})

    async def _live_user_message(self, state: SessionState) -> None:
        """Add the user's prompt the SSE never carries (opencode stores it in sqlite).

        Runs once per turn start (`session.execution.started` / status busy). A
        message already in the transcript (a `session/load` replay or an earlier
        tick) is left alone, so the same prompt is never inserted twice.
        """
        from .live import latest_user_message

        found = latest_user_message(state.session.id, path=self.live_db)
        if found is None:
            return
        message_id, text = found
        if any(item.id == message_id for item in state.messages):
            return
        message = Message(id=message_id, session=state.session.id, role="user", parts=[])
        part = Part(id=self.new_id("prt"), message_id=message_id, type="text", text=text)
        message.parts = [part]
        state.add_message(message)
        self.history.insert_message(message)
        self.history.upsert_part(part)
        await self._event(
            "message.created",
            message.session,
            {"message": message.model_dump(mode="json", exclude={"parts"})},
        )
        await self._event(
            "part.updated", message.session, {"message_id": message.id, "part": _dump(part)}
        )

    # ---------------------------------------------------------------- sessions
    async def create_session(
        self,
        *,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
    ) -> Session:
        await self._ensure_agent()
        target = cwd or self.workspace or os.getcwd()
        try:
            result = await self._call(
                "session/new",
                {"cwd": target, "mcpServers": []},
                # `session/new` is **not** passive: WorkBuddy answers it with
                # `-32000 Authentication required` while logged out (measured, see
                # `test_auth_quiet.py`), so "create" may *react* to that rejection
                # with a login — otherwise "new chat" would deadlock (no login
                # without a prompt, no prompt without a session). It never starts
                # one proactively: a passive RPC must not mail the user a login.
                auth_wait=self.session_new_auth_wait,
                allow_auth=True,
            )
        except (AcpError, AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
            raise self._failure("session/new", exc) from None
        session_id = mapping.session_id_of(result)
        if not session_id:
            raise AdapterError(
                "ACP session/new returned no sessionId",
                code=ADAPTER_FAILED,
                data={"acp_method": "session/new"},
            )
        options = _list_of_mappings(
            result.get("configOptions") if isinstance(result, Mapping) else None
        )
        self._note_model_options(options)
        selected = model or self.default_model
        if selected:
            options = await self._set_model(session_id, selected)
        chosen = mapping.current_model(options) or selected
        session = Session(
            id=session_id,
            title=mapping.trim_title(title, target),
            cwd=target,
            model=chosen,
            created_at=utcnow(),
            updated_at=utcnow(),
        )
        self.store.put(SessionState(session=session))
        # A title given by the caller is a *user* title: keep it in the index as an
        # override, because the agent may report a different (or no) title.
        self.index.upsert(session, title_override=bool((title or "").strip()))
        self.history.upsert_session(session)
        self._created[session.id] = None
        self._created.move_to_end(session.id)
        while len(self._created) > SESSION_INDEX_CAPACITY:
            self._created.popitem(last=False)
        # `session/new` just put this id in the agent's memory: a prompt may use
        # it without a re-load (and must not, `session/load` would replay a
        # transcript the agent does not have yet).
        self._acp_loaded.add(session.id)
        await self._event("session.created", session_id, {"session": session_to_wire(session)})
        return session

    async def _set_model(self, session_id: str, model: str) -> list[dict[str, Any]]:
        try:
            result = await self._call(
                "session/set_config_option",
                {"sessionId": session_id, "configId": "model", "value": model},
            )
        except (AcpError, AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
            raise self._failure("session/set_config_option", exc) from None
        options = result.get("configOptions") if isinstance(result, Mapping) else None
        options = _list_of_mappings(options)
        self._note_model_options(options)
        return options

    async def list_sessions(
        self,
        limit: int = 50,
        *,
        before: str | None = None,
        include_all: bool = False,
        parent_id: str | None = None,
    ) -> Sequence[Session]:
        # ACP has no subagents here; §33 scoping does not apply.
        page, _has_more, _next_before = await self._page_sessions(limit, before=before)
        return page

    async def _page_sessions(
        self, limit: int, *, before: str | None = None
    ) -> tuple[list[Session], bool, str | None]:
        """One keyset page of sessions (``updated_at DESC, id DESC``).

        The rows are what the *agent* reports (``session/list``) plus whatever
        this process created, overlaid with the bridge-local UI metadata in
        ``sessions.json`` — see :meth:`_merged_rows`.
        """
        rows = await self._merged_rows()
        # Contract §32: the pinned block is *not* part of `items` (only the first
        # 50 pins are lifted out, exactly like core's `PINNED_LIMIT` window), so
        # a row never shows up twice in a client that renders both.
        for pinned_session in self._pinned_rows(rows):
            rows.pop(pinned_session.id, None)
        ordered = sorted(
            rows.values(),
            key=lambda session: paging.sort_key(session.updated_at, session.id),
            reverse=True,
        )
        cursor = (before or "").strip() or None
        if cursor:
            boundary = self._session_cursor(cursor, ordered)
            if boundary is not None:
                ordered = [
                    session
                    for session in ordered
                    if paging.sort_key(session.updated_at, session.id) < boundary
                ]
            else:
                log.warning("sessions.list: ignoring unknown cursor %r", cursor)
        size = max(1, min(int(limit), MAX_SESSION_PAGE))
        page = ordered[:size]
        has_more = len(ordered) > size
        next_before = (
            paging.encode_cursor(page[-1].updated_at, page[-1].id) if has_more and page else None
        )
        return page, has_more, next_before

    async def _merged_rows(self) -> dict[str, Session]:
        """Every session that currently exists, in one dict (id → row).

        Sources, in the order they are applied:

        1. ACP ``session/list`` — the agent's own history, the authority for
           *existence*, ``title``, ``cwd`` and ``updated_at``;
        2. this process's own ``sessions.create`` results — the agent may not list
           a brand-new session yet, and a local row is fresher for one we made;
        3. ``sessions.json`` — **only** the pin, a user title override and the last
           known model. ``cwd`` / ``status`` / ``updated_at`` there are not
           authoritative and are ignored.

        A local row the agent does not report and this process did not create is
        dropped: the agent is the source of truth, so a session it forgot no
        longer exists. A row deleted in Nini (local tombstone) stays hidden even
        though the agent still has it.
        """
        await self._ensure_agent()
        rows: dict[str, Session] = {}
        for session in await self._acp_list_sessions():
            if session.id:
                rows[session.id] = session
        for session_id in self._created:
            state = self.store.peek(session_id)
            if state is not None:
                # Created here: local metadata wins, including a title the caller
                # passed and the turn timestamps this process just wrote.
                rows[session_id] = state.session
        hidden = self.index.hidden_ids()
        for session_id in list(rows):
            if session_id in hidden:
                rows.pop(session_id, None)
                continue
            row = rows[session_id]
            local = self.index.get(session_id)
            if local is not None:
                row.pinned_at = local.pinned_at
                if local.title and self.index.has_title_override(session_id):
                    row.title = local.title
                row.model = local.model or row.model
            if session_id in self._created:
                continue
            state = self.store.peek(session_id)
            if state is not None:
                row.model = row.model or state.session.model
        return rows

    def _session_cursor(self, token: str, ordered: Sequence[Session]) -> tuple[str, str] | None:
        """Resolve ``before``: opaque cursor, bare session id, or legacy timestamp."""
        decoded = paging.decode_cursor(token)
        if decoded is not None:
            return decoded
        for session in ordered:
            if session.id == token:
                return paging.sort_key(session.updated_at, session.id)
        stamp = paging.decode_timestamp(token)
        if stamp is not None:
            # Legacy `?before=<updated_at>`: an exclusive instant (no id to break
            # same-millisecond ties, so those rows are skipped rather than repeated).
            return stamp, ""
        return None

    async def _rpc_sessions_list(self, params: dict[str, Any]) -> dict[str, Any]:
        """``sessions.list`` with the §27 page envelope (``has_more``/``next_before``)."""
        limit = optional_int(params, "limit", DEFAULT_SESSION_PAGE) or DEFAULT_SESSION_PAGE
        include_all, parent_id = _session_scope(params)
        before = params.get("before")
        if before is not None and not isinstance(before, (str, int)):
            raise AdapterError("before must be a string cursor", code=INVALID_PARAMS)
        page, has_more, next_before = await self._page_sessions(
            limit, before=str(before) if before is not None else None
        )
        items = _scope_items(
            [session_to_wire(item) for item in page],
            include_all=include_all,
            parent_id=parent_id,
        )
        await self._attach_summaries(items)
        return {
            "items": items,
            "pinned": await self._pinned_payload(),
            "has_more": has_more,
            "next_before": next_before,
        }

    async def _acp_session_rows(self) -> list[Mapping[str, Any]]:
        """``session/list`` rows **unioned** with the ``--session-db`` index.

        Both doors lead to the same shape, so every consumer (``sessions.remote``
        paging/filtering, ``sessions.adopt`` id validation, ``_acp_list_sessions``)
        works unchanged. Empty when the agent can neither list nor has a usable
        index — never raises.
        """
        return _merge_session_rows(await self._raw_acp_rows(), self._session_db_rows())

    async def _raw_acp_rows(self) -> list[Mapping[str, Any]]:
        """Raw ``session/list`` rows; empty when the agent cannot list (never raises)."""
        # A ``--session-db`` agent answers ``-32601`` here: skip the round trip.
        if not self._acp_list_capability():
            return []
        try:
            result = await self.supervisor.call("session/list", {})
        except AcpError as exc:
            if exc.code == -32601:
                return []
            log.warning("ACP session/list failed: %s", exc)
            return []
        except (AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
            log.warning("ACP session/list unavailable: %s", exc)
            return []
        raw = result.get("sessions") if isinstance(result, Mapping) else result
        if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes)):
            return []
        return [item for item in raw if isinstance(item, Mapping)]

    def _session_db_rows(self) -> list[Mapping[str, Any]]:
        """The ``--session-db`` rows, re-spelled as ACP ``session/list`` rows.

        Keeping the sqlite rows in the *ACP* shape (rather than a parallel Nini
        model) means the merge, the cwd/workspace filter, the subagent filter,
        the ordering and the cursor are all the existing code paths — there is
        one list implementation, not two.

        ``cwd`` is the one field sqlite often leaves empty (WorkBuddy writes
        ``''``): the bridge's workspace is the honest fallback there, otherwise
        the row could never match the default ``scope=workspace`` filter.
        """
        if not self.session_db_ok or self.session_db is None:
            return []
        rows: list[Mapping[str, Any]] = []
        for row in self.session_db.rows():
            session_id = _string(row.get("id"))
            if not session_id:
                continue
            rows.append(
                {
                    "sessionId": session_id,
                    "title": _string(row.get("title")) or "",
                    "cwd": _string(row.get("cwd")) or self.workspace or os.getcwd(),
                    # ACP session/list has no status field; a sqlite agent's words
                    # ("completed", "archived", …) must never reach the wire, so
                    # only a real failure survives the translation.
                    "status": _session_status(row.get("status")),
                    "createdAt": row.get("created_at"),
                    "updatedAt": row.get("updated_at"),
                }
            )
        return rows

    async def _acp_list_sessions(self) -> list[Session]:
        """ACP ``session/list`` + ``--session-db`` rows as Nini ``Session`` objects."""
        sessions: list[Session] = []
        for item in await self._acp_session_rows():
            session = mapping.session_from_acp(item, cwd=self.workspace)
            if not session.id:
                continue
            known = self.store.peek(session.id)
            if known is not None:
                session.model = session.model or known.session.model
            sessions.append(session)
        return sessions

    async def get_session(self, session_id: str) -> Session:
        session = (await self._merged_rows()).get(session_id)
        if session is None:
            raise self.not_found(session_id)
        return session

    async def delete_session(self, session_id: str) -> None:
        """Hide a session in Nini — the agent's own history is untouched.

        The agent is the source of truth for *its* sessions, so Nini cannot make
        one disappear from ``session/list``. It records a local **tombstone**
        (``sessions.json``) instead: ``sessions.list`` / ``sessions.get`` skip the
        id while the agent still has it, and ``sessions.remote`` can import it
        again later. ACP ``session/delete`` is never called (ADR-0005): the user's
        conversation in the agent must survive a Nini-side delete.
        """
        task = self._tasks.pop(session_id, None)
        if task is not None:
            task.cancel()
        self._turns.pop(session_id, None)
        self._acp_loaded.discard(session_id)
        self.store.pop(session_id)
        self._created.pop(session_id, None)
        self.index.hide(session_id)
        self.history.delete_session(session_id)
        await self._event("session.deleted", session_id, {"session_id": session_id})

    # ------------------------------------- §35 rename / §35.5 model (local meta)
    async def _owned(self, session_id: str) -> Session:
        """The current row for *session_id*, or ``-32010``.

        Rename / pin / model are edits to *bridge-local metadata* over a session
        that the agent reports (or that this process just created). Any session in
        ``sessions.list`` qualifies — there is no durable Nini row to require.
        """
        session = (await self._merged_rows()).get(session_id)
        if session is None:
            raise self.not_found(session_id)
        return session

    def _sync_session(self, session: Session, *, title_override: bool | None = None) -> None:
        """Write edited UI metadata to the store, ``sessions.json`` and the cache.

        ``title_override=None`` keeps the flag as it is: a pin or a model switch
        must not turn the last *agent* title into a user override. A rename says
        ``title_override=True`` because that is exactly what it created.
        """
        state = self.store.peek(session.id)
        if state is not None and state.session is not session:
            state.session = session
        self.index.upsert(
            session,
            adopted=self.index.is_adopted(session.id),
            title_override=title_override,
        )
        self.history.upsert_session(session)

    async def rename_session(self, session_id: str, title: str) -> Session:
        """Rename a session (contract §35). **ACP has no title**, so this is local.

        The new title lives in ``sessions.json`` as a **title override**; the
        agent is never told, and its own ``session/list`` title stays as it was.
        Only ``title`` changes: ``updated_at`` / ``pinned_at`` / ``status``
        are left byte-identical so a rename never reorders the list, moves a pin
        or invalidates a paging cursor. One ``session.updated`` is emitted when
        the title actually changed.
        """
        session = await self._owned(session_id)
        clean = (title or "").strip()
        if not 1 <= len(clean) <= SESSION_TITLE_MAX:
            raise AdapterError(
                f"title must be 1..{SESSION_TITLE_MAX} characters after trimming",
                code=INVALID_PARAMS,
            )
        changed = session.title != clean
        if changed:
            session.title = clean
            self._sync_session(session, title_override=True)
            await self._event("session.updated", session_id, {"session": session_to_wire(session)})
        return session

    async def set_session_model(self, session_id: str, ref: str) -> Session:
        """Point this session's future turns at ``ref`` (contract §35.5).

        Delegates to ACP ``session/set_config_option {configId:"model"}`` and
        records the **effective** model the agent reports back
        (``configOptions[*].currentValue``) on the local row — never the ref we
        asked for, and never a fabricated success: an agent without a model
        config option is refused with ``-32601`` (and the handshake does not
        advertise ``sessions.model``). Only ``model`` changes; timestamps, pin and
        status stay as they were.
        """
        session = await self._owned(session_id)
        clean = (ref or "").strip()
        if not clean:
            raise AdapterError("model must be a non-empty provider/model", code=INVALID_PARAMS)
        if not self._model_supported():
            raise AdapterError(
                "this agent offers no model config option (no `sessions.model`)",
                code=METHOD_NOT_FOUND,
            )
        options = await self._set_model(session_id, clean)
        chosen = mapping.current_model(options) or clean
        changed = session.model != chosen
        if changed:
            session.model = chosen
            self._sync_session(session)
            await self._event("session.updated", session_id, {"session": session_to_wire(session)})
        return session

    # ----------------------------------------------------- §32 pinning (local)
    def _pinned_rows(self, rows: Mapping[str, Session], limit: int = PINNED_LIMIT) -> list[Session]:
        """The pinned subset of *rows* (the merged list), newest pin first."""
        pinned = [session for session in rows.values() if session.pinned_at is not None]
        pinned.sort(
            key=lambda session: (session.pinned_at, session.updated_at, session.id),
            reverse=True,
        )
        return pinned[: max(1, int(limit))]

    async def list_pinned_sessions(self, limit: int = PINNED_LIMIT) -> Sequence[Session]:
        """The `pinned` block (contract §32): newest pin first, at most 50.

        Pins are **bridge-local metadata in ``sessions.json``**; ACP has no pin
        concept, so the agent neither knows nor is told. A pin on a session the
        agent no longer reports disappears with it (the agent is the source of
        truth for existence). Order is ``pinned_at DESC, updated_at DESC, id DESC``
        (same as core).
        """
        return self._pinned_rows(await self._merged_rows(), limit)

    async def set_pin(self, session_id: str, *, pinned: bool = True) -> Session:
        """Pin/unpin one session (contract §32), idempotently.

        The first pin wins (re-pinning keeps its instant), and unpinning clears
        it; the change is persisted to ``sessions.json`` and broadcast as one
        ``session.updated`` **only when the stored state actually changed**.
        ``updated_at`` is deliberately untouched, so pinning never reorders the
        list. Deleting the session leaves a tombstone without a pin.
        """
        session = await self._owned(session_id)
        was_pinned = session.pinned_at is not None
        changed = was_pinned != bool(pinned)
        if changed:
            session.pinned_at = utcnow() if pinned else None
            self._sync_session(session)
            await self._event("session.updated", session_id, {"session": session_to_wire(session)})
        return session

    # -------------------------------------------------- the agent's own history
    async def remote_sessions(
        self,
        limit: int = DEFAULT_SESSION_PAGE,
        *,
        before: str | None = None,
        cwd: str | None = None,
        scope: str = "workspace",
        include_subagents: bool = False,
    ) -> Mapping[str, Any]:
        """``sessions.remote``: the agent's own sessions, minus the ones Nini owns.

        ``scope`` decides whether the cwd filter runs at all:

        * ``"workspace"`` (default) — keep only sessions whose **own** working
          directory is ``cwd`` (or, when ``cwd`` is omitted, this bridge's
          workspace) or below it. ``realpath`` prefix, so ``/tmp`` vs
          ``/private/tmp`` does not split a workspace. The host passes its daemon
          workspace by default: an agent's history is machine-wide (every
          ``opencode`` session), and browsing someone's unrelated project by
          accident is a privacy bug.
        * ``"all"`` — **no** cwd filtering: the whole machine-wide history, the
          explicit opt-in behind ``?scope=all``. ``cwd`` is ignored, because a
          caller that asked for "all" did not ask for a directory.

        ``cwd=None`` alone never means "everything": an omitted argument is not
        an opt-out, and guessing a row's cwd from ``self.workspace`` would let
        someone else's session slip through. A row without a ``cwd`` never
        matches a workspace scope (it does show up under ``scope="all"``).

        ``include_subagents`` (default **False**) hides the agent's delegated
        child sessions, which opencode returns in the same global ``session/list``
        as the user's own chats (84 of 100 rows on a working machine are
        subagents). Only this list is filtered — ``sessions.list`` (Nini's own)
        and ``sessions.adopt`` (one explicit id) are untouched, so a child id a
        caller already knows can still be adopted and read.
        """
        await self._ensure_agent()
        if not self.capabilities.get("sessions.remote"):
            raise AdapterError(
                "this agent cannot list its own sessions (needs ACP session/list + loadSession)",
                code=METHOD_NOT_FOUND,
            )
        # An empty/omitted value is the default, not an error (the host does the
        # same); only a *word* that means neither mode is a parameter error.
        mode = (scope or "").strip().lower() or "workspace"
        if mode not in ("workspace", "all"):
            raise AdapterError("scope must be 'workspace' or 'all'", code=INVALID_PARAMS)
        # "no cwd given" and "no cwd filter" are different facts; `scope` is the
        # one that can say the second, so `None` here is only ever "not given".
        scope_root = None if mode == "all" else (cwd or self.workspace)
        # `sessions.json` is the only rule for "Nini already has this": created
        # rows and adopted rows are both owned, and an owned row must never come
        # back through the remote list (it would show up twice).
        owned = {session.id for session in self.index.sessions()}
        owned.update(self._created)
        rows: list[tuple[Session, Mapping[str, Any]]] = []
        hidden = 0
        for raw in await self._acp_session_rows():
            if scope_root is not None and not _under(_row_cwd(raw), scope_root):
                continue
            if not include_subagents and _is_subagent_row(raw):
                # The user's "agent history" means their own chats; opencode
                # also lists every delegated child session here. Counting them
                # keeps one debug line, so "why is my count lower" is answerable.
                hidden += 1
                continue
            session = mapping.session_from_acp(raw, cwd=self.workspace)
            if not session.id or session.id in owned:
                continue
            known = self.store.peek(session.id)
            if known is not None:
                session.model = session.model or known.session.model
            rows.append((session, raw))
        if hidden:
            log.debug(
                "sessions.remote: hid %d subagent session(s) (include_subagents=false)", hidden
            )
        rows.sort(
            key=lambda row: paging.sort_key(row[0].updated_at, row[0].id),
            reverse=True,
        )
        cursor = (before or "").strip() or None
        if cursor:
            boundary = self._session_cursor(cursor, [session for session, _raw in rows])
            if boundary is not None:
                rows = [
                    row for row in rows if paging.sort_key(row[0].updated_at, row[0].id) < boundary
                ]
            else:
                log.warning("sessions.remote: ignoring unknown cursor %r", cursor)
        size = max(1, min(int(limit), MAX_SESSION_PAGE))
        page = rows[:size]
        has_more = len(rows) > size
        next_before = (
            paging.encode_cursor(page[-1][0].updated_at, page[-1][0].id)
            if has_more and page
            else None
        )
        return {
            "items": [self._remote_item(session, raw) for session, raw in page],
            "has_more": has_more,
            "next_before": next_before,
        }

    @staticmethod
    def _remote_item(session: Session, raw: Mapping[str, Any]) -> dict[str, Any]:
        """One ACP row in the documented shape (`messages?` only when ACP has it)."""
        wire = session_to_wire(session)
        item = {key: wire.get(key) for key in ("id", "title", "cwd", "created_at", "updated_at")}
        count = raw.get("messages")
        if isinstance(count, int) and not isinstance(count, bool):
            item["messages"] = count
        return item

    async def adopt_session(
        self, session_id: str, *, title: str | None = None, cwd: str | None = None
    ) -> tuple[Session, bool]:
        """``sessions.adopt``: record one ACP session as a Nini session (idempotent).

        ``sessions.json`` decides "already ours": a second call for an adopted id
        returns the stored row with ``already=True`` and touches nothing. The
        adopted row is **not** added to ``_created`` on purpose — that set means
        "no cold history to load", while an adopted session must replay
        ``session/load`` on its first ``messages.list``.
        """
        await self._ensure_agent()
        if not self.capabilities.get("sessions.adopt"):
            raise AdapterError(
                "this agent cannot adopt its own sessions (needs ACP session/list + loadSession)",
                code=METHOD_NOT_FOUND,
            )
        stored = self.index.get(session_id)
        if stored is not None:
            state = self.store.peek(session_id)
            return (state.session if state is not None else stored), True
        meta = self._known_session(session_id)
        if meta is None:
            for raw in await self._acp_session_rows():
                candidate = mapping.session_from_acp(raw, cwd=self.workspace)
                if candidate.id == session_id:
                    meta = candidate
                    break
        if meta is None:
            # Not in `session/list`: never invent a Nini session for an id the
            # agent does not know — it would open onto an empty transcript.
            raise self.not_found(session_id)
        target = cwd or meta.cwd or self.workspace or os.getcwd()
        session = Session(
            id=session_id,
            title=(
                mapping.trim_title(title, target)
                if title
                else (meta.title or mapping.trim_title(None, target))
            ),
            cwd=target,
            model=meta.model,
            created_at=meta.created_at,
            updated_at=meta.updated_at,
        )
        self.store.put(SessionState(session=session))
        self.index.upsert(session, adopted=True, title_override=bool((title or "").strip()))
        self.history.upsert_session(session)
        await self._event(
            "session.created",
            session_id,
            {"session": session_to_wire(session), "adopted": True},
        )
        return session, False

    # ---------------------------------------------------------------- messages
    async def _ensure_history(self, session_id: str) -> str:
        """Make the transcript readable, loading it from ACP exactly once.

        Returns ``loaded`` (replayed from ``session/load``), ``local`` (this
        bridge already has messages), ``unsupported`` (agent cannot replay),
        ``unknown`` (id is not a session anyone knows) or ``failed`` (ACP error).
        """
        if session_id in self.index.hidden_ids():
            # Deleted in Nini: do not let a snapshot resurrect the transcript the
            # list deliberately hides.
            return LOAD_UNKNOWN
        if self.history.is_loaded(session_id):
            return "loaded"
        if self.history.has_messages(session_id):
            # Local rows are authoritative; replaying again would duplicate the
            # user messages we minted ourselves.
            return "local"
        if session_id in self._created:
            # Created by this process: there is no earlier transcript to fetch.
            return "local"
        try:
            await self._ensure_agent()
        except AdapterError as exc:
            log.warning("history unavailable for %s: %s", session_id, exc)
            return "failed"
        meta = self._known_session(session_id)
        if meta is None:
            meta = await self._remote_session_meta(session_id)
        if meta is None:
            return LOAD_UNSUPPORTED if not self._load_supported() else LOAD_UNKNOWN
        if not self._load_supported():
            return LOAD_UNSUPPORTED
        lock = self._load_locks.setdefault(session_id, asyncio.Lock())
        async with lock:
            if self.history.is_loaded(session_id):
                return "loaded"
            return await self._load_history(session_id, meta)

    def _load_supported(self) -> bool:
        return bool(self.acp_capabilities.get("loadSession", False))

    def _acp_list_capability(self) -> bool:
        """ACP ``session/list``: the agent advertises a ``list`` session capability."""
        caps = self.acp_capabilities.get("sessionCapabilities")
        return isinstance(caps, Mapping) and "list" in caps

    def _list_supported(self) -> bool:
        """Can the agent's history be *enumerated* at all?

        Either ACP advertises ``session/list`` **or** ``--session-db`` gave us a
        readable local index. WorkBuddy is the second kind: it persists sessions
        in ``~/.workbuddy/workbuddy.db`` but answers ``session/list`` with
        ``-32601``. Everything downstream (``sessions.remote`` / ``sessions.adopt``
        gating, the union in :meth:`_acp_session_rows`) keys off this one bit.
        """
        return self._acp_list_capability() or self.session_db_ok

    def _remote_supported(self) -> bool:
        """Browsing/importing the agent's own history needs list **and** load."""
        return self._list_supported() and self._load_supported()

    def _known_session(self, session_id: str) -> Session | None:
        state = self.store.peek(session_id)
        if state is not None:
            return state.session
        return self.history.session(session_id)

    async def _remote_session_meta(self, session_id: str) -> Session | None:
        """Look one id up in ``session/list`` (for its ``cwd``), never list it."""
        for session in await self._acp_list_sessions():
            if session.id == session_id:
                return session
        return None

    async def _load_history(self, session_id: str, meta: Session) -> str:
        """Replay a cold ACP session into the memory cache, one frame at a time."""
        cwd = meta.cwd or self.workspace or os.getcwd()
        writer = self.history.writer()
        recorder = ReplayRecorder(writer, session_id)
        self._loading[session_id] = recorder
        writer.begin()
        try:
            try:
                result = await self._call(
                    "session/load",
                    {"sessionId": session_id, "cwd": cwd, "mcpServers": []},
                )
            except AcpError as exc:
                writer.rollback()
                if exc.code == -32601:
                    log.info("ACP cannot load %s (%s); no history", session_id, exc)
                    return LOAD_UNSUPPORTED
                if exc.code == -32602:
                    # Unknown session on the agent side (deleted / never existed).
                    log.info("ACP has no session %s to load (%s)", session_id, exc)
                    return LOAD_UNKNOWN
                log.warning("ACP session/load %s failed: %s", session_id, exc)
                return "failed"
            except (AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
                writer.rollback()
                log.warning("ACP session/load %s unavailable: %s", session_id, exc)
                return "failed"
            options = _list_of_mappings(
                result.get("configOptions") if isinstance(result, Mapping) else None
            )
            session = Session(
                id=session_id,
                title=meta.title,
                cwd=cwd,
                model=mapping.current_model(options) or meta.model,
                created_at=meta.created_at,
                updated_at=meta.updated_at,
            )
            writer.upsert_session(session)
            writer.mark_loaded(session_id)
            writer.commit()
            # The agent just replayed this session, so it can take a prompt.
            self._acp_loaded.add(session_id)
        finally:
            self._loading.pop(session_id, None)
            if writer is not self.history:
                writer.close()
        known = self.store.peek(session_id)
        if known is not None:
            known.session.title = session.title or known.session.title
            known.session.model = session.model or known.session.model
        # Otherwise the metadata lives in the cache only; the merged list takes
        # this session's metadata from the agent's own row anyway.
        return "loaded"

    async def _ensure_acp_loaded(self, session_id: str) -> None:
        """Make the live agent process accept ``session/prompt`` for *session_id*.

        ACP keeps sessions in the agent's memory, so ``session/load`` is the only
        way to hand it an id it did not create in *this* process. The read path
        (``messages.list`` / ``snapshot``) is a different question: it answers
        from the cache (:attr:`history`) and returns ``loaded`` / ``local`` as
        soon as the cache holds anything — which is exactly why nothing ever told
        the agent about the id, and the first prompt died on ``-32602 session not
        found``.

        So this is deliberately *not* part of :meth:`_ensure_history`: nothing is
        recorded (an empty recorder swallows the replay — the cache is filled by
        the read path, and a copy kept here would sit next to the messages this
        turn mints) and no ``message.created`` is emitted. It only asks
        "does the agent know this id yet?" and answers by loading it once per
        agent process.
        """
        if session_id in self._acp_loaded:
            return
        await self._ensure_agent()
        if not self._load_supported():
            # An agent that never advertised `loadSession` has only the prompt
            # door itself: keep the pre-existing behaviour instead of inventing
            # a method call it cannot answer.
            return
        meta = self._known_session(session_id)
        cwd = (meta.cwd if meta is not None else None) or self.workspace or os.getcwd()
        lock = self._load_locks.setdefault(session_id, asyncio.Lock())
        async with lock:
            if session_id in self._acp_loaded:
                return
            recorder = _NullRecorder()
            self._loading[session_id] = recorder
            try:
                await self._call(
                    "session/load",
                    {"sessionId": session_id, "cwd": cwd, "mcpServers": []},
                )
            except AcpError as exc:
                if exc.code == -32601:
                    # Advertised `loadSession`, does not implement it: the prompt
                    # is the only door, exactly as before this check existed.
                    log.info("ACP cannot load %s (%s); prompting blind", session_id, exc)
                    return
                log.info("ACP has no session %s to load (%s)", session_id, exc)
                raise SessionMissing(
                    self._agent_label, acp_code=exc.code, acp_message=exc.message
                ) from None
            except (AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
                # Not "the session is gone": the agent could not replay it. Keeping
                # that distinction is what stops a transient failure from telling
                # the user their conversation was deleted.
                raise self._failure("session/load", exc) from None
            finally:
                if self._loading.get(session_id) is recorder:
                    self._loading.pop(session_id, None)
            self._acp_loaded.add(session_id)

    @property
    def _agent_label(self) -> str:
        """What to call the agent in a user-facing sentence."""
        name = self.agent_info.get("name")
        return name if isinstance(name, str) and name.strip() else self.name

    def _session_view(self, session_id: str) -> Session:
        meta = self._known_session(session_id)
        if meta is not None:
            return meta
        now = utcnow()
        return Session(
            id=session_id,
            title="Unknown session",
            cwd=self.workspace,
            created_at=now,
            updated_at=now,
        )

    async def list_messages(
        self,
        session_id: str,
        *,
        limit: int = 200,
        before: str | int | None = None,
    ) -> Mapping[str, Any]:
        status = await self._ensure_history(session_id)
        items, has_more, oldest_seq = self.history.page_messages(session_id, limit, before)
        page: dict[str, Any] = {
            "items": items,
            "has_more": has_more,
            "oldest_seq": oldest_seq,
            "history": status,
        }
        if self.history.head_dropped(session_id):
            # T1231: the 2000-message cache cap dropped the head; say so.
            page["truncated"] = True
        return page

    async def _rpc_messages_list(self, params: dict[str, Any]) -> dict[str, Any]:
        """``messages.list`` with the ``history`` marker kept (additive key)."""
        session_id = require_str(params, "session")
        limit = clamp_page(optional_int(params, "limit", 200) or 200)
        before = params.get("before")
        if before is not None and not isinstance(before, (str, int)):
            raise AdapterError("before must be a string or an integer", code=INVALID_PARAMS)
        raw = await self.list_messages(session_id, limit=limit, before=before)
        reply: dict[str, Any] = {
            "items": messages_to_wire(raw["items"]),
            "has_more": bool(raw.get("has_more", False)),
            "oldest_seq": raw.get("oldest_seq"),
            "history": raw.get("history"),
        }
        if raw.get("truncated"):
            reply["truncated"] = True
        return reply

    async def snapshot(self, session_id: str, *, limit: int | None = None) -> Mapping[str, Any]:
        status = await self._ensure_history(session_id)
        messages = self.history.latest(session_id, limit if limit is not None else 200)
        return {
            "session": self._session_view(session_id),
            "messages": messages,
            "history": status,
        }

    # ------------------------------------------------------------------ prompt
    async def prompt(
        self,
        session_id: str,
        text: str,
        *,
        client_request_id: str | None = None,
        attachments: list[Any] | None = None,
        author: dict[str, Any] | None = None,
    ) -> str:
        """Start a turn. ``author`` is who asked (T1145) — see :class:`_Turn`.

        Naming the kwarg is also the whole capability declaration: an
        ``AdapterServer`` reads its handshake from this signature
        (``capabilities_for_wire`` → ``declares(prompt, "author")``), so the
        daemon starts sending the identity the moment this exists. Nothing else
        in the bridge decides what an identity *means* — the ask merely echoes
        it back and ``nini_service.approvals`` judges (T1028/T1109/T1145).
        """
        session = await self.get_session(session_id)  # raises -32010 when unknown
        state = self.store.get(session_id)
        if state is None:
            # An agent session the user opened directly (no earlier turn here):
            # give it an in-memory state so the turn can accumulate.
            state = self.store.put(SessionState(session=session))
        if state.running or session_id in self._turns:
            raise SessionBusy(f"session {session_id} already has a turn running")
        key = (session_id, client_request_id or "")
        if client_request_id and key in self._prompt_keys:
            return self._prompt_keys[key]

        # The one place an automatic login may start. During the cooldown this
        # raises before anything is sent to the agent: "another login is already
        # pending / just happened" is the honest answer, and a silent retry is
        # exactly what mails the user a second login request.
        blocked = await self._prime_auth()
        if blocked is not None:
            raise self._cooldown_auth_required(blocked)
        # The agent must know the id *before* `session/prompt`: a restarted agent
        # does not, and ACP answers -32602 for it (cached messages do not change
        # that). Loading first also keeps a failed load out of the transcript —
        # a user message that can never be sent would stay there forever.
        await self._ensure_acp_loaded(session_id)

        user = Message(id=self.new_id("msg"), session=session_id, role="user")
        turn = _Turn(
            session_id=session_id,
            user_message_id=user.id,
            started=time.monotonic(),
            author=dict(author) if isinstance(author, Mapping) else None,
        )
        # T1154: the minted user message names the same speaker the ask will
        # echo — both read `turn.author`, through the one conversion helper.
        user.author = mapping.message_author(turn.author)
        user.parts = [Part(id=self.new_id("prt"), message_id=user.id, type="text", text=text)]
        for item in attachments or []:
            user.parts.append(
                Part(
                    id=self.new_id("prt"),
                    message_id=user.id,
                    type="file",
                    state=dict(item) if isinstance(item, Mapping) else {"value": item},
                )
            )
        state.add_message(user)
        self.history.insert_message(user)
        for part in user.parts:
            self.history.upsert_part(part)
        if client_request_id:
            self._prompt_keys[key] = user.id
        await self._event(
            "message.created",
            session_id,
            {"message": user.model_dump(mode="json", exclude={"parts"})},
        )
        for part in user.parts:
            await self._event(
                "part.updated", session_id, {"message_id": user.id, "part": _dump(part)}
            )

        state.running = True
        state.set_status(SessionStatus.RUNNING)
        await self._event(
            "session.updated", session_id, {"session": session_to_wire(state.session)}
        )
        await self._event("turn.started", session_id, {"message_id": user.id})

        self._turns[session_id] = turn
        self._tasks[session_id] = asyncio.create_task(
            self._run_turn(state, turn, text), name=f"acp-turn-{session_id}"
        )
        return user.id

    async def _run_turn(self, state: SessionState, turn: _Turn, text: str) -> None:
        try:
            result = await self._call(
                "session/prompt",
                {
                    "sessionId": turn.session_id,
                    "prompt": [{"type": "text", "text": text}],
                },
                # A turn is bounded by silence, not by the 30s request clock: ACP
                # streams `session/update` throughout, so `--prompt-timeout`
                # (default 120s of no progress) is what decides a hung turn.
                idle_timeout=self.prompt_timeout,
                allow_auth=True,
            )
        except asyncio.CancelledError:
            await self._finish_turn(state, turn, reason=TurnReason.ABORTED, usage=None, error=None)
            raise
        except AcpAuthRequired as exc:
            # Configured `--acp-auth` could not get us in: surface the login URL
            # (when the agent published one) instead of a generic bridge error.
            await self._event(
                "error",
                turn.session_id,
                {
                    "code": AUTH_REQUIRED,
                    "message": str(exc),
                    **{key: value for key, value in exc.data.items() if key != "code"},
                },
            )
            await self._finish_turn(
                state, turn, reason=TurnReason.ERROR, usage=None, error=str(exc)
            )
        except (AcpError, AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
            # The agent dropping the session mid-flight (it restarted, or the user
            # deleted the conversation on the agent side) is a *different* failure
            # from a bad turn: name it, and forget the id so the next prompt
            # re-loads it instead of failing the same way forever.
            if _is_missing_session(exc):
                self._acp_loaded.discard(turn.session_id)
                await self._event(
                    "error",
                    turn.session_id,
                    {
                        "code": SESSION_MISSING,
                        "message": _SESSION_MISSING_TEXT.format(agent=self._agent_label),
                        "acp_message": str(exc),
                    },
                )
            else:
                await self._event(
                    "error", turn.session_id, {"code": "acp_error", "message": str(exc)}
                )
            await self._finish_turn(
                state, turn, reason=TurnReason.ERROR, usage=None, error=str(exc)
            )
        except Exception as exc:  # noqa: BLE001 - a bad turn must not kill the bridge
            log.exception("ACP turn failed for %s", turn.session_id)
            await self._event(
                "error",
                turn.session_id,
                {"code": "bridge_error", "message": f"{type(exc).__name__}: {exc}"},
            )
            await self._finish_turn(
                state, turn, reason=TurnReason.ERROR, usage=None, error=str(exc)
            )
        else:
            payload = result if isinstance(result, Mapping) else {}
            await self._finish_turn(
                state,
                turn,
                reason=mapping.stop_reason_to_turn_reason(payload.get("stopReason")),
                usage=payload.get("usage"),
                error=_stop_error(payload.get("stopReason")),
            )
        finally:
            if self._tasks.get(turn.session_id) is asyncio.current_task():
                self._tasks.pop(turn.session_id, None)
            self._turns.pop(turn.session_id, None)

    async def _finish_turn(
        self,
        state: SessionState,
        turn: _Turn,
        *,
        reason: TurnReason,
        usage: Any,
        error: str | None,
    ) -> None:
        if turn.finished:
            return
        turn.finished = True
        for assistant in turn.assistants:
            for part in assistant.parts or []:
                await self._event(
                    "part.updated",
                    turn.session_id,
                    {"message_id": assistant.id, "part": _dump(part)},
                )
            await self._event(
                "message.completed",
                turn.session_id,
                {
                    "message_id": assistant.id,
                    "usage": mapping.usage_from_acp(usage),
                },
            )
        state.running = False
        state.set_status(SessionStatus.IDLE)
        # No `sessions.json` write here: `updated_at` / `status` are no longer
        # authoritative metadata (the agent's row and the live store have them),
        # and rewriting the row would clobber a pin or a title override.
        self.history.upsert_session(state.session)
        await self._event(
            "session.updated", turn.session_id, {"session": session_to_wire(state.session)}
        )
        payload: dict[str, Any] = {
            "message_id": turn.user_message_id,
            "reason": str(reason),
            "duration_ms": max(0, int((time.monotonic() - turn.started) * 1000)),
            "steps": len(turn.assistants),
        }
        if reason == TurnReason.ERROR and error:
            payload["error"] = error
        await self._event("turn.finished", turn.session_id, payload)

    async def abort(self, session_id: str) -> bool:
        session = await self.get_session(session_id)
        state = self.store.get(session_id)
        if state is None:
            state = self.store.put(SessionState(session=session))
        task = self._tasks.get(session_id)
        turn = self._turns.get(session_id)
        if task is None or turn is None:
            return False
        transport = self.supervisor.transport
        if transport is not None and transport.alive:
            with contextlib.suppress(AcpProcessExited, Exception):
                await transport.notify("session/cancel", {"sessionId": session_id})
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=self.abort_timeout)
        except TimeoutError:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
            await self._finish_turn(state, turn, reason=TurnReason.ABORTED, usage=None, error=None)
        except (asyncio.CancelledError, Exception):
            pass
        return True

    # ------------------------------------------------------------ permissions
    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        *,
        scope: str = "once",
        tool: str | None = None,
        by: str | None = None,
    ) -> Mapping[str, Any]:
        payload = self._resolved.get(request_id)
        if payload is not None:
            return {"ok": True, **payload}
        pending = self._permissions.get(request_id)
        if pending is None:
            # Already timed out / bridge restarted: never turn a late click into a
            # 404-style failure, just report that nothing was waiting.
            return {
                "ok": True,
                "request_id": request_id,
                "decision": decision,
                "scope": scope,
                "noop": True,
            }
        stored = {
            "request_id": request_id,
            "decision": decision,
            "by": by or "cli",
            "scope": scope,
            "tool": tool or pending.tool,
        }
        self._resolved[request_id] = stored
        if not pending.future.done():
            pending.future.set_result(stored)
        return {"ok": True, **stored}

    async def _handle_permission(self, params: Mapping[str, Any]) -> dict[str, Any]:
        session_id = mapping.session_id_of({"sessionId": params.get("sessionId")}) or "unknown"
        options = mapping.permission_options(params)
        request_id = self.new_id("perm")
        turn = self._turns.get(session_id)
        message_id = (
            turn.assistant.id
            if turn and turn.assistant
            else (turn.user_message_id if turn else None)
        )
        tool_call = params.get("toolCall")
        tool = mapping.tool_name_of(
            tool_call if isinstance(tool_call, Mapping) else {}, workspace=self.workspace
        )
        if self.auto_approve:
            # `opencode 不设限`: pick the agent's own allow option and answer at
            # once. A `permission.resolved` is still published so the transcript
            # can say why no dialog appeared; an agent that offers no allow
            # option falls through to the normal (attended) path.
            option_id = mapping.choose_option(options, "allow", "session")
            if option_id is not None:
                resolved = {
                    "request_id": request_id,
                    "decision": "allow",
                    "by": "policy",
                    "scope": "session",
                    "tool": tool,
                }
                self._resolved[request_id] = resolved
                await self._event("permission.resolved", session_id, resolved)
                return mapping.permission_response(option_id)
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        pending = _PendingPermission(
            request_id=request_id,
            session_id=session_id,
            tool=tool,
            options=options,
            future=future,
        )
        self._permissions[request_id] = pending
        await self._event(
            "permission.requested",
            session_id,
            {
                "request": mapping.permission_request(
                    request_id=request_id,
                    session_id=session_id,
                    message_id=message_id,
                    params=params,
                    # T1145: echo the identity the daemon handed this turn back on
                    # the ask (contract §25 `author`). The bridge does not look at
                    # the value: "guest-initiated ⇒ host-only" is `approvals.py`'s
                    # judgement (T1028/T1109), and a turn nobody attributed stays
                    # `None` so the key is omitted and that rule applies.
                    author=turn.author if turn is not None else None,
                    # T1144: the guest-visible toolCall is metadata + summary,
                    # never rawInput / diff / absolute host paths.
                    workspace=self.workspace,
                )
            },
        )
        try:
            transport = self.supervisor.transport
            hold = (
                transport.hold_idle(session_id)
                if transport is not None
                else contextlib.nullcontext()
            )
            # T1142: a pending approval is a question to a human, not silence —
            # keep the turn's idle clock open until the ask settles/timeouts.
            with hold:
                resolved = await asyncio.wait_for(future, timeout=self.permission_timeout)
        except TimeoutError:
            self._permissions.pop(request_id, None)
            stored = {
                "request_id": request_id,
                "decision": "deny",
                "by": "system",
                "reason": "timeout",
            }
            self._resolved[request_id] = stored
            await self._event("permission.resolved", session_id, stored)
            return mapping.permission_response(None)
        finally:
            self._permissions.pop(request_id, None)
        await self._event("permission.resolved", session_id, resolved)
        option_id = mapping.choose_option(
            options, str(resolved.get("decision")), str(resolved.get("scope") or "once")
        )
        return mapping.permission_response(option_id)

    # --------------------------------------------------------------- agent I/O
    async def _on_agent_request(
        self, method: str, params: Mapping[str, Any], request_id: int | str | None
    ) -> Any:
        if method == "session/request_permission":
            return await self._handle_permission(params)
        if method == "fs/read_text_file":
            return await self._fs_read(params)
        if method == "fs/write_text_file":
            return await self._fs_write(params)
        if method not in self._seen_requests:
            # WorkBuddy hangs on its first tool call; this line is the evidence
            # trail for whichever client method it wanted (terminal? fs?) before
            # anyone changes the protocol. Logged once per method: no spam.
            self._seen_requests.add(method)
            log.debug("unhandled ACP client request %r (logged once)", method)
        raise AcpRpcError(-32601, f"unsupported ACP client method {method!r}")

    async def _fs_read(self, params: Mapping[str, Any]) -> dict[str, Any]:
        if not self.allow_fs:
            raise AcpRpcError(-32601, "fs/read_text_file not enabled (--allow-fs)")
        path = _string(params.get("path")) or _string(params.get("filePath"))
        if not path:
            raise AcpRpcError(-32602, "fs/read_text_file needs a path")
        try:
            return {"content": Path(path).expanduser().read_text(encoding="utf-8")}
        except OSError as exc:
            raise AcpRpcError(-32603, f"cannot read {path}: {exc}") from None

    async def _fs_write(self, params: Mapping[str, Any]) -> dict[str, Any]:
        if not self.allow_fs:
            raise AcpRpcError(-32601, "fs/write_text_file not enabled (--allow-fs)")
        path = _string(params.get("path")) or _string(params.get("filePath"))
        content = params.get("content")
        if not path or not isinstance(content, str):
            raise AcpRpcError(-32602, "fs/write_text_file needs path and content")
        target = Path(path).expanduser()
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
        except OSError as exc:
            raise AcpRpcError(-32603, f"cannot write {path}: {exc}") from None
        return {}

    async def _on_agent_exit(self, reason: str) -> None:
        log.warning("ACP agent exited: %s", reason)
        # A new agent process knows none of the ids the old one had in memory: a
        # session created here must be loaded again before it can be prompted.
        self._acp_loaded.clear()

    # ---------------------------------------------------------------- updates
    async def _forward_auth_url(self, method: str, params: Mapping[str, Any]) -> bool:
        """Turn an agent's "log in here" notification into an ``adapter.auth_required`` event.

        WorkBuddy / CodeBuddy Code emits ``_codebuddy.ai/authUrl`` with
        ``{authUrl, provider}`` and then blocks the ``authenticate`` request until a
        browser finishes. Other agents may namespace it (``auth/*``); the shape is
        "some notification whose params carry ``authUrl``", which is what we match.
        """
        payload = params
        nested = params.get("params")
        if isinstance(nested, Mapping) and not _string(payload.get("authUrl")):
            payload = nested
        url = _string(payload.get("authUrl"))
        if not url:
            return False
        provider = _string(payload.get("provider"))
        self._last_auth_url = url
        if self.auth_method:
            # Keep the URL next to the attempt record so a *later* bridge can hand
            # the user the link during the cooldown instead of logging in again.
            remember_auth_url(self.state_dir, url, pid=os.getpid())
        # stderr line: the bridge usually runs headless, and this is the only way
        # a login prompt found in a log can be explained after the fact.
        log.info(
            "ACP agent requires a browser login: %s (notification %s, provider=%s)",
            url,
            method,
            provider or "-",
        )
        await self._event(
            "adapter.auth_required",
            None,
            {
                "method": method,
                "url": url,
                "provider": provider,
                "auth_method": self.auth_method,
            },
        )
        return True

    async def _on_session_update(self, method: str, params: Mapping[str, Any]) -> None:
        if method != "session/update":
            if await self._forward_auth_url(method, params):
                return
            if method not in self._seen_notifications:
                # Same diagnostic rule as `_on_agent_request`: one line per method,
                # so "why did no tool_call show up" has a trail without flooding
                # stderr on every keepalive-ish notification.
                self._seen_notifications.add(method)
                log.debug("unhandled ACP notification %r (logged once)", method)
            return
        session_id, update = mapping.split_update(params)
        if not session_id:
            return
        recorder = self._loading.get(session_id)
        if recorder is not None:
            # `session/load` is replaying a cold history: persist each frame and
            # do not emit events (the host reads the page via messages.list).
            recorder.feed(update)
            return
        state = self.store.get(session_id)
        turn = self._turns.get(session_id)
        if state is None or turn is None:
            # A late update after the turn was finalized: the status/messages are
            # already settled, and inventing a turn here would only break ordering.
            return
        kind = mapping.update_kind(update)
        if kind == "agent_message_chunk":
            text = mapping.text_of_content(update.get("content"))
            if text:
                await self._delta(state, turn, update, "text", text)
        elif kind == "agent_thought_chunk":
            text = mapping.text_of_content(update.get("content"))
            if text:
                await self._delta(state, turn, update, "reasoning", text)
        elif kind == "tool_call":
            await self._tool_call(state, turn, update, new=True)
        elif kind == "tool_call_update":
            await self._tool_call(state, turn, update, new=False)
        elif kind == "plan":
            await self._plan(state, turn, update)
        elif kind in ("usage_update", "available_commands_update", "user_message_chunk"):
            pass  # usage comes with the prompt result; the user text is ours
        else:
            log.debug("unhandled session/update %r", kind)

    async def _assistant_message(
        self, state: SessionState, turn: _Turn, acp_message_id: str | None
    ) -> Message:
        # opencode appends `:reasoning:<n>` / `:tool:<n>` to the streamed id; fold
        # it back so reasoning, text and tool parts land on one Nini message.
        message_id = mapping.normalize_message_id(acp_message_id)
        current = turn.assistant
        if current is not None and (message_id is None or current.id == message_id):
            return current
        if message_id:
            for message in turn.assistants:
                if message.id == message_id:
                    return message
        message = Message(
            id=message_id or self.new_id("msg"),
            session=state.session.id,
            role="assistant",
            parts=[],
        )
        state.add_message(message)
        self.history.insert_message(message)
        turn.assistants.append(message)
        await self._event(
            "message.created",
            message.session,
            {"message": message.model_dump(mode="json", exclude={"parts"})},
        )
        return message

    async def _delta(
        self,
        state: SessionState,
        turn: _Turn,
        update: Mapping[str, Any],
        part_type: str,
        text: str,
    ) -> None:
        message = await self._assistant_message(state, turn, mapping.message_id_of(update))
        key = f"{message.id}:{part_type}"
        part = turn.parts.get(key)
        if part is None:
            part = Part(id=self.new_id("prt"), message_id=message.id, type=part_type, text="")
            turn.parts[key] = part
            state.append_part(message, part)
            await self._event(
                "part.updated",
                message.session,
                {"message_id": message.id, "part": _dump(part)},
            )
        part.text = (part.text or "") + text
        self.history.upsert_part(part)
        await self._event(
            "part.delta",
            message.session,
            {"message_id": message.id, "part_id": part.id, "delta": text},
        )

    async def _tool_call(
        self,
        state: SessionState,
        turn: _Turn,
        update: Mapping[str, Any],
        *,
        new: bool,
    ) -> None:
        tool_call_id = mapping.tool_call_id_of(update) or self.new_id("tool")
        message = await self._assistant_message(state, turn, mapping.message_id_of(update))
        part = turn.tools.get(tool_call_id)
        status = mapping.tool_status_of(update)
        if part is None:
            part = Part(
                id=self.new_id("prt"),
                message_id=message.id,
                type="tool",
                tool=mapping.tool_name_of(update, workspace=self.workspace),
                state={"status": status, "input": mapping.tool_input_of(update)},
            )
            turn.tools[tool_call_id] = part
            turn.tool_started[tool_call_id] = time.monotonic()
            state.append_part(message, part)
            await self._event(
                "part.updated",
                message.session,
                {"message_id": message.id, "part": _dump(part)},
            )
            await self._event(
                "tool.call",
                message.session,
                {
                    "message_id": message.id,
                    "part_id": part.id,
                    "tool": part.tool,
                    "input": mapping.tool_input_of(update),
                },
            )
        else:
            part.tool = (
                mapping.tool_name_of(update)
                if mapping.tool_name_of(update) != "tool"
                else part.tool
            )
            state_data = dict(part.state or {})
            state_data["status"] = status
            if mapping.tool_input_of(update):
                state_data["input"] = mapping.tool_input_of(update)
            part.state = state_data
            await self._event(
                "part.updated",
                message.session,
                {"message_id": message.id, "part": _dump(part)},
            )
        if new and status in ("pending", "in_progress"):
            self.history.upsert_part(part)
            return
        if status in ("completed", "failed") and tool_call_id not in turn.tool_done:
            turn.tool_done.add(tool_call_id)
            started = turn.tool_started.get(tool_call_id)
            output = mapping.tool_output_of(update)
            if output is not None:
                state_data = dict(part.state or {})
                state_data["output"] = output
                part.state = state_data
            await self._event(
                "tool.result",
                message.session,
                {
                    "message_id": message.id,
                    "part_id": part.id,
                    "status": status,
                    "output": output,
                    "duration_ms": (
                        max(0, int((time.monotonic() - started) * 1000)) if started else None
                    ),
                },
            )
        self.history.upsert_part(part)

    async def _plan(self, state: SessionState, turn: _Turn, update: Mapping[str, Any]) -> None:
        message = await self._assistant_message(state, turn, mapping.message_id_of(update))
        text = mapping.plan_text(update)
        if not text:
            return
        part = turn.plan_part
        if part is None:
            part = Part(id=self.new_id("prt"), message_id=message.id, type="text", text="")
            turn.plan_part = part
            state.append_part(message, part)
        part.text = text
        self.history.upsert_part(part)
        await self._event(
            "part.updated", message.session, {"message_id": message.id, "part": _dump(part)}
        )

    # ---------------------------------------------------------------- shutdown
    async def on_shutdown(self) -> None:
        for pending in list(self._permissions.values()):
            if not pending.future.done():
                pending.future.set_result(
                    {
                        "request_id": pending.request_id,
                        "decision": "deny",
                        "by": "system",
                        "scope": "once",
                        "tool": pending.tool,
                    }
                )
        self._permissions.clear()
        # A login may still be waiting for a browser; cancel it *before* closing the
        # supervisor so the task never touches a closed transport, and await it so
        # shutdown cannot leave a dangling task ("Task was destroyed but pending").
        auth_task, self._auth_task = self._auth_task, None
        if auth_task is not None and not auth_task.done():
            auth_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await auth_task
        for task in list(self._tasks.values()):
            task.cancel()
        if self._tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await asyncio.gather(*self._tasks.values(), return_exceptions=True)
        self._tasks.clear()
        self.history.close()
        await self.supervisor.close()

    # ---------------------------------------------------------------- failure
    def _failure(self, method: str, exc: Exception) -> AdapterError:
        data: dict[str, Any] = {"acp_method": method}
        if isinstance(exc, AcpError):
            data["acp_code"] = exc.code
            data["acp_message"] = exc.message
        stderr = self.supervisor.stderr_tail(10)
        if stderr:
            data["stderr"] = stderr
        return AdapterError(
            f"ACP {method} failed: {type(exc).__name__}: {exc}",
            code=ADAPTER_FAILED,
            data=data,
        )


def _live_session_id(data: Mapping[str, Any]) -> str | None:
    """Session id of one opencode `/api/event` frame.

    Chunk/tool frames carry `sessionID`; execution frames only carry it under
    `durable.aggregateID` (the event's aggregate is the session).
    """
    for key in ("sessionID", "session_id"):
        value = data.get(key)
        if isinstance(value, str) and value:
            return value
    durable = data.get("durable")
    if isinstance(durable, Mapping):
        for key in ("aggregateID", "aggregate_id"):
            value = durable.get(key)
            if isinstance(value, str) and value:
                return value
    return None


def _dump(part: Part) -> dict[str, Any]:
    return part.model_dump(mode="json")


def _is_missing_session(exc: BaseException) -> bool:
    """True for the agent's "I do not have this session any more" rejection.

    opencode answers ``-32602 Invalid params: session not found: ses_…``, and
    other agents say ``unknown session`` / ``session not found``. The text is
    the only common marker (the numeric code is shared with every other
    "invalid params"), so match on it — case-insensitively, and only for a real
    ACP error object.
    """
    if not isinstance(exc, AcpError):
        return False
    return "session not found" in (exc.message or "").lower()


def _is_auth_error(exc: BaseException) -> bool:
    """True for an ACP rejection that means "authenticate first".

    WorkBuddy answers ``{"code":-32000,"message":"Authentication required",
    "data":{"category":"auth"}}``; opencode's provider login says
    ``"Authentication required: provider authentication required"``. Match both
    the category and the phrase, since agents disagree on which one they send.
    """
    if isinstance(exc, AcpError):
        data = exc.data
        if isinstance(data, Mapping) and str(data.get("category") or "").lower() == "auth":
            return True
        return "authentication required" in (exc.message or "").lower()
    return "authentication required" in str(exc).lower()


def _authenticated_user(result: Any) -> str | None:
    """``_meta["codebuddy.ai/userinfo"]`` → ``userId (userName)``, for one log line."""
    if not isinstance(result, Mapping):
        return None
    meta = result.get("_meta")
    if not isinstance(meta, Mapping):
        return None
    for key in ("codebuddy.ai/userinfo", "userinfo"):
        info = meta.get(key)
        if isinstance(info, Mapping):
            user = _string(info.get("userName")) or _string(info.get("userId"))
            if user:
                return str(user)
    return None


def _list_of_mappings(value: Any) -> list[dict[str, Any]]:
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
        return [dict(item) for item in value if isinstance(item, Mapping)]
    return []


def _has_model_option(options: Any) -> bool:
    """True when a `configOptions` list carries an option with ``id == "model"``."""
    return any(
        isinstance(option, Mapping) and option.get("id") == "model"
        for option in _list_of_mappings(options)
    )


def _advertises_model(init_result: Any) -> bool:
    """True when an ACP ``initialize`` result already names models/config options.

    ACP has no standard model catalogue call, but some agents put one in
    ``initialize`` (``availableModels`` or a ``configOptions``/``models`` list).
    Absence is not evidence of *no* support (opencode reveals models only on
    ``session/set_config_option``), which is what the probe covers.
    """
    if not isinstance(init_result, Mapping):
        return False
    if _has_model_option(init_result.get("configOptions")):
        return True
    for key in ("availableModels", "models"):
        value = init_result.get(key)
        if isinstance(value, Mapping) and value:
            return True
        if isinstance(value, Sequence) and not isinstance(value, (str, bytes)) and value:
            return True
    return False


def _string(value: Any) -> str | None:
    return value if isinstance(value, str) and value.strip() else None


def _row_cwd(raw: Mapping[str, Any]) -> str | None:
    """The ACP row's own ``cwd`` — never a fallback (see ``remote_sessions``)."""
    return _string(raw.get("cwd"))


def _row_id(raw: Mapping[str, Any]) -> str | None:
    """The row's session id (``sessionId`` first, the shapes agents also send)."""
    return mapping.session_id_of(raw)


def _session_status(value: Any) -> str:
    """A sqlite ``status`` word → the only two values the wire may see.

    ACP's ``session/list`` rows carry no status, so the Nini models default to
    ``idle``. An agent's own vocabulary (WorkBuddy writes ``completed``,
    ``archived``, …) is not a Nini status and must never leak: only a real
    failure maps to ``error``, everything else is ``idle``.
    """
    text = str(value or "").strip().lower()
    return "error" if text in ("error", "failed", "failure", "crashed") else "idle"


def _merge_session_rows(
    acp_rows: Sequence[Mapping[str, Any]], db_rows: Sequence[Mapping[str, Any]]
) -> list[Mapping[str, Any]]:
    """Union of two lists of ACP-shaped rows, keyed by session id.

    The ACP row wins whenever both describe the same id — it is the agent's own
    live view — and the sqlite row only fills the fields ACP left blank (a title
    or timestamp an older ``session/list`` omitted). Order is ACP rows first,
    then the ids only sqlite knows; every consumer sorts anyway.
    """
    merged: list[dict[str, Any]] = [dict(row) for row in acp_rows]
    by_id: dict[str, dict[str, Any]] = {}
    for row in merged:
        session_id = _row_id(row)
        if session_id:
            by_id.setdefault(session_id, row)
    for row in db_rows:
        session_id = _row_id(row)
        if not session_id:
            continue
        existing = by_id.get(session_id)
        if existing is None:
            copy = dict(row)
            merged.append(copy)
            by_id[session_id] = copy
            continue
        for key, value in row.items():
            current = existing.get(key)
            if current is None or (isinstance(current, str) and not current.strip()):
                existing[key] = value
    return merged


#: Keys other agents use for "this row has a parent session".
_PARENT_KEYS = ("parentID", "parentId", "parent_id", "parent")


def _parent_marker(value: Any) -> bool:
    """A usable parent reference: an id, mapping or list that is not empty.

    ``None`` / ``False`` / ``""`` / ``{}`` / ``[]`` are "no parent" — several
    agents spell "none" that way instead of omitting the key.
    """
    if value is None or value is False:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, (Mapping, Sequence, int, float)):
        return bool(value)
    return True


def _names_child_session(key: Any) -> bool:
    """``"child-session"`` or any ``"<vendor>/child-session"`` meta key."""
    return isinstance(key, str) and (key == "child-session" or key.endswith("/child-session"))


def _is_subagent_row(raw: Mapping[str, Any]) -> bool:
    """True when one ``session/list`` row is a subagent (delegated child) session.

    ``opencode`` returns its child sessions in the same global ``session/list`` as
    the user's own chats and tags each one with
    ``_meta["opencode/child-session"] = {id, parentID, title}``. Those are tasks a
    user delegated inside a turn, not conversations they started, so the bridge
    keeps them out of the browse list by default (``sessions.remote
    {include_subagents: true}`` opts back in).

    The test is intentionally lenient — an agent that renames the meta key must
    not silently un-hide dozens of child rows:

    * any ``child-session`` / ``*/child-session`` key in ``_meta``;
    * ``parentID`` / ``parentId`` / ``parent_id`` / ``parent`` with a non-empty
      value, in the row itself or in its ``_meta``;
    * any other ``_meta`` key whose name contains ``parent`` and whose value is
      non-empty (the "shape changed, meaning did not" net).

    A row whose ``_meta`` says nothing parent-shaped (``{"foo": 1}``) is kept.
    """
    for key in _PARENT_KEYS:
        if _parent_marker(raw.get(key)):
            return True
    meta = raw.get("_meta")
    if not isinstance(meta, Mapping):
        return False
    for key, value in meta.items():
        if _names_child_session(key):
            return True
        if isinstance(key, str) and "parent" in key.lower() and _parent_marker(value):
            return True
    return False


def _under(path: str | None, root: str | None) -> bool:
    """True when *path* is *root* or inside it, after ``realpath`` on both.

    Symlinked roots (``/tmp`` → ``/private/tmp`` on macOS) must compare equal,
    and a relative path is refused: an agent's cwd is absolute by contract, and
    resolving a relative one against *our* process cwd could match by accident.
    """
    if not path or not root or not os.path.isabs(path):
        return False
    try:
        target = os.path.realpath(path)
        base = os.path.realpath(root)
    except OSError:  # pragma: no cover - realpath rarely fails on a string
        return False
    return target == base or target.startswith(base.rstrip(os.sep) + os.sep)


def _stop_error(stop_reason: Any) -> str | None:
    if stop_reason in (None, "end_turn"):
        return None
    return f"ACP stopReason={stop_reason}"


__all__ = [
    "AUTH_REQUIRED",
    "DEFAULT_AUTH_RETRY_WAIT",
    "DEFAULT_AUTH_TIMEOUT",
    "DEFAULT_PERMISSION_TIMEOUT",
    "DEFAULT_PROMPT_IDLE_TIMEOUT",
    "DEFAULT_SESSION_NEW_AUTH_WAIT",
    "DEFAULT_SESSION_PAGE",
    "AcpAuthRequired",
    "AcpBridge",
]
