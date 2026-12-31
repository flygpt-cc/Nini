"""One daemon, several agents: route each session to the agent that owns it (ADR-0006).

`AgentRegistry` keeps N agents alive; `AgentRouter` is the `nini_core.api.Runtime`
the service actually binds to. It adds the one thing the protocol leaves to the
host: **a session id belongs to exactly one agent**, and that binding is stored,
not guessed from `[runtime] default`.

```python
registry = registry_from_config()
router = AgentRouter(registry, bindings=SessionBindings(Path("~/.nini/agents.json")))
await router.start()
session = await router.create_session(agent="doubao")   # binds ses_… → doubao
await router.prompt(session.id, "hi")                   # starts doubao if it was reaped
```

Three rules keep the seam honest:

* routing is by binding — an unknown session is a `KeyError` (→ 404), never a
  silent fallback to the default agent, which would corrupt someone's history;
* the router owns its own event numbering and backlog. Each agent keeps its own
  adapter seq (ADR-0005), so two agents can never hand the bus colliding seqs;
* events are tagged with ``agent`` on the way through, so a client can render
  "this answer came from Doubao" without a second lookup.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import logging
import os
from collections import deque
from collections.abc import AsyncIterator, Mapping, Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from nini_protocol import Message as WireMessage
from nini_protocol import Session as WireSession

from .errors import (
    CompactUnsupported,
    ConsoleLogUnsupported,
    CwdUnsupported,
    DeliveryUnsupported,
    EchoUnsupported,
    LoopUnsupported,
    ModelSwitchUnsupported,
    SessionJobsUnsupported,
    SubagentsUnsupported,
)
from .protocol import session_from_wire, session_to_wire
from .registry import AgentRegistry, UnknownAgent
from .remote import EVENT_BUFFER, SUBSCRIBER_QUEUE, RemoteRuntime
from .session_cache import SessionMetaCache, birth_stamp_allows
from .signature import can_pass, note_drop, will_handle

log = logging.getLogger("nini_adapter.router")

ROUTER_VERSION = "0.1.0"

#: T833: the reserved engine id of the shared visitor bucket. A row with
#: ``project_id="echo"`` lives in the daemon's own store (the echo bucket), and
#: ``agent="echo"`` additionally means "engine = echo": the prompt is stored and
#: never answered. Both halves are a **core-store** fact, so only the profile
#: with ``transport = "core"`` can file one.
ECHO_ENGINE = "echo"

#: Contract §32: at most this many pins form the `pinned` block; the rest stay
#: in `items`. Same value as `nini_adapter.server.PINNED_LIMIT`.
_PINNED_LIMIT = 50

#: How many keyset pages one agent read will walk while dropping rows that are
#: not eligible (imported mirrors / pinned rows). A healthy agent needs one
#: round; the cap keeps a misbehaving cursor from looping forever.
_AGENT_PAGE_MAX_ROUNDS = 100

#: Upper bound on the `list_sessions(limit=…)` window a list-only runtime (no
#: keyset cursor of its own) is asked for while collecting one page.
_LIST_SCAN_MAX = 10_000


#: Contract §35 title bound (same value as ``nini_adapter.server.SESSION_TITLE_MAX``).
_TITLE_MAX = 200

#: T1109: how many *pending* ask announcements the router remembers. Bounded like
#: the approval queue (`nini_service.approvals.CAPACITY`); a settled ask is dropped
#: by name, so this is only ever "dialogs nobody has answered".
_PERM_ROW_CAPACITY = 200

#: T1326: how many decision-card owners are remembered (learned from
#: `question.requested` and dropped on `question.resolved`), bounded like the
#: permission index above.
_QUESTION_OWNER_CAPACITY = 200


def _iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _parse_ts(value: str) -> datetime:
    """Parse a stored UI-metadata instant into an aware UTC ``datetime``."""
    text = value.strip().replace("Z", "+00:00")
    parsed = datetime.fromisoformat(text)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def _instant(value: Any) -> str | None:
    """A wire ``created_at`` as the stored birth stamp (T1040), or ``None``."""
    if isinstance(value, datetime):
        moment = value
    elif isinstance(value, str) and value.strip():
        try:
            moment = _parse_ts(value)
        except ValueError:
            return None
    else:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    return moment.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


#: Sort key fallback for a row that somehow has no usable `updated_at`.
_EPOCH_UTC = datetime(1970, 1, 1, tzinfo=UTC)


def _as_utc(value: Any) -> datetime | None:
    """Parse a stored/wire timestamp into an aware UTC ``datetime``, or ``None``."""
    if isinstance(value, datetime):
        moment = value
    elif isinstance(value, str) and value.strip():
        try:
            moment = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            return None
    else:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    return moment.astimezone(UTC)


def _session_key(session: Any) -> tuple[datetime, str]:
    """Total order key of a session row: ``(updated_at, id)`` (newest first)."""
    moment = _as_utc(getattr(session, "updated_at", None)) or _EPOCH_UTC
    return moment, str(getattr(session, "id", ""))


def _cursor_pair(session: Any) -> tuple[str, str]:
    """The raw ``(updated_at, id)`` cursor pair the service encodes."""
    moment, session_id = _session_key(session)
    return moment.isoformat(), session_id


def _is_cursor_pair(value: Any) -> bool:
    return isinstance(value, (tuple, list)) and len(value) == 2 and bool(value[0])


def _cursor_eq(left: Any, right: Any) -> bool:
    if left is None or right is None:
        return left is right
    if _is_cursor_pair(left) and _is_cursor_pair(right):
        return str(left[0]) == str(right[0]) and str(left[1]) == str(right[1])
    return left == right


def _boundary_of(before: Any) -> tuple[str, Any] | None:
    """Normalise a ``before`` argument to a comparable boundary.

    ``("instant", datetime)`` is the legacy ``?before=<updated_at>`` form (the
    whole instant is excluded); ``("keyset", (datetime, id))`` is the exact
    pair; ``None`` means no bound.
    """
    if before is None:
        return None
    if isinstance(before, datetime):
        moment = _as_utc(before)
        return ("instant", moment) if moment is not None else None
    if _is_cursor_pair(before):
        moment = _as_utc(before[0])
        if moment is not None:
            return ("keyset", (moment, str(before[1])))
        return None
    if isinstance(before, str):
        moment = _as_utc(before)
        return ("instant", moment) if moment is not None else None
    return None


def _passes_before(session: Any, boundary: tuple[str, Any] | None) -> bool:
    """Whether *session* sorts strictly after *boundary* (``before`` paging)."""
    if boundary is None:
        return True
    kind, value = boundary
    if kind == "instant":
        return _session_key(session)[0] < value
    return _session_key(session) < value


def _same_row(cur: Any, session: Any) -> bool:
    """Does the runtime cursor *cur* name the same row as *session*?"""
    return _is_cursor_pair(cur) and str(cur[1]) == str(getattr(session, "id", ""))


def _loose_hook_before(before: Any, boundary: tuple[str, Any] | None) -> Any:
    """A superset bound for a runtime whose keyset compares stored timestamps.

    A row's wire ``updated_at`` is truncated to milliseconds while a store may
    keep microseconds (core does). Passing the wire cursor straight to that
    store's SQL would exclude rows in the cursor's own millisecond that sort
    after it on the wire (a skipped row). One millisecond of slack lets the
    store return the whole millisecond; the caller then applies the exact
    ``(updated_at, id)`` boundary locally.
    """
    if boundary is None or boundary[0] != "keyset":
        return before
    moment, _session_id = boundary[1]
    return ((moment + timedelta(milliseconds=1)).isoformat(), "")


def _declares(runtime: Any, bit: str) -> bool:
    """True when *runtime*'s handshake explicitly declares capability *bit*.

    A capability is a fact an agent states about itself (``turn.events`` in
    core's ``info()``, an adapter's ``capabilities`` map), never a ``hasattr``
    guess: a runtime that has a method it cannot serve must answer "no" here.
    """
    capabilities = getattr(runtime, "capabilities", None)
    return isinstance(capabilities, Mapping) and bool(capabilities.get(bit))


def _accepts_delivery(runtime: Any) -> bool:
    """True when *runtime* can take a contract §36 ``delivery`` value.

    Three explicit facts, never a guess:

    * an explicit ``delivery_supported`` answer (property or method) wins — that
      is how a runtime with its own switch or its own fleet states the truth;
    * otherwise ``prompt`` must name the kwarg, because the host can only honour
      what it can actually pass;
    * a runtime that owns the kill switch must report it on (core's
      ``NINI_STEER=off`` makes every delivery a queue, so advertising the bit
      would be a lie), and an agent that declared ``prompt.delivery = false`` in
      its handshake has answered "no" even if it could take the kwarg.
    """
    probe = getattr(runtime, "delivery_supported", None)
    if probe is not None:
        try:
            value = probe() if callable(probe) else probe
            return bool(value)
        except Exception:  # noqa: BLE001 - a capability probe must never raise
            return False
    # T1026: commitment
    if not will_handle(getattr(runtime, "prompt", None), "delivery"):
        return False
    capabilities = getattr(runtime, "capabilities", None)
    if isinstance(capabilities, Mapping) and capabilities.get("prompt.delivery") is False:
        return False
    enabled = getattr(runtime, "steer_enabled", None)
    return True if enabled is None else bool(enabled)


class SessionBindings:
    """``session id → agent id``, optionally persisted as one small JSON file.

    The daemon's real session facts live with the agents; this map is only the
    routing key. Keeping it in its own file means a binding survives a daemon
    restart without touching nini-core's schema, and losing the file degrades to
    "sessions are still listed, but must be re-bound by hand".
    """

    def __init__(self, path: str | Path | None = None) -> None:
        self.path = Path(path).expanduser() if path is not None else None
        self._map: dict[str, str] = {}
        if self.path is not None:
            self._load()

    # ------------------------------------------------------------- protocol
    def get(self, session_id: str) -> str | None:
        return self._map.get(session_id)

    def set(self, session_id: str, agent_id: str) -> None:
        if self._map.get(session_id) != agent_id:
            self._map[session_id] = agent_id
            self._flush()

    def drop(self, session_id: str) -> None:
        if self._map.pop(session_id, None) is not None:
            self._flush()

    def items(self) -> Mapping[str, str]:
        return dict(self._map)

    def agents_of(self) -> set[str]:
        return set(self._map.values())

    def __len__(self) -> int:
        return len(self._map)

    # ------------------------------------------------------------ internals
    def _load(self) -> None:
        assert self.path is not None
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return
        except Exception as exc:  # a corrupt map must not stop the daemon booting
            log.warning("ignoring unreadable agent bindings %s: %s", self.path, exc)
            return
        if isinstance(raw, Mapping):
            self._map = {str(k): str(v) for k, v in raw.items() if isinstance(v, str)}

    def _flush(self) -> None:
        if self.path is None:
            return
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_text(json.dumps(self._map, indent=2, sort_keys=True), encoding="utf-8")
            os.replace(tmp, self.path)  # atomic: a crash never leaves half a map
        except Exception as exc:  # pragma: no cover - disk full / read-only home
            log.warning("could not persist agent bindings to %s: %s", self.path, exc)


class AgentRouter:
    """A `Runtime` over `AgentRegistry`: every call is routed by session binding."""

    kind = "adapter"

    def __init__(
        self,
        registry: AgentRegistry,
        *,
        bindings: SessionBindings | None = None,
        sessions_cache: SessionMetaCache | None = None,
        workspace: str | None = None,
        event_buffer: int = EVENT_BUFFER,
    ) -> None:
        self.registry = registry
        self.bindings = bindings if bindings is not None else SessionBindings()
        #: Contract §32/§35 UI metadata (pin / user title / model), beside
        #: ``agents.json``. It is **not** a list-row cache: the agent is the only
        #: authority for which sessions exist and what their facts are.
        self.sessions_cache = (
            sessions_cache
            if sessions_cache is not None
            else SessionMetaCache.beside(self.bindings.path)
        )
        self.workspace = workspace or registry.workspace
        # Pin and rename are adapter-local UI metadata (the agent neither knows
        # nor is told), so the router can always serve both — no per-agent 501.
        self.capabilities: dict[str, Any] = {
            "agents.multi": True,
            "agents.items": True,
            "sessions.pin": True,
            "sessions.rename": True,
        }
        self.runtime_error: str | None = None
        self._events: deque[dict[str, Any]] = deque(maxlen=event_buffer)
        self._subs: set[asyncio.Queue[dict[str, Any]]] = set()
        self._seq = 0
        self._pumps: dict[str, asyncio.Task[None]] = {}
        #: Last **live** row seen for an id (agent list/get/event). It is a
        #: short-lived response cache for rename/pin, never a list source: a row
        #: here is gone from ``GET /api/sessions`` as soon as its agent stops
        #: reporting it (or stops answering at all).
        self._sessions: dict[str, WireSession] = {}
        #: ``request_id → agent id``, learned from `permission.requested`.
        self._perm_agent: dict[str, str] = {}
        #: T1109: ``request_id → announcement`` (``tool``/``author``/``attributed``)
        #: for asks no local ledger owns. Bounded like the approval queue: only
        #: *pending* rows live here, and a settled one is dropped by name.
        self._perm_rows: dict[str, dict[str, Any]] = {}
        #: T1326: ``request_id → agent id``, learned from `question.requested`
        #: (contract §40) and dropped on `question.resolved`. The owning agent
        #: is still asked first for `question_row` / `resolve_question`; this
        #: is only a fast path, never the source of truth.
        self._question_agent: dict[str, str] = {}
        #: T1376: ``job_id → agent id`` learned from `list_session_jobs`. A job
        #: id is agent-owned and has no session argument on DELETE, so the last
        #: listing is the fast path to its owner; the fallback probes every
        #: connected agent that declared `sessions.jobs`. Bounded — a long-lived
        #: daemon must not grow this forever.
        self._job_owners: dict[str, str] = {}
        #: ``agent id → pending login``. Set by an `adapter.auth_required` event
        #: and cleared by `adapter.auth_ok` (or any successful RPC). It survives
        #: a runtime restart: only the *agent's* process generation changes, and
        #: the login state is the daemon's to surface until proven resolved.
        self._auth: dict[str, dict[str, Any]] = {}
        #: The registry renders `/api/agents` itself, so hand it the same lookup
        #: instead of duplicating the catalogue on the router.
        self.registry.auth_lookup = self.auth_pending
        self._started = False

    # ------------------------------------------------------------ properties
    @property
    def pid(self) -> int | None:
        for agent_id in self.registry.running():
            with contextlib.suppress(Exception):
                return self.registry.runtime(agent_id).pid
        return None

    @property
    def connected(self) -> bool:
        return bool(self.registry.running())

    def info(self) -> dict[str, Any]:
        """`/api/info` payload: one daemon, N agents, no single model."""
        payload: dict[str, Any] = {
            "name": "nini-agent-router",
            "version": ROUTER_VERSION,
            "model": None,
            "model_source": "adapter",
            "provider_id": None,
            "agents": self.agents(),
            # Same shape as `RemoteRuntime.info()["capabilities"]` (a list the
            # service tests with `in`), plus the one bit that is ours.
            "capabilities": [*self.capabilities],
        }
        # A ``transport = "core"`` profile is the built-in runtime, so its §34
        # turn budgets are configured facts — not a guess. Before this, the
        # router dropped them and `/api/info` answered null for every knob even
        # though the daemon ran core behind the router.
        core_info = self._core_info()
        for key in (
            "max_iterations",
            "max_auto_continues",
            "max_turn_steps",
            "fallback_model",
            "turn_budget_seconds",
            "turn_budget_tokens",
            "auto_continue_on_budget",
            "turn_total_seconds",
            "turn_total_tokens",
        ):
            value = core_info.get(key)
            if value is not None:
                payload[key] = value
        return payload

    def _core_info(self) -> Mapping[str, Any]:
        """`info()` of the configured core profile, or ``{}`` when there is none.

        The service attaches the in-process runtime as ``core_runtime`` the
        moment it builds the router (before any acquire), so the budgets are
        available on the first ``/api/info`` even while the profile is cold.
        A started core profile in the registry is the fallback; a router with
        no core profile stays honest and reports nothing.
        """
        raw = getattr(self, "core_runtime", None)
        for runtime in (raw, self._registered_core()):
            if runtime is None:
                continue
            probe = getattr(runtime, "info", None)
            if not callable(probe):
                continue
            try:
                info = probe()
            except Exception:  # noqa: BLE001 - a broken core must not break /api/info
                continue
            if isinstance(info, Mapping):
                return info
        return {}

    def _registered_core(self) -> Any:
        spec = self.registry.core_spec()
        if spec is None:
            return None
        try:
            return self.registry.runtime(spec.id)
        except Exception:  # noqa: BLE001 - not started / reaped
            return None

    def agents(self) -> dict[str, Any]:
        """`registry.describe()` — safe to hand straight to a client."""
        return self.registry.describe()

    def auth_pending(self, agent_id: str | None) -> dict[str, Any] | None:
        """The login an agent announced and has not cleared yet, or ``None``.

        The bridge emits ``adapter.auth_required`` with the URL a human must open;
        without this record the event is pumped into the stream and then lost, and
        a client that only polls ``/api/agents`` can never show the link.
        """
        if agent_id is None:
            return None
        return self._auth.get(agent_id)

    def _clear_auth(self, agent_id: str | None) -> None:
        if agent_id is not None:
            self._auth.pop(agent_id, None)

    # -------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        """Warm the default agent, but never block boot on one that is broken."""
        self._started = True
        runtime: RemoteRuntime | None = None
        try:
            runtime = await self.registry.acquire(None)
            self._ensure_pump(runtime.agent_id, runtime)
        except Exception as exc:
            self.runtime_error = f"default agent did not start: {exc}"
            log.error("%s", self.runtime_error)
        finally:
            if runtime is not None:
                # Released at once: the default agent is warmed, not held, so idle
                # reaping applies to it like to any other.
                self.registry.release(runtime.agent_id)
        await self._warm_core()

    async def _warm_core(self) -> None:
        """Make sure a configured core profile is up, whichever agent is default.

        Core is in-process (``start()`` is idempotent, there is no handshake to
        wait for), and several facts are only knowable from the live runtime:
        ``sessions.pin``, the pinned block, and §36's ``prompt.steer``. When the
        default profile is an external agent, ``start()`` would otherwise leave
        core cold and `/api/info` would advertise "no steer" for a daemon whose
        core can steer perfectly well — the exact inversion
        :meth:`history_supported` documents. Best effort: a broken core must not
        block boot (the default warm already reported its own failure).
        """
        core = self.registry.core_spec()
        if core is None or core.id in self.registry.running():
            return
        try:
            runtime = await self.registry.acquire(core.id)
        except Exception as exc:  # noqa: BLE001 - a cold core is not a boot failure
            log.warning("could not warm core profile %s: %s", core.id, exc)
            return
        try:
            self._ensure_pump(runtime.agent_id, runtime)
        finally:
            self.registry.release(core.id)

    async def _core_runtime(self) -> tuple[str, RemoteRuntime] | None:
        """Acquire the core profile for one project read, or ``None`` when absent.

        Projects are a **core** concept: an ACP session belongs to no project, so
        every project-scoped read (list, resolve, filtered page) asks the
        built-in profile and nothing else. A daemon with no ``transport = "core"``
        profile has no project store at all, so the answer is "none", never an
        error the client would read as "the daemon is broken".

        Starting a configured core is correct here for the same reason
        :meth:`list_pinned_sessions` warms it: it is in-process (cheap,
        ``start()`` is idempotent) and it owns the only project table in the
        daemon. The caller releases in ``finally`` so idle reaping is unaffected.
        """
        core = self.registry.core_spec()
        if core is None:
            return None
        try:
            runtime = await self.registry.acquire(core.id)
        except Exception as exc:  # noqa: BLE001 - a cold/broken core is "no projects"
            log.warning("could not start core profile %s for a project read: %s", core.id, exc)
            return None
        self._ensure_pump(core.id, runtime)
        return core.id, runtime

    def _ensure_pump(self, agent_id: str | None, runtime: RemoteRuntime) -> None:
        """Keep exactly one reader per agent, feeding the router's merged stream."""
        if agent_id is None or agent_id in self._pumps:
            return
        self._pumps[agent_id] = asyncio.create_task(
            self._pump(agent_id, runtime), name=f"agent-pump:{agent_id}"
        )

    async def _pump(self, agent_id: str, runtime: RemoteRuntime) -> None:
        with contextlib.suppress(asyncio.CancelledError):
            try:
                # Events emitted during the handshake predate this subscriber
                # (WorkBuddy's login URL is one: the bridge forwards it while
                # `initialize` is still in flight). The runtime keeps a buffer;
                # drain it once so the router does not miss the first event of
                # an agent's process.
                replay = getattr(runtime, "replay", None)
                if callable(replay):
                    for event in await replay(0):
                        self._publish(agent_id, event)
                async for event in runtime.subscribe():
                    self._publish(agent_id, event)
            except Exception as exc:  # the agent died; its sessions stay bound
                log.warning("agent %s stopped streaming: %s", agent_id, exc)
            finally:
                self._pumps.pop(agent_id, None)

    async def stop(self) -> None:
        for task in list(self._pumps.values()):
            task.cancel()
        for task in list(self._pumps.values()):
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        self._pumps.clear()
        # A runtime that owns a longer-lived resource (the in-process core bus,
        # its MCP connectors, its store) exposes `shutdown`; closing it here —
        # not in the per-agent `stop()` — keeps idle reaping from tearing it down
        # while still guaranteeing a clean daemon exit.
        for agent_id in list(self.registry.running()):
            runtime = self.registry.runtime(agent_id)
            shutdown = getattr(runtime, "shutdown", None)
            if callable(shutdown):
                with contextlib.suppress(Exception):
                    await shutdown()
        await self.registry.aclose()
        self._started = False

    # ----------------------------------------------------------------- events
    def _reserve(self) -> int:
        self._seq += 1
        return self._seq

    def _publish(self, agent_id: str, event: Mapping[str, Any]) -> dict[str, Any]:
        """Re-number one agent event into the router's stream and tag its agent."""
        data = event.get("data")
        if event.get("type") in {"session.created", "session.updated"} and isinstance(
            data, Mapping
        ):
            raw = data.get("session")
            if isinstance(raw, Mapping):
                # The agent's event carries its own title; the adapter's UI
                # metadata (a user rename) is applied so a subscriber does not
                # snap the row back to the agent's title.
                with contextlib.suppress(Exception):
                    data = dict(data)
                    # T1371: the pushed row must name the agent it is bound to,
                    # exactly like the envelope and the `/api/sessions` rows.
                    # Core's store has no `agent` column and an adapter's own
                    # row never carries the router's binding, so a client
                    # filtering its list with `?agent=` read the row as out of
                    # scope and dropped its pin / order / running state until
                    # the next page. `_claim` is the binding authority: a
                    # colliding emitter keeps the first owner's tag.
                    session = self._claim(session_from_wire(dict(raw)), agent_id=agent_id)
                    if session is None:
                        # The id is bound to another agent: publish the row
                        # under that owner's tag rather than the emitter's.
                        session_id = str(raw.get("id") or "")
                        owner = self.bindings.get(session_id) or self.sessions_cache.agent_of(
                            session_id
                        )
                        session = session_from_wire(dict(raw))
                        if owner:
                            session.agent = owner
                    data["session"] = session_to_wire(self._overlay(session))
        payload = {
            "v": 1,
            "seq": self._reserve(),
            "ts": event.get("ts") or _iso(),
            "type": event.get("type"),
            "session": event.get("session"),
            "agent": agent_id,
            "data": dict(data) if isinstance(data, Mapping) else {},
        }
        self._track(payload)
        self._events.append(payload)
        for queue in list(self._subs):
            try:
                queue.put_nowait(payload)
            except asyncio.QueueFull:
                with contextlib.suppress(asyncio.QueueEmpty):
                    queue.get_nowait()
                with contextlib.suppress(asyncio.QueueFull):
                    queue.put_nowait(payload)
        return payload

    def _track(self, event: Mapping[str, Any]) -> None:
        type_ = event.get("type")
        data = event.get("data") or {}
        session = event.get("session")
        agent_id = event.get("agent")
        if not isinstance(data, Mapping):
            return
        if type_ == "adapter.auth_required":
            url = data.get("url")
            if isinstance(agent_id, str) and isinstance(url, str) and url.strip():
                self._auth[agent_id] = {
                    "required": True,
                    "url": url,
                    # The configured ACP method id (`--acp-auth`), not the
                    # notification method name: that is what a client can show.
                    "method": data.get("auth_method") or data.get("method"),
                    "provider": data.get("provider"),
                    "at": event.get("ts") or _iso(),
                }
        elif type_ == "adapter.auth_ok":
            if isinstance(agent_id, str):
                self._auth.pop(agent_id, None)
        elif type_ in {"session.created", "session.updated"}:
            raw = data.get("session")
            if isinstance(raw, Mapping):
                with contextlib.suppress(Exception):
                    # Same guard as listing: a pushed row can never steal an id.
                    self._claim(raw, agent_id=event.get("agent"))
        elif type_ == "session.deleted":
            key = data.get("session_id") or session
            if isinstance(key, str):
                # Agent-side deletion: the row leaves the list, but a pin/rename
                # is UI metadata and must survive a later re-listing.
                self._forget_live(key)
        elif type_ == "permission.requested":
            request = data.get("request")
            if isinstance(request, Mapping):
                request_id = request.get("id")
                if isinstance(request_id, str) and event.get("agent"):
                    self._perm_agent[request_id] = str(event["agent"])
                    # T1109: keep the announcement too. The owning runtime is the
                    # authority (a `transport = "core"` profile answers from its
                    # own ledger), but an adapter agent's row lives in *its*
                    # process — this copy is all the daemon can see, and the
                    # `author` the agent echoed is the whole answer.
                    self._perm_rows[request_id] = self._ask_row(request, session)
                    while len(self._perm_rows) > _PERM_ROW_CAPACITY:
                        self._perm_rows.pop(next(iter(self._perm_rows)))
        elif type_ == "permission.resolved":
            request_id = data.get("request_id")
            if isinstance(request_id, str):
                self._perm_agent.pop(request_id, None)
                self._perm_rows.pop(request_id, None)
        elif type_ == "question.requested":
            request = data.get("request")
            if isinstance(request, Mapping):
                request_id = request.get("id")
                if isinstance(request_id, str) and event.get("agent"):
                    self._question_agent[request_id] = str(event["agent"])
                    while len(self._question_agent) > _QUESTION_OWNER_CAPACITY:
                        self._question_agent.pop(next(iter(self._question_agent)))
        elif type_ == "question.resolved":
            request_id = data.get("request_id")
            if isinstance(request_id, str):
                self._question_agent.pop(request_id, None)

    @staticmethod
    def _ask_row(request: Mapping[str, Any], session: Any) -> dict[str, Any]:
        """The announcement as the T1028/T1109 gate reads it (see `permission_row`)."""
        author = request.get("author")
        parsed = dict(author) if isinstance(author, Mapping) else None
        kind = parsed.get("kind") if parsed is not None else None
        request_id = request.get("id")
        tool = request.get("tool")
        row_session = request.get("session")
        return {
            "id": request_id if isinstance(request_id, str) else None,
            "session": row_session if isinstance(row_session, str) else session,
            "tool": tool if isinstance(tool, str) else None,
            "author": parsed,
            "attributed": bool(kind) and kind != "unknown",
        }

    async def replay(self, since: int, limit: int = 5000) -> list[dict[str, Any]]:
        since = max(int(since or 0), 0)
        return [event for event in self._events if event["seq"] > since][:limit]

    def subscribe(self) -> AsyncIterator[dict[str, Any]]:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=SUBSCRIBER_QUEUE)
        self._subs.add(queue)

        async def _gen() -> AsyncIterator[dict[str, Any]]:
            try:
                while True:
                    yield await queue.get()
            finally:
                self._subs.discard(queue)

        return _gen()

    async def open_stream(
        self, since: int, limit: int = 5000
    ) -> tuple[list[dict[str, Any]], AsyncIterator[dict[str, Any]]]:
        """Replay + subscribe in one step, so no event falls between them."""
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=SUBSCRIBER_QUEUE)
        self._subs.add(queue)  # subscribed *before* the replay snapshot is taken
        backlog = await self.replay(since, limit)

        async def _gen() -> AsyncIterator[dict[str, Any]]:
            try:
                while True:
                    yield await queue.get()
            finally:
                self._subs.discard(queue)

        return backlog, _gen()

    # -------------------------------------------------------------- sessions
    def _remember(self, raw: Any, *, agent_id: str | None = None) -> WireSession:
        """Remember one **live** row and make sure its binding is right.

        Nothing about the row is persisted: only the adapter-local UI metadata
        (pin/title/model) owns a file, and the ``agent`` mapping is the one fact
        kept for a plain session (so an id can be re-bound if ``agents.json`` is
        lost). The agent stays the authority for every row fact.
        """
        session = raw if isinstance(raw, WireSession) else session_from_wire(raw)
        agent = (
            agent_id or self.bindings.get(session.id) or self.sessions_cache.agent_of(session.id)
        )
        if agent:
            session.agent = agent
            self.bindings.set(session.id, agent)
        self._sessions[session.id] = session
        if agent:
            self.sessions_cache.touch(session.id, agent=agent)
        return session

    def _forget(self, session_id: str) -> None:
        """Drop a session everywhere: live row, UI metadata and routing binding.

        Used for a session the **user** deleted (``DELETE /api/sessions/{id}``),
        not for one an agent merely stopped listing: agent-side deletion leaves
        the pin/rename metadata in place, so the pin comes back if it is listed
        again.
        """
        self._sessions.pop(session_id, None)
        self.sessions_cache.drop(session_id)
        self.bindings.drop(session_id)

    def _forget_live(self, session_id: str) -> None:
        """An **agent-side** deletion: forget the live row, keep UI metadata.

        The pin/rename stays on disk on purpose — the agent is the authority for
        existence, so the row disappears now, but the pin comes back if that
        agent lists the id again. (A *user* delete goes through :meth:`_forget`.)
        """
        self._sessions.pop(session_id, None)

    def _overlay(self, session: WireSession) -> WireSession:
        """Apply the adapter-local UI metadata over an agent's live row."""
        meta = self.sessions_cache.get(session.id)
        if meta is None:
            return session
        if meta.pinned_at is not None:
            try:
                session.pinned_at = _parse_ts(meta.pinned_at)
            except ValueError:  # pragma: no cover - only a hand-edited file
                log.warning(
                    "ignoring unparsable pin instant for %s: %r", session.id, meta.pinned_at
                )
        if meta.title_override:
            session.title = meta.title_override
        if meta.model:
            session.model = meta.model
        if meta.owner_code_id:
            # T845: the guest that created it. The agent's live row never
            # carries this (it is never sent there), so the metadata file is
            # what keeps the T803 visibility rule answering across a restart.
            # T1040: only for a row that can be the session it was recorded for —
            # an id the agent recycled must not hand a previous guest a *new*
            # session. The birth stamp decides; a mismatch fails closed (no
            # owner on the row) and the stale record is dropped.
            if birth_stamp_allows(
                meta.owner_since,
                session.created_at,
                verifiable=self._birth_time_verifiable(session),
            ):
                session.owner_code_id = meta.owner_code_id
            else:
                # The whole row goes with the fact (same cleanup `remote.py` does):
                # a pin/title on the previous incarnation belongs to nothing here.
                self.sessions_cache.drop(session.id)
                session.owner_code_id = None
                log.warning(
                    "not stamping owner on session %s: the live row's created_at "
                    "(%s) predates the owner's birth stamp (%s); the agent reused "
                    "the id for another session, dropping the record",
                    session.id,
                    session.created_at,
                    meta.owner_since,
                )
        return session

    def _birth_time_verifiable(self, session: WireSession) -> bool:
        """False when the owning agent declared its ``created_at`` is derived (T1061).

        An adapter that reports ``sessions.birth_time: false`` derives
        ``created_at`` from ``updatedAt``; comparing it to the birth stamp would
        misread a clock difference as a recycled id. Unknown / absent bit keeps
        the strict comparison (the documented same-clock assumption).
        """
        agent_id = self.bindings.get(session.id) or session.agent
        if not agent_id:
            return True
        try:
            runtime = self.registry.runtime(agent_id)
        except Exception:  # noqa: BLE001 - a missing runtime is not a verdict
            return True
        capabilities = getattr(runtime, "capabilities", None)
        return not (
            isinstance(capabilities, Mapping) and capabilities.get("sessions.birth_time") is False
        )

    async def _metadata_row(self, session_id: str) -> WireSession:
        """The live row a pin/rename applies to: from memory, else from its agent.

        Only a **read** is made when the process has not seen the row yet (a pin
        clicked right after a daemon restart). The rename/pin itself never
        leaves the adapter: it is UI metadata, not the agent's store.
        """
        row = self._sessions.get(session_id)
        if row is not None:
            return row
        async with self._use(session_id) as runtime:
            fresh = await runtime.get_session(session_id)
            return self._remember(fresh, agent_id=runtime.agent_id)

    def _cached_owner(self, session_id: str) -> str | None:
        """The agent the adapter's UI metadata (or last live row) names.

        A ``agent`` entry was stamped by the router the moment the owning agent
        claimed the session, so it is a recorded routing fact — not a guess like
        "whichever profile is default now". It is consulted only when
        ``agents.json`` has **no** binding for the id (a map lost, truncated or
        written by a daemon that died between the two files).

        A binding always wins (it is the promise the last successful route made),
        and an agent that is no longer configured is **not** invented: the call
        stays a miss.
        """
        owner = self.sessions_cache.agent_of(session_id)
        if owner is None:
            cached = self._sessions.get(session_id)
            owner = cached.agent if cached is not None else None
        if not isinstance(owner, str) or not owner:
            return None
        try:
            self.registry.spec(owner)
        except UnknownAgent:
            return None
        log.info(
            "re-binding %s to %s from the session metadata (no agent binding)",
            session_id,
            owner,
        )
        self.bindings.set(session_id, owner)
        return owner

    def _claim(self, raw: Any, *, agent_id: str | None) -> WireSession | None:
        """Remember a row only if its id is not already another agent's session.

        Session ids are the agents' own (`ses_…`); two agents *could* mint the
        same one (a fixture, a resumed snapshot, a careless implementation).
        Mis-routing a prompt is worse than hiding a row, so the first binding
        wins and the collision is logged instead of silently rebinding.
        """
        session = raw if isinstance(raw, WireSession) else session_from_wire(raw)
        owner = self.bindings.get(session.id)
        if agent_id and owner and owner != agent_id:
            log.warning(
                "agent %s offered session %s, already bound to %s: keeping the first",
                agent_id,
                session.id,
                owner,
            )
            return None
        return self._remember(session, agent_id=agent_id)

    @contextlib.asynccontextmanager
    async def _use(self, session_id: str) -> AsyncIterator[RemoteRuntime]:
        """The runtime that owns *session_id*, acquired for the duration of a call.

        A bound-but-reaped agent is started again here: the binding is the
        promise that this session belongs to it, so a cold start is correct and
        a fallback to some other agent is not.

        An **unbound** session is the one exception, and only when a core profile
        is configured: sessions that predate the multi-agent switch (or were
        created outside the router) have no binding, but their history lives in
        the built-in runtime, so binding them to *that* profile is a fact
        recovery, not a guess. Without a core profile the old rule stands and an
        unknown session is a miss (→ 404).

        The exception is narrower than "unbound ⇒ core": the built-in runtime is
        asked whether it **owns** the id before anything is persisted. A miss
        (no row, or a row the core store only *mirrors* from another agent, e.g.
        a legacy ``oc_ses_*`` import) is a miss for every agent and stays a 404 —
        otherwise a prompt to someone else's session id would land in core and
        corrupt that history. Writing an agent's prompt into a session it does
        not own is exactly the bug this guard exists to stop.
        """
        agent_id = self.bindings.get(session_id)
        if agent_id is None:
            # Not a binding, but the router may still know whose row this is: a
            # session listed from the cache after a restart routes back to the
            # agent that claimed it (never to "whatever is default now").
            agent_id = self._cached_owner(session_id)
        adopted = False
        if agent_id is None:
            core = self.registry.core_spec()
            if core is None:
                raise KeyError(session_id)
            if not await self._core_owns_session(core.id, session_id):
                raise KeyError(session_id)
            agent_id = core.id
            adopted = True
            # Persist only after the core runtime confirmed the id: a binding is
            # a routing promise, and a false one outlives the call that made it.
            self.bindings.set(session_id, agent_id)
        runtime = await self.registry.acquire(agent_id)
        self._ensure_pump(agent_id, runtime)
        try:
            yield runtime
        except LookupError:
            if adopted:
                # The core runtime says "no such session": the id was never a
                # core session, so do not leave a binding that would 404 there
                # forever instead of surfacing the miss.
                self.bindings.drop(session_id)
            raise
        else:
            # A regular successful RPC is proof the agent is usable again: a
            # stale "needs login" badge must not outlive the login it asked for.
            self._clear_auth(agent_id)
        finally:
            self.registry.release(agent_id)

    async def _core_owns_session(self, agent_id: str, session_id: str) -> bool:
        """Does the built-in runtime really own *session_id*?

        ``owns_sessions`` is the precise hook (``CoreAgentRuntime`` answers it,
        and leaves out a row the store merely mirrors from another agent);
        ``get_session`` is the contract-level fallback. A duck-typed core that
        answers neither keeps the pre-guard behaviour: it was handed the id by
        the operator, so trusting it is the only option left.
        """
        runtime = await self.registry.acquire(agent_id)
        # Same rule as every acquire path: subscribe before the first RPC.
        self._ensure_pump(agent_id, runtime)
        try:
            owned = await self._owned_ids(runtime, [session_id])
            if owned is not None:
                return session_id in owned
            get_session = getattr(runtime, "get_session", None)
            if not callable(get_session):
                return True
            try:
                await get_session(session_id)
            except LookupError:
                return False
            return True
        finally:
            self.registry.release(agent_id)

    async def _owned_ids(self, runtime: RemoteRuntime, session_ids: list[str]) -> set[str] | None:
        """The subset of *session_ids* the runtime's own store originated.

        ``None`` means "this runtime cannot tell" — the caller then trusts its
        rows, which keeps every stock adapter and every pre-guard daemon working.
        """
        owns = getattr(runtime, "owns_sessions", None)
        if not callable(owns):
            return None
        try:
            return set(await owns(list(session_ids)))
        except LookupError:  # pragma: no cover - a store that cannot answer
            return set()

    async def _live_rows(self, window: int) -> tuple[dict[str, WireSession], set[str]]:
        """Agent-owned rows of the agents that are **up** right now.

        The agent is the only authority for existence and for every row fact; an
        agent that is not running simply contributes no rows (its sessions are
        absent from the list, never resurrected from a snapshot). ``listed`` is
        the set of agents that answered, so a caller can ask one of them for a
        single pinned row it did not fit into the window.
        """
        size = max(int(window), 1)
        rows: dict[str, WireSession] = {}
        listed: set[str] = set()
        for agent_id in self.registry.running():
            try:
                runtime = self.registry.runtime(agent_id)
                live = await runtime.list_sessions(size)
            except Exception as exc:  # one broken agent must not blind the list
                log.warning("agent %s did not list sessions: %s", agent_id, exc)
                continue
            listed.add(agent_id)
            # A row another agent's conversation was *imported* under (core
            # keeps `oc_*` copies of opencode sessions) is not this agent's own
            # session: listing it would bind it to core and hand it back as a
            # core session — the very mis-routing the adoption guard stops.
            owned = await self._owned_ids(runtime, [session.id for session in live])
            for session in live:
                if owned is not None and session.id not in owned:
                    continue
                claimed = self._claim(session, agent_id=agent_id)
                if claimed is not None:
                    rows[claimed.id] = self._overlay(claimed)
        return rows, listed

    # ----------------------------------------------------- paged agent reads
    @staticmethod
    def _as_session(raw: Any) -> WireSession:
        return raw if isinstance(raw, WireSession) else session_from_wire(raw)

    def _running_runtime(self, agent_id: str) -> RemoteRuntime | None:
        """The live runtime for an explicit agent read, or ``None``.

        Listing never cold-starts an agent; the service's explicit `?agent=`
        door (`ensure_agent`) is what wakes a sleeping profile first.
        """
        try:
            if agent_id not in self.registry.running():
                return None
            return self.registry.runtime(agent_id)
        except Exception as exc:  # noqa: BLE001 - an absent agent is an empty page
            log.warning("agent %s is not available for an explicit list: %s", agent_id, exc)
            return None

    def _pinned_candidate_ids(self) -> set[str]:
        """Ids the first ``_PINNED_LIMIT`` pins would lift out of `items`."""
        return {meta.id for meta in self.sessions_cache.pinned(_PINNED_LIMIT)}

    async def _eligible_rows(
        self,
        runtime: RemoteRuntime,
        agent_id: str,
        raws: Sequence[Any],
        *,
        exclude_pinned: set[str] | None = None,
    ) -> list[WireSession]:
        """Rows this agent may show as its own, claimed and UI-overlaid.

        Same three rules as :meth:`_live_rows` (ownership, first-binding-wins,
        UI metadata), plus the §32 pin exclusion so a pinned row is never also
        in `items`.
        """
        sessions = [self._as_session(raw) for raw in raws]
        if not sessions:
            return []
        owned = await self._owned_ids(runtime, [session.id for session in sessions])
        out: list[WireSession] = []
        for session in sessions:
            if owned is not None and session.id not in owned:
                continue
            claimed = self._claim(session, agent_id=agent_id)
            if claimed is None:
                continue
            if exclude_pinned is not None and claimed.id in exclude_pinned:
                continue
            out.append(self._overlay(claimed))
        return out

    @staticmethod
    async def _call_page(
        hook: Any,
        limit: int,
        before: Any,
        *,
        include_all: bool,
        parent_id: str | None,
        project_id: str | None,
    ) -> tuple[list[Any], bool, Any]:
        """Call a runtime's ``page_sessions`` with only the kwargs it accepts."""
        kwargs: dict[str, Any] = {}
        if can_pass(hook, "include_all"):
            kwargs["include_all"] = include_all
        if can_pass(hook, "parent_id"):
            kwargs["parent_id"] = parent_id
        if can_pass(hook, "project_id"):
            kwargs["project_id"] = project_id
        result = await hook(limit, before, **kwargs)
        if isinstance(result, tuple) and len(result) == 3:
            page, has_more, cursor = result
        else:  # pragma: no cover - malformed hook; treat as a final page
            page, has_more, cursor = result, False, None
        return list(page or []), bool(has_more), cursor

    @staticmethod
    async def _call_list(
        lister: Any,
        limit: int,
        *,
        include_all: bool,
        parent_id: str | None,
    ) -> list[Any]:
        """Call a list-only runtime's ``list_sessions`` with accepted kwargs."""
        kwargs: dict[str, Any] = {}
        if can_pass(lister, "include_all"):
            kwargs["include_all"] = include_all
        if can_pass(lister, "parent_id"):
            kwargs["parent_id"] = parent_id
        rows = await lister(limit, **kwargs)
        return list(rows or [])

    async def _agent_rows_via_hook(
        self,
        agent_id: str,
        runtime: RemoteRuntime,
        hook: Any,
        *,
        target: int,
        limit: int,
        before: Any,
        include_all: bool,
        parent_id: str | None,
        exclude_pinned: set[str],
        boundary: tuple[str, Any] | None,
    ) -> list[WireSession]:
        """Up to *target* eligible rows from a keyset-capable agent, newest first."""
        eligible: list[WireSession] = []
        seen: set[str] = set()
        cursor_in = _loose_hook_before(before, boundary)
        rounds = 0
        while True:
            page, more, raw_cursor = await self._call_page(
                hook,
                limit,
                cursor_in,
                include_all=include_all,
                parent_id=parent_id,
                project_id=None,
            )
            normalized = [self._as_session(raw) for raw in page]
            normalized = [row for row in normalized if _passes_before(row, boundary)]
            normalized.sort(key=_session_key, reverse=True)
            fresh = [row for row in normalized if row.id not in seen]
            seen.update(row.id for row in fresh)
            eligible.extend(
                await self._eligible_rows(runtime, agent_id, fresh, exclude_pinned=exclude_pinned)
            )
            if len(eligible) >= target or not more:
                break
            rounds += 1
            if rounds >= _AGENT_PAGE_MAX_ROUNDS:
                break
            last_fetched = normalized[-1] if normalized else None
            next_cursor = (
                raw_cursor
                if _is_cursor_pair(raw_cursor)
                else (_cursor_pair(last_fetched) if last_fetched is not None else None)
            )
            if next_cursor is None or _cursor_eq(next_cursor, cursor_in):
                break
            cursor_in = next_cursor
        eligible.sort(key=_session_key, reverse=True)
        return eligible[:target]

    async def _agent_rows_via_list(
        self,
        agent_id: str,
        runtime: RemoteRuntime,
        lister: Any,
        *,
        target: int,
        initial_limit: int,
        before: Any,
        include_all: bool,
        parent_id: str | None,
        exclude_pinned: set[str],
        boundary: tuple[str, Any] | None,
    ) -> tuple[list[WireSession], bool, WireSession | None]:
        """Up to *target* eligible rows from a list-only agent, newest first.

        A list-only runtime has no cross-call cursor, so a `before` page filters
        its (possibly truncated) list locally and widens the requested window
        until it holds enough older rows or the agent runs out. The boolean
        says the list was provably exhausted (a shorter/oversized reply); the
        last row is the oldest raw candidate seen, for an advancing cursor.
        """
        asked = max(int(initial_limit), 1)
        while True:
            page = await self._call_list(
                lister, asked, include_all=include_all, parent_id=parent_id
            )
            returned = len(page)
            raw = [self._as_session(item) for item in page]
            raw = [row for row in raw if _passes_before(row, boundary)]
            raw.sort(key=_session_key, reverse=True)
            eligible = await self._eligible_rows(
                runtime, agent_id, raw, exclude_pinned=exclude_pinned
            )
            eligible.sort(key=_session_key, reverse=True)
            exhausted = returned != asked
            if len(eligible) >= target or exhausted or asked >= _LIST_SCAN_MAX:
                last_raw = raw[-1] if raw else None
                return eligible[:target], exhausted, last_raw
            asked = min(asked * 2, _LIST_SCAN_MAX)

    async def _single_agent_page(
        self,
        agent_id: str,
        size: int,
        before: Any,
        *,
        include_all: bool,
        parent_id: str | None,
        project_id: str | None = None,
    ) -> tuple[list[WireSession], bool, Any]:
        """One agent's own page: ask that runtime directly, never the union."""
        runtime = self._running_runtime(agent_id)
        if runtime is None:
            return [], False, None
        exclude_pinned = self._pinned_candidate_ids()
        boundary = _boundary_of(before)
        hook = getattr(runtime, "page_sessions", None)
        try:
            if callable(hook):
                return await self._single_agent_page_via_hook(
                    agent_id,
                    runtime,
                    hook,
                    size,
                    before,
                    include_all=include_all,
                    parent_id=parent_id,
                    project_id=project_id,
                    exclude_pinned=exclude_pinned,
                    boundary=boundary,
                )
            lister = getattr(runtime, "list_sessions", None)
            if not callable(lister):
                return [], False, None
            if parent_id is not None and not can_pass(lister, "parent_id"):
                raise SubagentsUnsupported("the agent cannot list subagents by `parent_id`")
            return await self._single_agent_page_via_list(
                agent_id,
                runtime,
                lister,
                size,
                before,
                include_all=include_all,
                parent_id=parent_id,
                exclude_pinned=exclude_pinned,
                boundary=boundary,
            )
        except SubagentsUnsupported:
            raise
        except Exception as exc:  # one broken agent must not blind an explicit read
            log.warning("agent %s did not list sessions: %s", agent_id, exc)
            return [], False, None

    async def _single_agent_page_via_hook(
        self,
        agent_id: str,
        runtime: RemoteRuntime,
        hook: Any,
        size: int,
        before: Any,
        *,
        include_all: bool,
        parent_id: str | None,
        project_id: str | None,
        exclude_pinned: set[str],
        boundary: tuple[str, Any] | None,
    ) -> tuple[list[WireSession], bool, Any]:
        eligible: list[WireSession] = []
        seen: set[str] = set()
        cursor_in = before
        rounds = 0
        more = False
        raw_cursor: Any = None
        last_fetched: WireSession | None = None
        last_page_oldest: WireSession | None = None
        stalled = False
        while True:
            page, more, raw_cursor = await self._call_page(
                hook,
                size,
                cursor_in,
                include_all=include_all,
                parent_id=parent_id,
                project_id=project_id,
            )
            normalized = [self._as_session(raw) for raw in page]
            normalized = [row for row in normalized if _passes_before(row, boundary)]
            normalized.sort(key=_session_key, reverse=True)
            if normalized:
                last_fetched = normalized[-1]
                last_page_oldest = normalized[-1]
            fresh = [row for row in normalized if row.id not in seen]
            seen.update(row.id for row in fresh)
            eligible.extend(
                await self._eligible_rows(runtime, agent_id, fresh, exclude_pinned=exclude_pinned)
            )
            if len(eligible) >= size or not more:
                break
            rounds += 1
            if rounds >= _AGENT_PAGE_MAX_ROUNDS:
                break
            next_cursor = (
                raw_cursor
                if _is_cursor_pair(raw_cursor)
                else (_cursor_pair(last_fetched) if last_fetched is not None else None)
            )
            if next_cursor is None or _cursor_eq(next_cursor, cursor_in):
                stalled = True
                break
            cursor_in = next_cursor
        eligible.sort(key=_session_key, reverse=True)
        if len(eligible) > size:
            items = eligible[:size]
            return items, True, _cursor_pair(items[-1])
        if more and not stalled:
            items = eligible
            if _same_row(raw_cursor, last_page_oldest) and _is_cursor_pair(raw_cursor):
                cursor = raw_cursor
            elif last_fetched is not None:
                cursor = _cursor_pair(last_fetched)
            elif items:
                cursor = _cursor_pair(items[-1])
            else:
                cursor = None
            if cursor is None:
                return items, False, None
            return items, True, cursor
        return eligible, False, None

    async def _single_agent_page_via_list(
        self,
        agent_id: str,
        runtime: RemoteRuntime,
        lister: Any,
        size: int,
        before: Any,
        *,
        include_all: bool,
        parent_id: str | None,
        exclude_pinned: set[str],
        boundary: tuple[str, Any] | None,
    ) -> tuple[list[WireSession], bool, Any]:
        target = size + 1
        initial = min(max(target + len(exclude_pinned), 1), _LIST_SCAN_MAX)
        eligible, exhausted, last_raw = await self._agent_rows_via_list(
            agent_id,
            runtime,
            lister,
            target=target,
            initial_limit=initial,
            before=before,
            include_all=include_all,
            parent_id=parent_id,
            exclude_pinned=exclude_pinned,
            boundary=boundary,
        )
        if len(eligible) > size:
            items = eligible[:size]
            return items, True, _cursor_pair(items[-1])
        items = eligible
        if exhausted:
            return items, False, None
        # Truncated at the scan cap with a short page: advance past the last
        # raw row consumed so a later request can continue (never replay).
        if last_raw is not None:
            return items, True, _cursor_pair(last_raw)
        if items:
            return items, True, _cursor_pair(items[-1])
        return items, False, None

    async def _union_page(
        self,
        size: int,
        before: Any,
        *,
        include_all: bool,
        parent_id: str | None,
    ) -> tuple[list[WireSession], bool, Any]:
        """One keyset page of the union across the agents that are up.

        Each agent is asked for its own newest `size + 1` eligible rows (plus
        room for the pinned block), then the windows are merged on the total
        order ``updated_at DESC, id DESC``. A row past rank `size + 1` inside
        one agent cannot be in the global top `size + 1`, so per-agent windows
        are exact; `before` is forwarded as the runtime's own cursor when it has
        one, or applied locally to its list when it does not.
        """
        boundary = _boundary_of(before)
        exclude_pinned = self._pinned_candidate_ids()
        pin_allowance = len(exclude_pinned)
        want = size + 1
        raw_limit = want + pin_allowance
        merged: dict[str, WireSession] = {}
        listed: set[str] = set()
        for agent_id in list(self.registry.running()):
            try:
                runtime = self.registry.runtime(agent_id)
                hook = getattr(runtime, "page_sessions", None)
                if callable(hook):
                    rows = await self._agent_rows_via_hook(
                        agent_id,
                        runtime,
                        hook,
                        target=want,
                        limit=raw_limit,
                        before=before,
                        include_all=include_all,
                        parent_id=parent_id,
                        exclude_pinned=exclude_pinned,
                        boundary=boundary,
                    )
                else:
                    lister = getattr(runtime, "list_sessions", None)
                    if not callable(lister):
                        listed.add(agent_id)
                        continue
                    rows, _exhausted, _last_raw = await self._agent_rows_via_list(
                        agent_id,
                        runtime,
                        lister,
                        target=want,
                        initial_limit=raw_limit,
                        before=before,
                        include_all=include_all,
                        parent_id=parent_id,
                        exclude_pinned=exclude_pinned,
                        boundary=boundary,
                    )
            except Exception as exc:  # one broken agent must not blind the list
                log.warning("agent %s did not list sessions: %s", agent_id, exc)
                continue
            listed.add(agent_id)
            for row in rows:
                merged[row.id] = row
        ordered = sorted(merged.values(), key=_session_key, reverse=True)
        rows_by_id = {row.id: row for row in ordered}
        pinned = await self._pins_from(rows_by_id, listed, _PINNED_LIMIT)
        pinned_ids = {row.id for row in pinned}
        eligible = [row for row in ordered if row.id not in pinned_ids]
        page = eligible[:size]
        has_more = len(eligible) > size
        next_cursor = _cursor_pair(page[-1]) if has_more and page else None
        return page, has_more, next_cursor

    async def _fetch_pinned_row(self, session_id: str, listed: set[str]) -> WireSession | None:
        """A pinned row that fell outside the list window, read from its agent.

        Only asked when that agent answered this listing, so a broken agent
        still yields no rows. A ``get_session`` miss means the agent no longer
        has the session: the pin metadata stays on disk, the row does not show.
        """
        owner = self.bindings.get(session_id) or self.sessions_cache.agent_of(session_id)
        if owner is None or owner not in listed:
            return None
        try:
            runtime = self.registry.runtime(owner)
        except Exception:  # noqa: BLE001 - reaped between the list and this read
            return None
        try:
            raw = await runtime.get_session(session_id)
        except Exception:  # noqa: BLE001 - deleted / unreadable ⇒ no row
            return None
        claimed = self._claim(raw, agent_id=owner)
        return self._overlay(claimed) if claimed is not None else None

    async def _pins_from(
        self, rows: Mapping[str, WireSession], listed: set[str], limit: int
    ) -> list[WireSession]:
        """Contract §32 block: cached pins **∩** rows the agents currently report."""
        size = max(int(limit), 1)
        pins: dict[str, WireSession] = {}
        for meta in self.sessions_cache.pinned(size):
            row = rows.get(meta.id)
            if row is None:
                row = await self._fetch_pinned_row(meta.id, listed)
            if row is None or row.pinned_at is None:
                continue
            pins[meta.id] = row
        ordered = sorted(pins.values(), key=lambda row: row.pinned_at, reverse=True)
        return ordered[:size]

    async def list_sessions(self, limit: int = 50) -> list[WireSession]:
        """Union over the agents that are up, overlaid with adapter UI metadata.

        Rows come **only** from the live agents. The local file keeps a pin, a
        user rename and a session-level model choice (see
        :mod:`nini_adapter.session_cache`), never the row itself: an agent that
        is down contributes no sessions, because a stale snapshot pretending its
        history still exists is exactly what this mode removes.

        The list obeys *limit* and the total order ``updated_at DESC, id DESC``
        (the same order the paged read uses): each agent contributes at most its
        newest rows and the merged result is truncated to *limit*, never the
        whole union.
        """
        size = max(int(limit), 1)
        rows, _has_more, _cursor = await self._union_page(
            size, None, include_all=False, parent_id=None
        )
        return rows

    async def list_pinned_sessions(
        self,
        limit: int = 50,
        *,
        project_id: str | None = None,
        agent_id: str | None = None,
    ) -> list[WireSession]:
        """Contract §32: cached pins intersected with the live list.

        Pins and renames are **adapter-local UI metadata** (the agent neither
        knows nor is told), so the block is derived from the metadata file, not
        from the agents' stores. A pin on a session the agent no longer lists
        disappears from the block with it; the metadata row stays, so the pin
        returns the moment the agent lists the id again.

        ``project_id`` narrows the block to one project, which only the core
        profile can answer: a project is a core concept and an ACP session
        belongs to none. ``agent_id`` narrows it to one agent's live rows without
        listing the other agents (the explicit `?agent=` read).
        """
        size = max(int(limit), 1)
        if project_id is not None:
            pins = await self._project_pins(size, project_id)
            if agent_id is not None:
                pins = [row for row in pins if row.agent == agent_id]
            return pins
        if agent_id is not None:
            return await self._agent_pins(size, agent_id)
        rows, listed = await self._live_rows(max(size, _PINNED_LIMIT))
        return await self._pins_from(rows, listed, size)

    async def _agent_pins(self, size: int, agent_id: str) -> list[WireSession]:
        """One agent's pin block: cached pins ∩ that agent's live rows only."""
        runtime = self._running_runtime(agent_id)
        if runtime is None:
            return []
        window = max(int(size), _PINNED_LIMIT)
        try:
            live = await runtime.list_sessions(window)
        except Exception as exc:  # noqa: BLE001 - an absent agent yields no rows
            log.warning("agent %s did not list sessions: %s", agent_id, exc)
            return []
        rows = await self._eligible_rows(runtime, agent_id, live)
        return await self._pins_from({row.id: row for row in rows}, {agent_id}, size)

    async def _project_pins(self, size: int, project_id: str) -> list[WireSession]:
        """One project's pin block: cached pins ∩ the core profile's live rows.

        A project is a core concept (an ACP session belongs to none), so an
        external agent's rows are never mixed into a project view. Rows the core
        store merely *mirrors* from another agent are dropped for the same
        reason :meth:`list_sessions` drops them.
        """
        acquired = await self._core_runtime()
        if acquired is None:
            return []
        agent_id, runtime = acquired
        try:
            window = max(int(size), _PINNED_LIMIT)
            hook = getattr(runtime, "page_sessions", None)
            if callable(hook):
                page, _has_more, _cursor = await hook(
                    window,
                    None,
                    include_all=False,
                    parent_id=None,
                    project_id=project_id,
                )
            else:  # pragma: no cover - core always has `page_sessions`
                page = await runtime.list_sessions(window)
            owned = await self._owned_ids(runtime, [session.id for session in page])
            rows: dict[str, WireSession] = {}
            for session in page:
                if owned is not None and session.id not in owned:
                    continue
                claimed = self._claim(session, agent_id=agent_id)
                if claimed is not None:
                    rows[claimed.id] = self._overlay(claimed)
            return await self._pins_from(rows, {agent_id}, size)
        finally:
            self.registry.release(agent_id)

    # -------------------------------------------- projects (core-only concept)
    def echo_supported(self) -> bool:
        """True when this daemon can file a session into the shared echo bucket.

        The bucket is a row in the daemon's own store (T803's guest rule reads
        `sessions.project_id == "echo"` from storage), so the answer is exactly
        "is a ``transport = "core"`` profile configured". This is the router's
        own statement of the one capability `nini_service.echo_area.echo_host`
        asks about — the service never re-derives it from `registry` internals,
        and :meth:`create_session` refuses (:class:`EchoUnsupported`) when
        somebody files echo anyway.

        A pure-adapter daemon (no core profile) answers ``False``: it owns no
        store, so a "visitor area" there could only ever be a plain session of
        an external agent — invisible to guests, i.e. the bug T833 fixed.
        """
        return self.registry.core_spec() is not None

    def projects_supported(self) -> bool:
        """True when the daemon's core profile can answer the project API.

        Phase B ("project → many sessions") is a **core** feature: the
        `projects` table and the `sessions.project_id` column live in the
        built-in runtime, and an ACP session never belongs to a project. So the
        bit is answered from the core profile that is **connected** — ``start()``
        warms it via :meth:`_warm_core` even when the default agent is external —
        and never guessed for a cold profile. Without a core profile, or with one
        that predates the project API, the answer is ``False`` so a client keeps
        the flat list instead of rendering an always-empty project column.
        """
        core = self.registry.core_spec()
        if core is None or core.id not in self.registry.running():
            return False
        try:
            runtime = self.registry.runtime(core.id)
        except Exception:  # noqa: BLE001 - reaped between list and lookup
            return False
        return callable(getattr(runtime, "list_projects", None))

    async def list_projects(self) -> list[dict[str, Any]]:
        """Every project row plus its root-session count, from the core profile.

        Delegated as a block: the router has no project store of its own, and an
        external agent's sessions are not filed anywhere. A daemon without a
        core profile answers ``[]`` — the same shape as an empty table — never
        a 501: "this machine has no projects" is a normal state, and
        :meth:`projects_supported` is what tells a client whether to draw the
        switcher at all.

        A broken core is logged and reported as ``[]`` for the same reason a
        degraded adapter is: a read model must not 500 the project column.
        """
        acquired = await self._core_runtime()
        if acquired is None:
            return []
        agent_id, runtime = acquired
        try:
            hook = getattr(runtime, "list_projects", None)
            if not callable(hook):
                return []
            return [dict(item) for item in await hook()]
        except Exception as exc:  # noqa: BLE001 - a read model must not 500 the list
            log.warning("core profile %s did not list projects: %s", agent_id, exc)
            return []
        finally:
            self.registry.release(agent_id)

    async def get_project(self, identifier: str) -> dict[str, Any] | None:
        """Resolve an id-or-path to a project row through the core profile.

        ``None`` means "no such project" (→ ``404 project_not_found``) and is
        the core runtime's own answer — the router does not swallow a miss into
        an empty row, which a client would read as a project with no fields.
        The core runtime's errors are propagated verbatim for the same reason.
        """
        acquired = await self._core_runtime()
        if acquired is None:
            return None
        agent_id, runtime = acquired
        try:
            hook = getattr(runtime, "get_project", None)
            if not callable(hook):
                return None
            row = await hook(identifier)
            if not isinstance(row, Mapping) or not row.get("id"):
                return None
            return dict(row)
        finally:
            self.registry.release(agent_id)

    async def ensure_agent(self, agent_id: str) -> None:
        """Start *agent_id* before an explicit ``?agent=`` read lists it.

        The merged list only shows agents that are **up** (the agent owns its
        rows, so a sleeping agent contributes nothing). A client that filters by
        one agent is asking for *that* agent, not for whatever happens to be
        running — without this, the first `?agent=opencode` after a restart
        answers an empty page and the sidebar looks like the history vanished.
        """
        if agent_id in self.registry.running():
            return
        runtime: RemoteRuntime | None = None
        try:
            runtime = await self.registry.acquire(agent_id)
            self._ensure_pump(runtime.agent_id, runtime)
        except Exception as exc:  # noqa: BLE001 - a broken agent is an empty list
            log.warning("agent %s did not start for an explicit list: %s", agent_id, exc)
        finally:
            if runtime is not None:
                # Warmed, not held: idle reaping keeps working.
                self.registry.release(runtime.agent_id)

    async def page_sessions(
        self,
        limit: int = 50,
        before: Any = None,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
        project_id: str | None = None,
        agent_id: str | None = None,
    ) -> tuple[list[WireSession], bool, Any]:
        """One page of sessions, with keyset paging over every shape.

        * ``project_id`` given → **only** the core profile is asked, because a
          project belongs to the core store and an ACP session belongs to none.
          Mixing the union into a project view would show sessions the project
          never held. ``has_more`` / the cursor are core's own, so they resume
          inside the filter. An explicit ``agent_id`` narrows the same rows to
          that profile (an intersection, like the REST filter).
        * ``agent_id`` given (without a project) → that agent's runtime is asked
          directly: its own ``page_sessions(limit, before, …)`` when it has one,
          else its ``list_sessions`` filtered and trimmed with an honest
          ``has_more`` / cursor. The other agents are never listed, so an
          explicit filter does not pay for their stores.
        * neither filter → the union across the live agents is paged on the
          total order ``updated_at DESC, id DESC``: each agent contributes its
          newest rows, the merge is cut to *limit*, and ``next_cursor`` is the
          raw ``(updated_at, id)`` pair the service encodes as ``next_before``.
          A ``before`` cursor is forwarded to agents that can page and applied
          locally to agents that only list; the legacy ``datetime`` form is
          accepted the same way.
        * a ``parent_id`` filter on the union stays the typed 501 it always
          was: the union has no per-agent subagent tree.
        """
        size = max(int(limit), 1)
        if project_id is not None:
            acquired = await self._core_runtime()
            if acquired is None:
                return [], False, None
            core_id, runtime = acquired
            try:
                hook = getattr(runtime, "page_sessions", None)
                if not callable(hook):
                    return [], False, None
                page, has_more, cursor = await self._call_page(
                    hook,
                    size,
                    before,
                    include_all=include_all,
                    parent_id=parent_id,
                    project_id=project_id,
                )
                # A core row may only *mirror* another agent's conversation (the
                # opencode importer writes `oc_*` copies). Claiming one would
                # bind it to core and mis-route its prompts, so it is hidden
                # here exactly like `list_sessions` hides it. This is only a
                # safety net now: the core store already restricts a project
                # page to `source IS NULL` rows, so `has_more`/`limit+1` were
                # computed on the very set returned and nothing is dropped here
                # (a drop-after-page is what used to leave a page short).
                owned = await self._owned_ids(runtime, [session.id for session in page])
                tagged: list[WireSession] = []
                for session in page:
                    if owned is not None and session.id not in owned:
                        continue
                    claimed = self._claim(session, agent_id=core_id)
                    row = self._overlay(claimed if claimed is not None else session)
                    if agent_id is not None and row.agent != agent_id:
                        continue
                    tagged.append(row)
                return tagged, has_more, cursor
            finally:
                self.registry.release(core_id)
        if agent_id is not None:
            return await self._single_agent_page(
                agent_id,
                size,
                before,
                include_all=include_all,
                parent_id=parent_id,
            )
        if parent_id is not None:
            raise SubagentsUnsupported(
                "the multi-agent router cannot list subagents by `parent_id` "
                "(the union has no per-agent subagent tree)"
            )
        return await self._union_page(size, before, include_all=include_all, parent_id=parent_id)

    # ------------------------------------------------- agent history (optional)
    def history_supported(self) -> bool:
        """True when at least one agent behind the router can browse its own sessions.

        Capabilities only exist after a handshake, and listing must never
        cold-start every configured agent, so this answers from the agents that
        are up. ``start()`` warms the default profile, which is enough for
        ``/api/info`` to tell the truth on a normally configured daemon.

        ADR-0006 (`7a376c6`): an external profile that is merely cold-started
        cannot be probed, but the UI needs the entry before the first call, so it
        gets the benefit of the doubt. That guess is the *last* word, not the
        first: a connected external agent that answered "no ``sessions.remote``"
        is a **known negative** and must not be overruled by "some profile that
        never answered might". That inversion is how ``/api/info`` used to
        advertise a history tab that answered 501 the moment it was clicked.

        A core profile never counts as that negative: it cannot serve
        ``sessions.remote`` by construction, so its "no" says nothing about the
        external agents, and letting it veto the guess would hide the entry until
        someone happens to use the external agent once.
        """
        known_negative = False
        for agent_id in self.registry.running():
            try:
                runtime = self.registry.runtime(agent_id)
                capabilities = getattr(runtime, "capabilities", None) or {}
                transport = self.registry.spec(agent_id).transport
            except Exception:  # noqa: BLE001 - a capability probe must not raise
                continue
            if capabilities.get("sessions.remote"):
                return True
            if transport != "core":
                # Connected, external, and it did not declare the bit: a real answer.
                known_negative = True
        if known_negative:
            return False
        # Nothing external has answered yet (nothing is up, or only the in-process
        # core is): advertise for any configured external profile.
        return any(spec.transport != "core" for spec in self.registry.specs)

    def delivery_supported(self) -> bool:
        """True when at least one agent behind the router can take §36 ``delivery``.

        Answered from the agents that are **up**, exactly like
        :meth:`history_supported` answers about history — and with the same
        inversion rule: a connected agent that says "no" is a **known negative**
        and must never be overruled by a cold profile that has not answered yet.

        A running core that supports steer is the usual "yes" (it is the daemon's
        default profile, warmed by ``start()``). An external agent counts by its
        own declaration: the handshake bit when it sent one, otherwise its
        ``prompt`` signature and its own switch. With nothing up, or nothing
        supporting it, the answer is ``False`` — no cold-start guess, because a
        bit that turns on for an agent nobody has probed is the same lie as
        advertising a history tab that 501s.

        The bit means "**at least one** agent can be steered", not "every
        session can": a session routed to an agent without §36 answers
        ``409 delivery_unsupported`` (contract §36), which is why the client
        must handle that code per session instead of trusting the global bit.
        """
        for agent_id in self.registry.running():
            try:
                runtime = self.registry.runtime(agent_id)
            except Exception:  # noqa: BLE001 - reaped between list and lookup
                continue
            if _accepts_delivery(runtime):
                return True
        return False

    def model_supported(self) -> bool:
        """True when at least one agent behind the router can switch a session's model.

        Contract §35.5 in a multi-agent daemon. Answered from the agents that are
        **up**, exactly like :meth:`delivery_supported` — and with the same rule:
        a connected agent that does not expose ``set_session_model`` is a known
        negative for *its own* sessions, and a cold profile that has never
        answered is not advertised (no cold-start guess; that bit would be the
        same lie as a history tab that 501s when clicked).

        The core profile is the usual "yes": `CoreAgentRuntime` delegates to the
        engine's own ``set_session_model``, and ``start()`` warms a configured core
        even when it is not the default (see :meth:`_warm_core`), so a daemon whose
        default is the ACP agent still advertises the bit for its core sessions.

        As with steer, the bit means "**at least one** agent can switch", not
        "every session can": a session routed to an agent without the hook answers
        ``501 model_switch_unsupported`` per session, which is why the client must
        handle that code instead of trusting the global bit.
        """
        for agent_id in self.registry.running():
            try:
                runtime = self.registry.runtime(agent_id)
            except Exception:  # noqa: BLE001 - reaped between list and lookup
                continue
            if callable(getattr(runtime, "set_session_model", None)):
                return True
        return False

    # -------------------------------------------- runtime feature bits (§29/33/34)
    def turn_events_supported(self) -> bool:
        """True when a **connected** agent publishes contract §29 turn events.

        ``turn.events`` is a runtime feature, not a daemon one: core lists it in
        its handshake, and an adapter forwards it only once it implements §29.
        The router used to drop these bits on the floor — ``/api/info`` looked at
        the router's own ``info()`` payload, which is core's, so a multi-agent
        daemon advertised no turn events at all even when its core published
        them. Answered from the agents that are up, exactly like
        :meth:`delivery_supported`: no cold-start guess, and ``start()`` warms a
        configured core (see :meth:`_warm_core`), which is where the bit comes
        from in the default configuration.
        """
        return self._any_agent_declares("turn.events")

    def turn_checkpoint_supported(self) -> bool:
        """True when a **connected** agent emits contract §34 ``turn.checkpoint``.

        Same rule as :meth:`turn_events_supported`: the bit is read from the
        live agents' own declarations, never guessed for a cold profile.
        """
        return self._any_agent_declares("turn.checkpoint")

    def subagents_supported(self) -> bool:
        """True when a **connected** agent can answer the read-only §33 reads.

        core implements ``subagent_summary``/``subagent_summaries`` (its wrapper
        exposes them), so the built-in profile is the usual "yes"; an adapter
        proxy only binds those two methods after it declared
        ``sessions.subagents``. No cold-start guess — with nothing up, the answer
        is ``False`` so a client does not render a children panel that 501s.
        """
        for agent_id in self.registry.running():
            try:
                runtime = self.registry.runtime(agent_id)
            except Exception:  # noqa: BLE001 - reaped between list and lookup
                continue
            if callable(getattr(runtime, "subagent_summaries", None)):
                return True
            if _declares(runtime, "sessions.subagents"):
                return True
        return False

    def compact_supported(self) -> bool:
        """True when a **connected** agent can compact its own context.

        Probed like :meth:`console_log_supported`: only a core profile exposes
        ``compact`` (the engine owns the stored transcript). An ACP bridge keeps
        its context on its own side, so it must neither advertise the bit nor be
        asked — the per-session refusal stays possible even when the bit is on.
        """
        for agent_id in self.registry.running():
            try:
                runtime = self.registry.runtime(agent_id)
            except Exception:  # noqa: BLE001 - reaped between list and lookup
                continue
            if callable(getattr(runtime, "compact", None)):
                return True
        return False

    def console_log_supported(self) -> bool:
        """True when a **connected** agent can answer `/consolelog` reads.

        A core profile exposes ``console_log``/``console_log_page``; an adapter
        proxy binds ``console_log_page`` only after declaring ``console.log``
        (T1375: opencode's sqlite mirror), and an agent may state the bit
        without a visible hook. An ACP bridge / stock adapter declares none, so
        it must not make the daemon advertise a window that would answer 501.
        No cold-start guess — with nothing up the answer is ``False``.
        """
        for agent_id in self.registry.running():
            try:
                runtime = self.registry.runtime(agent_id)
            except Exception:  # noqa: BLE001 - reaped between list and lookup
                continue
            if callable(getattr(runtime, "console_log", None)):
                return True
            if callable(getattr(runtime, "console_log_page", None)):
                return True
            if _declares(runtime, "console.log"):
                return True
        return False

    def _any_agent_declares(self, bit: str) -> bool:
        """True when at least one connected agent's handshake declares *bit*."""
        for agent_id in self.registry.running():
            try:
                runtime = self.registry.runtime(agent_id)
            except Exception:  # noqa: BLE001 - reaped between list and lookup
                continue
            if _declares(runtime, bit):
                return True
        return False

    async def subagent_summaries(self, parent_ids: Sequence[str]) -> dict[str, dict[str, Any]]:
        """Contract §33.1: each parent's aggregate from the agent that owns it.

        Only **bound** parents are answered: the service asks right after the
        list/detail read that bound every row, and guessing a cold agent for an
        unbound id is exactly the mis-route :meth:`_use` refuses. A broken agent
        is logged and skipped — a read model must not fail the whole page.
        """
        grouped: dict[str, list[str]] = {}
        for parent_id in parent_ids:
            key = str(parent_id)
            agent_id = self.bindings.get(key)
            if agent_id is not None:
                grouped.setdefault(agent_id, []).append(key)
        found: dict[str, dict[str, Any]] = {}
        for agent_id, ids in grouped.items():
            try:
                runtime = await self.registry.acquire(agent_id)
            except Exception as exc:  # noqa: BLE001 - one agent must not blind the page
                log.warning("agent %s did not start for subagent summaries: %s", agent_id, exc)
                continue
            # Subscribe before the first RPC (same rule as `create_session`).
            self._ensure_pump(agent_id, runtime)
            try:
                hook = getattr(runtime, "subagent_summaries", None)
                if callable(hook):
                    batch = await hook(ids)
                    found.update(batch)
                    for summary in batch.values():
                        self._bind_children(agent_id, summary)
            except Exception as exc:  # noqa: BLE001 - a read model must not fail the page
                log.warning("agent %s did not summarize subagents: %s", agent_id, exc)
            finally:
                self.registry.release(agent_id)
        return found

    def _bind_children(self, agent_id: str, summary: Any) -> None:
        """Bind every direct child id in a §33 aggregate to the parent's agent.

        T1376: opencode returns child sessions that are not in the root list (so
        no earlier list bound them). Without this binding, ``POST
        /api/sessions/{child}/abort`` and ``GET …/{child}/snapshot`` (the panel's
        read-only transcript) would 404 in ``_use`` — the child belongs to the
        same agent that just reported it. An existing binding always wins (the
        same first-binding rule as :meth:`_claim`).
        """
        if not isinstance(summary, Mapping):
            return
        children = summary.get("children")
        if not isinstance(children, list):
            return
        for child in children:
            if not isinstance(child, Mapping):
                continue
            child_id = child.get("id")
            if not isinstance(child_id, str) or not child_id:
                continue
            if self.bindings.get(child_id) is None:
                self.bindings.set(child_id, agent_id)

    async def subagent_summary(self, parent_id: str) -> dict[str, Any]:
        """One parent's §33 aggregate, asked from the agent that owns it.

        Routed through :meth:`_use` (not a bare binding lookup): the children
        route already 404'd through the router, so the id is known and an
        unbound pre-switch row is adopted by core exactly like every other
        per-session call. An owner without the hook is refused with
        :class:`SubagentsUnsupported` (→ 501), never an empty aggregate that a
        client would read as "this parent has no children".
        """
        async with self._use(parent_id) as runtime:
            hook = getattr(runtime, "subagent_summary", None)
            if not callable(hook):
                raise SubagentsUnsupported(
                    f"agent {runtime.agent_id!r} cannot list subagents (no `sessions.subagents`)"
                )
            summary = await hook(parent_id)
            if isinstance(summary, Mapping):
                self._bind_children(runtime.agent_id, summary)
                return dict(summary)
            return {}

    def session_jobs_supported(self) -> bool:
        """T1376: True when a connected agent can list/cancel its own bg jobs.

        Same rule as :meth:`subagents_supported`: answered from the agents that
        are **up**, never from a cold profile. A core profile serves daemon shell
        jobs (``shell.background``) rather than this per-agent hook, so it does
        not count here; opencode declares ``sessions.jobs`` and overrides both
        hooks, which is what makes `/api/info` advertise the bit honestly.
        """
        for agent_id in self.registry.running():
            try:
                runtime = self.registry.runtime(agent_id)
            except Exception:  # noqa: BLE001 - reaped between list and lookup
                continue
            if callable(getattr(runtime, "list_session_jobs", None)):
                return True
            if callable(getattr(runtime, "cancel_session_job", None)):
                return True
            if _declares(runtime, "sessions.jobs"):
                return True
        return False

    async def list_session_jobs(self, session_id: str) -> list[dict[str, Any]]:
        """T1376: background jobs owned by *session_id*'s agent.

        Routed through :meth:`_use` so a bound-but-reaped agent is restarted and
        an unknown/unowned session stays a miss. An owner without the hook is
        refused with :class:`SessionJobsUnsupported` (→ 501), never an empty list
        that would read as "this session has no jobs". Each listed job remembers
        its owner so the argument-less ``DELETE /api/shell/jobs/{id}`` can route
        back without guessing.
        """
        async with self._use(session_id) as runtime:
            hook = getattr(runtime, "list_session_jobs", None)
            if not callable(hook):
                raise SessionJobsUnsupported(
                    f"agent {runtime.agent_id!r} cannot list session jobs (no `sessions.jobs`)"
                )
            raw = await hook(session_id)
            rows = [dict(item) for item in raw or () if isinstance(item, Mapping)]
            for row in rows:
                job_id = row.get("job_id") or row.get("id")
                if isinstance(job_id, str) and job_id:
                    self._remember_job_owner(job_id, runtime.agent_id)
            return rows

    def _remember_job_owner(self, job_id: str, agent_id: str) -> None:
        self._job_owners.pop(job_id, None)
        self._job_owners[job_id] = agent_id
        while len(self._job_owners) > 1024:
            self._job_owners.pop(next(iter(self._job_owners)))

    async def cancel_session_job(self, job_id: str) -> dict[str, Any]:
        """T1376: cancel one agent-owned background job (real cancel call).

        The id is agent-owned and `DELETE /api/shell/jobs/{id}` carries no
        session, so the owner learned from the last listing is asked first; any
        other connected agent that declared ``sessions.jobs`` is probed as a
        fallback (an unknown job raises ``KeyError`` and the loop continues).
        No connected hook at all is the typed 501, never a fake success.
        """
        owner = self._job_owners.get(job_id)
        order: list[str] = []
        running = list(self.registry.running())
        if owner is not None and owner in running:
            order.append(owner)
        order.extend(agent_id for agent_id in running if agent_id != owner)
        saw_hook = False
        for agent_id in order:
            try:
                runtime = self.registry.runtime(agent_id)
            except Exception:  # noqa: BLE001 - reaped between list and lookup
                continue
            hook = getattr(runtime, "cancel_session_job", None)
            if not callable(hook):
                continue
            saw_hook = True
            try:
                result = await hook(job_id)
            except (KeyError, NotImplementedError):
                continue
            payload = dict(result) if isinstance(result, Mapping) else {}
            payload.setdefault("ok", True)
            payload.setdefault("job_id", job_id)
            self._job_owners.pop(job_id, None)
            return payload
        if not saw_hook:
            raise SessionJobsUnsupported(
                "no connected agent can cancel session jobs (no `sessions.jobs`)"
            )
        raise KeyError(job_id)

    async def console_log(self, session_id: str, limit: int = 50) -> list[dict[str, Any]]:
        """One session's newest model-call records, from the agent that owns it.

        The ring is a process-local core feature; an ACP bridge has no such hook
        and is refused with :class:`ConsoleLogUnsupported` (→ ``501
        console_log_unsupported``) instead of an ``AttributeError`` 500. Routed
        through :meth:`_use` so a bound-but-reaped core profile is cold-started
        and an unknown id stays a 404.
        """
        async with self._use(session_id) as runtime:
            hook = getattr(runtime, "console_log", None)
            if not callable(hook):
                raise ConsoleLogUnsupported(
                    f"agent {runtime.agent_id!r} keeps no `/consolelog` record (no `console_log`)"
                )
            items = await hook(session_id, limit=limit)
            return [dict(item) for item in items]

    async def console_log_page(
        self, session_id: str, limit: int = 50, before: str | None = None
    ) -> dict[str, Any]:
        """Paged `/consolelog` history from the owning agent (v9 + T1375).

        Same probe as :meth:`console_log`: a core profile keeps the ring and the
        sqlite history; an adapter that declared ``console.log`` (opencode's
        sqlite mirror) exposes ``console_log_page``; an agent with neither gets
        the typed 501. The page shape is forwarded verbatim so the route never
        invents `has_more`/`next_before`.
        """
        async with self._use(session_id) as runtime:
            hook = getattr(runtime, "console_log_page", None)
            if not callable(hook):
                raise ConsoleLogUnsupported(
                    f"agent {runtime.agent_id!r} keeps no `/consolelog` history "
                    "(no `console_log_page`)"
                )
            page = await hook(session_id, limit=limit, before=before)
            return dict(page)

    async def compact(self, session_id: str, keep: int = 6) -> dict[str, Any]:
        """`/compact` on the agent that owns *session_id* (2026-12-08).

        Routed through :meth:`_use` so an unbound pre-switch row is adopted by
        core and an unknown id stays a 404. An owner without the hook is refused
        with :class:`CompactUnsupported` (→ ``501 compact_unsupported``): an ACP
        agent's transcript here is a mirror of context it keeps itself, and
        summarising the mirror would change nothing for the model that reads it.
        """
        async with self._use(session_id) as runtime:
            hook = getattr(runtime, "compact", None)
            if not callable(hook):
                raise CompactUnsupported(
                    f"agent {runtime.agent_id!r} cannot compact its context (no `compact`)"
                )
            return dict(await hook(session_id, keep=keep))

    async def _history_runtime(self, agent_id: str) -> RemoteRuntime:
        """The runtime for *agent_id*, acquired for one history call.

        Deliberately **not** ``_use``: browsing happens before any session (and
        so any binding) exists. An unknown id is a miss — ``KeyError`` → 404 —
        never a silent fallback to the default agent, which would show one
        agent's history under another agent's name.
        """
        try:
            runtime = await self.registry.acquire(agent_id)
        except UnknownAgent:
            raise KeyError(agent_id) from None
        self._ensure_pump(runtime.agent_id, runtime)
        return runtime

    async def remote_sessions(
        self,
        agent_id: str,
        limit: int = 50,
        before: str | None = None,
        cwd: str | None = None,
        scope: str = "workspace",
        include_subagents: bool = False,
    ) -> dict[str, Any]:
        """The agent's own sessions (`sessions.remote`), routed by agent id.

        ``scope`` is ``workspace`` (default: ``cwd``, the daemon workspace) or
        ``all`` (no cwd filtering — the explicit browse-everything opt-in).
        ``include_subagents`` is a debug opt-in forwarded to an agent that hides
        its child sessions. Both are forwarded only to a runtime whose hook
        declares them, so an older agent answers as before instead of raising.
        """
        runtime = await self._history_runtime(agent_id)
        try:
            hook = getattr(runtime, "remote_sessions", None)
            if not callable(hook):
                raise NotImplementedError(
                    f"agent {agent_id!r} cannot list its own sessions (no `sessions.remote`)"
                )
            options: dict[str, Any] = {"before": before, "cwd": cwd}
            if can_pass(hook, "scope"):
                options["scope"] = scope
            if can_pass(hook, "include_subagents"):
                options["include_subagents"] = include_subagents
            return await hook(limit, **options)
        finally:
            self.registry.release(runtime.agent_id)

    async def adopt_session(
        self,
        agent_id: str,
        session_id: str,
        *,
        title: str | None = None,
        cwd: str | None = None,
    ) -> tuple[WireSession, bool]:
        """Bind one of *agent_id*'s sessions and open it — no copy is made.

        In agent mode the agent's own list is the only index, so there is nothing
        to "import": the id already exists, the bridge already lists it, and the
        first read replays its transcript. This call therefore only records the
        routing binding (so the id is addressable through the host) and, when a
        ``title`` was given, stores it as the adapter-local **title override** —
        it never copies messages and never writes a session row locally.

        ``already`` is always ``True``: a session the agent lists has been "ours"
        from the moment the list included it; there is no separate local copy to
        distinguish "first import" from "repeat". The endpoint is kept (and its
        ``/import`` alias) because older clients still call it.
        """
        runtime = await self._history_runtime(agent_id)
        try:
            hook = getattr(runtime, "adopt_session", None)
            if not callable(hook):
                raise NotImplementedError(
                    f"agent {agent_id!r} cannot adopt its own sessions (no `sessions.adopt`)"
                )
            session, _already = await hook(session_id, title=None, cwd=cwd)
            # The binding is the promise that this id routes here: without it the
            # session would 404 on its first messages.list through the host.
            agent = runtime.agent_id or agent_id
            session.agent = agent
            self.bindings.set(session.id, agent)
            if title is not None:
                clean = title.strip()
                if clean:
                    self.sessions_cache.set_title_override(session.id, clean)
            session = self._overlay(session)
            self._sessions[session.id] = session
            return session, True
        finally:
            self.registry.release(runtime.agent_id)

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
        *,
        agent: str | None = None,
        project_marker: str | None = None,
        owner_code_id: str | None = None,
    ) -> WireSession:
        """New session on *agent* (default when omitted), bound before it is returned.

        T833: ``project_marker`` / ``owner_code_id`` are **optional and
        additive**. Every pre-T833 caller passes three positional-ish arguments
        and sees byte-identical behaviour; `nini-service` only forwards a kwarg a
        runtime names (``routes.create_session_on``), so an adapter that never
        heard of them is unaffected too.

        One filing cannot be left to the target agent: the **echo bucket**
        (``project_marker="echo"``, or the ``agent="echo"`` engine id). It is a
        row in the daemon's own store — that is what makes it guest-visible —
        so it is always created on the ``transport = "core"`` profile, whichever
        agent the caller named. With no core profile there is nowhere to file it
        and the call fails loudly (:class:`EchoUnsupported`) instead of writing a
        default-agent row that no guest can see. Dropping the marker here is
        exactly how T828's visitor area used to vanish.
        """
        echo = agent == ECHO_ENGINE or project_marker == ECHO_ENGINE
        if echo:
            core = self.registry.core_spec()
            if core is None:
                raise EchoUnsupported(
                    'this daemon has no `transport = "core"` profile, so it owns no '
                    "store to file the shared visitor (echo) bucket in"
                )
            target = core.id
        else:
            target = agent
        runtime = await self.registry.acquire(target)
        agent_id = runtime.agent_id
        # Subscribe **before** the first RPC: `acquire` runs the handshake, and a
        # WorkBuddy login URL is emitted while `initialize` is still in flight.
        # A `session/new` that then fails with `auth_required` never reaches the
        # post-call `_ensure_pump`, so the event would be lost and `/api/agents`
        # would keep answering `auth: null` exactly when the client needs the URL.
        self._ensure_pump(agent_id, runtime)
        create = runtime.create_session
        kwargs: dict[str, Any] = {"title": title, "cwd": cwd, "model": model}
        if agent == ECHO_ENGINE and can_pass(create, "agent"):
            # The engine marker, not a routing hint: core turns it into
            # `sessions.agent="echo"` + `model=NULL` (a stored question, never a
            # provider call). A named agent is deliberately *not* forwarded —
            # the router is what stamps `Session.agent` (see `_claim`).
            kwargs["agent"] = ECHO_ENGINE
        if project_marker is not None and can_pass(create, "project_marker"):
            kwargs["project_marker"] = project_marker
        elif project_marker is not None:
            # Only the core profile has a bucket to file into. An external agent
            # (ACP bridge / stock adapter proxy) owns its own workspace and has
            # no project store at all, so there is nothing to forward to: the row
            # is that agent's own. Logged, not raised — a guest that picked an
            # explicit agent still gets a session, exactly as before T833.
            log.warning(
                "agent %s cannot file a session under project %r; keeping it as "
                "a plain session of that agent",
                agent_id,
                project_marker,
            )
        if owner_code_id is not None and can_pass(create, "owner_code_id"):
            kwargs["owner_code_id"] = owner_code_id
        try:
            session = await runtime.create_session(**kwargs)
        finally:
            if agent_id is not None:
                self.registry.release(agent_id)
        # Creating a session means the agent answered a real RPC: any pending
        # login it had announced is resolved for this process generation. Only
        # the *success* path clears; a failure must keep the login visible.
        self._clear_auth(agent_id)
        claimed = self._claim(session, agent_id=agent_id)
        result = claimed if claimed is not None else session
        if claimed is not None and self.sessions_cache.owner_of(result.id) is not None:
            # T1040: a *create* is a new session by definition, so an id the
            # metadata file already carries an owner for was **recycled** by the
            # agent (its own cleanup never went through the router, so the fact
            # is stale). Dropping it here is the same rule
            # `RemoteRuntime.create_session` applies; without it the next read
            # would stamp the previous guest onto the new row (fail open).
            log.warning(
                "not stamping owner on session %s: the agent reused an id the "
                "metadata file already had an owner for; dropping the stale record",
                result.id,
            )
            self.sessions_cache.drop(result.id)
            result.owner_code_id = None
        # T845: **who asked** is an adapter-local fact. The agent is never told
        # (the pairing digest is a host credential), the target runtime may not
        # be able to store it (a `RemoteRuntime` keeps it for the process only),
        # and the registry may reap that runtime at any moment — so the router's
        # own metadata file is the one durable home, and the row it returns
        # carries it straight away. Only a row this agent actually claimed is
        # stamped: a collision (another agent's id) is not ours to assign.
        if owner_code_id and claimed is not None:
            # T1040: the recorded fact carries the row's birth instant, so a
            # later read can refuse to apply it to a *different* session on the
            # same (agent-minted, possibly recycled) id.
            self.sessions_cache.set_owner(
                result.id, owner_code_id, since=_instant(result.created_at)
            )
            result.owner_code_id = owner_code_id
        if result.model:
            # A new session's model is part of the adapter-local UI metadata from
            # the start: a restart must not forget the user's choice before the
            # agent re-reports it.
            self.sessions_cache.set_model(result.id, result.model)
        return result

    async def get_session(self, session_id: str) -> WireSession:
        async with self._use(session_id) as runtime:
            fresh = await runtime.get_session(session_id)
            return self._overlay(self._remember(fresh, agent_id=runtime.agent_id))

    async def rename_session(self, session_id: str, title: str) -> WireSession:
        """Rename a session (contract §35). **The agent is never told.**

        A rename is adapter-local UI metadata: it is stored as a
        ``title_override`` and applied over the agent's own title when the row is
        listed. An agent that would not accept ``sessions.rename`` therefore no
        longer makes this a 501 — the rename simply cannot leak into the agent's
        own store (and other clients of that agent keep seeing its title).
        """
        row = await self._metadata_row(session_id)
        clean = (title or "").strip()
        if not 1 <= len(clean) <= _TITLE_MAX:
            raise ValueError(f"title must be 1..{_TITLE_MAX} characters after trimming")
        # The built-in engine *is* the daemon's own store: persist the rename
        # there too, so list / detail / snapshot / a restarted daemon all answer
        # the same title instead of alternating between the agent's old one and
        # this override (用户反馈：改名后有时显示旧名、有时新名). An adapter-local
        # agent keeps the override only — its store stays untouched on purpose.
        with contextlib.suppress(Exception):
            async with self._use(session_id) as runtime:
                if getattr(self.registry.spec(runtime.agent_id), "transport", None) == "core":
                    hook = getattr(runtime, "rename_session", None)
                    if callable(hook):
                        await hook(session_id, clean)
        self.sessions_cache.set_title_override(session_id, clean)
        row.title = clean
        self._sessions[session_id] = row
        return row

    async def update_session(self, session_id: str, **fields: Any) -> WireSession:
        """Apply ``PATCH /api/sessions/{id}``'s optional fields (R2).

        Two different ownerships, deliberately split:

        * ``cwd`` is a core-store fact (the directory the next turn runs in, plus
          the project row the session files under). It is routed to the owning
          agent through :meth:`_use`; an agent without the hook (an ACP bridge
          owns its own workspace) is refused with :class:`CwdUnsupported` →
          ``501 cwd_unsupported``, never a silent success.
        * ``title`` is **adapter-local UI metadata** (§35 in agent mode): it goes
          to :meth:`rename_session` and never to the agent's store.

        An unknown id stays a miss (``KeyError`` → 404) in both paths.
        """
        title = fields.get("title")
        cwd = fields.get("cwd")
        session: WireSession | None = None
        if cwd is not None:
            async with self._use(session_id) as runtime:
                hook = getattr(runtime, "update_session", None)
                if not callable(hook):
                    raise CwdUnsupported(
                        f"agent {runtime.agent_id!r} cannot move a session (no `sessions.cwd`)"
                    )
                moved = await hook(session_id, cwd=cwd)
                session = self._remember(moved, agent_id=runtime.agent_id)
        if title is not None:
            session = await self.rename_session(session_id, str(title))
        if session is None:  # pragma: no cover - the route guarantees one field
            session = await self._metadata_row(session_id)
        return session

    async def set_session_model(self, session_id: str, ref: str) -> WireSession:
        """Point an existing session's future turns at ``ref`` on its owning agent.

        Contract §35.5 behind the router: the row lives with the agent that owns
        the conversation, so the switch is routed through :meth:`_use` exactly
        like :meth:`rename_session`. An unbound pre-switch session is adopted by
        the core profile (the same 404 guard as every other call), and a
        bound-but-reaped agent is cold-started rather than silently rewriting
        another agent's row.

        An agent that never declared ``sessions.model`` has no
        ``set_session_model``; that is refused with
        :class:`ModelSwitchUnsupported` (→ ``501 model_switch_unsupported``),
        **never** rewritten as "change the default model" — ``PUT
        /api/providers/default`` only aims *new* sessions, which is the no-op this
        contract increment exists to remove.
        """
        async with self._use(session_id) as runtime:
            hook = getattr(runtime, "set_session_model", None)
            if not callable(hook):
                raise ModelSwitchUnsupported(
                    f"agent {runtime.agent_id!r} cannot switch a session's model "
                    "(no `sessions.model`)"
                )
            session = await hook(session_id, ref)
            session = self._remember(session, agent_id=runtime.agent_id)
            # The agent owns the switch; the cache keeps the model it reported as
            # effective so a list (or a restart) shows the user's choice even
            # before the agent re-reports it.
            if session.model:
                self.sessions_cache.set_model(session.id, session.model)
            return self._overlay(session)

    # ------------------------------------------------------------- loop mode
    @property
    def loop_supported(self) -> bool:
        """True when **at least one** connected agent can serve ``/loop``.

        Loop mode (``nini_core.loop``) is a core feature: it schedules ordinary
        turns and flips that session's permission manager into an unconditional
        tool bypass. Only the built-in runtime owns both, so the bit follows the
        agents that are **up** — exactly like :meth:`model_supported`, with the
        same rule: no cold-start guess, and ``start()`` warms a configured core
        profile even when it is not the default (see :meth:`_warm_core`).

        The bit means "**some** session can loop", not "every session can": an
        opencode/ACP session is refused with :class:`LoopUnsupported`
        (``501 loop_unsupported``) because its agent cannot grant the bypass, and
        a global "nini supports it" must never authorise ``/loop`` on a
        conversation that belongs to another agent.
        """
        for agent_id in self.registry.running():
            try:
                runtime = self.registry.runtime(agent_id)
            except Exception:  # noqa: BLE001 - reaped between list and lookup
                continue
            if callable(getattr(runtime, "start_loop", None)):
                return True
        return False

    def _loop_hook(self, runtime: Any, name: str) -> Any:
        """The loop hook *runtime* exposes, or a typed ``501 loop_unsupported``.

        Only the agent that **owns** the session is asked: the router must never
        fall back to a core profile that happens to support loop mode, because the
        bypass is granted to one session (and its subagent tree), not to the
        daemon.
        """
        hook = getattr(runtime, name, None)
        if not callable(hook):
            raise LoopUnsupported(f"agent {runtime.agent_id!r} cannot run loop mode (no `{name}`)")
        return hook

    async def start_loop(
        self,
        session_id: str,
        goal: str,
        *,
        budgets: dict[str, Any] | None = None,
        acknowledged: bool = False,
    ) -> dict[str, Any]:
        """Start a supervised run on the agent that owns the session.

        Validation (goal, budgets, ``acknowledged``) stays in the core
        controller — it is the only place that may decide whether an
        unconditional bypass is granted. The router's only job is to reach the
        right agent and refuse an agent that cannot serve loop mode.
        """
        async with self._use(session_id) as runtime:
            hook = self._loop_hook(runtime, "start_loop")
            return await hook(session_id, goal, budgets=budgets, acknowledged=acknowledged)

    async def stop_loop(self, session_id: str, reason: str = "stopped") -> dict[str, Any] | None:
        """Stop the run on the owning agent (clears the bypass first, in core)."""
        async with self._use(session_id) as runtime:
            hook = self._loop_hook(runtime, "stop_loop")
            return await hook(session_id, reason)

    async def resume_loop(self, session_id: str) -> dict[str, Any]:
        """Resume a paused run on the owning agent (never resumes by itself)."""
        async with self._use(session_id) as runtime:
            hook = self._loop_hook(runtime, "resume_loop")
            return await hook(session_id)

    async def pause_loop(self, session_id: str) -> dict[str, Any]:
        """Pause on the owning agent (keeps the grant; pause is not a stop)."""
        async with self._use(session_id) as runtime:
            hook = self._loop_hook(runtime, "pause_loop")
            return await hook(session_id)

    async def done_loop(self, session_id: str) -> dict[str, Any]:
        """User-forced completion on the owning agent (clears the bypass)."""
        async with self._use(session_id) as runtime:
            hook = self._loop_hook(runtime, "done_loop")
            return await hook(session_id)

    async def loop_audit(
        self, session_id: str, *, last: int = 50, round: int | None = None
    ) -> list[dict[str, Any]]:
        """Audit rows from the owning agent's event log.

        Read-only and session-scoped: an ACP agent answers ``501`` like every
        other loop hook, because its event log is on the far side.
        """
        async with self._use(session_id) as runtime:
            hook = self._loop_hook(runtime, "loop_audit")
            return await hook(session_id, last=last, round=round)

    async def loop_status(self, session_id: str) -> dict[str, Any] | None:
        """The run's state from the owning agent, or ``None`` when there is none."""
        async with self._use(session_id) as runtime:
            hook = self._loop_hook(runtime, "loop_status")
            return await hook(session_id)

    async def pin_session(self, session_id: str, pinned: bool = True) -> WireSession:
        """Pin/unpin a session (contract §32) — **adapter-local metadata**.

        ACP has no pin concept, so the agent is never asked and never told: the
        instant lives in ``agent_sessions.json`` and is applied over the agent's
        row when the list is built. Idempotent: the first pin wins (re-pinning
        keeps its instant), unpinning clears it, and ``updated_at`` is never
        touched, so pinning cannot reorder the list.

        The session must still be one the agent reports: a deleted session is a
        404 (``_metadata_row`` forwards the read), while its stale pin metadata
        simply stops producing a row.
        """
        row = await self._metadata_row(session_id)
        if pinned:
            if row.pinned_at is None:
                stamp = _iso()
                self.sessions_cache.set_pin(session_id, pinned_at=stamp)
                row.pinned_at = _parse_ts(stamp)
        else:
            self.sessions_cache.set_pin(session_id, pinned_at=None)
            row.pinned_at = None
        self._sessions[session_id] = row
        return row

    async def delete_session(self, session_id: str) -> None:
        try:
            async with self._use(session_id) as runtime:
                await runtime.delete_session(session_id)
        finally:
            # Gone either way: an agent that says "no such session" is right too.
            self._forget(session_id)

    async def list_messages(self, session_id: str, limit: int = 200) -> list[WireMessage]:
        """Mirror `RemoteRuntime.list_messages`: adapter v1 has no `before` cursor."""
        async with self._use(session_id) as runtime:
            return await runtime.list_messages(session_id, limit)

    async def history_page(
        self,
        session_id: str,
        *,
        limit: int,
        before: str | None = None,
        window: int = 1000,
    ) -> dict[str, Any] | None:
        """Page-bounded window read when the owning agent offers one (T1220).

        ACP agents answer through their own `before` cursor; only the built-in
        core runtime implements `history_page`. `None` lets the service fall
        back to its pre-T1220 window read.
        """
        async with self._use(session_id) as runtime:
            hook = getattr(runtime, "history_page", None)
            if not callable(hook):
                return None
            return await hook(session_id, limit=limit, before=before, window=window)

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        async with self._use(session_id) as runtime:
            snap = await runtime.snapshot(session_id)
            session = snap.get("session")
            if session is not None:
                # The pin/rename/model metadata lives in the adapter's cache, not
                # in every agent's store: `list_sessions` and `get_session` apply
                # `_overlay`, so `snapshot` must too. Without it a pinned row came
                # back with `pinned_at: null` and the client moved it out of 置顶
                # on open (用户反馈：切换会话后顶部会话忽然看不见).
                session = self._overlay(session)
                # Stamp the owning agent onto the row (ADR-0006) even when the
                # agent answered `snapshot` without echoing `agent`.
                snap = {**snap, "session": self._remember(session, agent_id=runtime.agent_id)}
            return snap

    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict] | None = None,
        *,
        client_request_id: str | None = None,
        delivery: str | None = None,
        queue: bool = False,
        priority: bool = False,
        author: dict[str, Any] | None = None,
    ) -> Any:
        """Deliver a prompt to the agent that owns the session (contract §25/§28/§36).

        The router is one `Runtime` in front of N agents, so the optional kwargs
        must be decided **per target**, not once for the daemon:

        * no ``delivery`` and no ``queue``/``priority`` → the call is exactly what
          it was before §36 existed (same kwargs, same order);
        * the owning agent accepts ``delivery`` → forwarded verbatim, so a steer
          reaches the core agent that can actually cut in;
        * an explicit ``steer``/``break`` on an agent that cannot take it is
          refused with :class:`DeliveryUnsupported` (→ 409) — **never** silently
          turned into a queued prompt, which would tell the user "you cut in"
          while the message sits at the back of a queue;
        * ``delivery:"auto"`` on such an agent is *not* a refusal: it is the
          plain "deliver this" the clients send on Enter, so it degrades to the
          §28 ``queue=True`` when the agent speaks §28 (2026-12-25 收口);
        * ``delivery:"queue"`` on an agent that only speaks §28 is the same
          request in its old spelling, so it is forwarded as ``queue=True``.

        ``queue``/``priority`` are forwarded only when the target's signature
        names them; an agent with neither keeps today's behaviour (busy →
        ``session_busy`` → 409) instead of pretending it queued something.

        T847: ``author`` (who is speaking - T816's message metadata) and
        ``client_request_id`` (retry idempotency) are forwarded by the same
        per-target rule. Before this hop named them, an adapter probe upstream
        saw "no such kwarg" and **silently** dropped the identity, so every
        message written through the router read back
        ``{"kind": "unknown"}`` — T817 rendered "未知" for every bubble. A target
        that cannot take one now gets it dropped *out loud* (a warning naming the
        agent), never in silence.
        """
        async with self._use(session_id) as runtime:
            prompt = runtime.prompt
            kwargs: dict[str, Any] = {"attachments": attachments}
            if can_pass(prompt, "client_request_id"):
                kwargs["client_request_id"] = client_request_id
            elif client_request_id:
                note_drop(
                    log,
                    runtime,
                    "router.prompt",
                    "client_request_id",
                    "agent %s does not declare 'client_request_id' on prompt: dropping it for "
                    "session %s (a retry of this prompt is no longer idempotent there)",
                    runtime.agent_id,
                    session_id,
                )
            if author is not None:
                if can_pass(prompt, "author"):
                    kwargs["author"] = author
                else:
                    note_drop(
                        log,
                        runtime,
                        "router.prompt",
                        "author",
                        "agent %s does not declare 'author' on prompt: dropping the speaker "
                        "identity for session %s (its messages will read back "
                        "{'kind': 'unknown'})",
                        runtime.agent_id,
                        session_id,
                    )
            if delivery is not None:
                # T1026: commitment
                if will_handle(prompt, "delivery") and _accepts_delivery(runtime):
                    kwargs["delivery"] = delivery
                # T1026: commitment — `queue` is a promise too: a **kwargs sink
                # that ignores it would make us answer "queued" for a busy turn.
                elif delivery == "queue" and will_handle(prompt, "queue"):
                    # §36's `queue` spelling is §28 verbatim: an agent that only
                    # speaks §28 still gets the message.
                    kwargs["queue"] = True
                elif delivery == "auto":
                    # 2026-12-25 收口: `auto` is "deliver this, you choose" —
                    # it promises no steer, so an agent that only speaks §28
                    # answers with its queue (a busy session on an agent with
                    # no queue at all is still `session_busy` → 409). Refusing
                    # here would 409 every plain Enter once a session is routed
                    # to an agent the §36 capability bit could not see.
                    if will_handle(prompt, "queue"):
                        kwargs["queue"] = True
                else:
                    raise DeliveryUnsupported(
                        f"agent {runtime.agent_id!r} cannot be steered "
                        f"(delivery={delivery!r} needs contract §36)"
                    )
            else:
                if queue and can_pass(prompt, "queue"):
                    kwargs["queue"] = True
                if priority and can_pass(prompt, "priority"):
                    kwargs["priority"] = True
            return await runtime.prompt(session_id, text, **kwargs)

    async def abort(self, session_id: str) -> bool | None:
        async with self._use(session_id) as runtime:
            return await runtime.abort(session_id)

    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        by: str = "cli",
        scope: str = "once",
        tool: str | None = None,
    ) -> dict[str, Any] | None:
        """Deliver an approval to the agent that asked for it.

        The owner is learned from `permission.requested`; if the router missed
        that event (it was not subscribed yet), each live agent is asked in turn
        — a wrong agent answers "no such request", which is free.
        """
        owner = self._perm_agent.get(request_id)
        candidates = [owner] if owner else list(self.registry.running())
        for agent_id in candidates:
            runtime = self.registry.runtime(agent_id)
            try:
                return await runtime.resolve_permission(
                    request_id, decision, by=by, scope=scope, tool=tool
                )
            except KeyError:
                continue
        raise KeyError(request_id)

    async def permission_row(self, request_id: str) -> dict[str, Any] | None:
        """Who opened the turn behind one ask (T1028/T1109), across N agents.

        Asked of the **owning runtime** first, because that runtime is the only
        one that can answer with authority: a ``transport = "core"`` profile
        keeps a real ledger (`CoreAgentRuntime.permission_row`), and a bare
        adapter keeps the announcement it saw. The router's own copy is the
        fallback for an ask whose agent is no longer running — the row is gone
        from the agent's process either way, but "the visitor asked for this"
        must not become "nobody knows" just because the agent restarted.

        A pid-less registry entry (agent stopped) is skipped rather than raising:
        this read happens on an approval path and must answer, not explode.
        """
        owner = self._perm_agent.get(request_id)
        if owner is not None:
            with contextlib.suppress(Exception):
                runtime = self.registry.runtime(owner)
                reader = getattr(runtime, "permission_row", None)
                if callable(reader):
                    row = reader(request_id)
                    if inspect.isawaitable(row):
                        row = await row
                    if isinstance(row, Mapping):
                        result = dict(row)
                        if "attributed" not in result:
                            # T1121: an external runtime that forgot the marker
                            # is NOT attributed (fail closed). A core ledger row
                            # is the daemon's own statement, hence implicitly true.
                            transport = getattr(self.registry.spec(owner), "transport", None)
                            result["attributed"] = transport == "core"
                        return result
        cached = self._perm_rows.get(request_id)
        if cached is not None and "attributed" not in cached:
            return {**cached, "attributed": False}
        return cached

    # -------------------------------------------- decision cards (contract §40)
    @contextlib.asynccontextmanager
    async def _question_roster(self) -> AsyncIterator[list[str]]:
        """Agents able to answer decision cards right now.

        Running agents first, plus the configured core profile even when it was
        reaped: its pending cards live in the daemon's own store, and warming an
        in-process profile is cheap (``start()`` is idempotent). External agents
        are never cold-started for a read. Held core is released in ``finally``,
        so idle reaping keeps working.
        """
        agents = list(self.registry.running())
        held: list[str] = []
        core = self.registry.core_spec()
        if core is not None and core.id not in agents:
            try:
                runtime = await self.registry.acquire(core.id)
                self._ensure_pump(core.id, runtime)
                agents.append(core.id)
                held.append(core.id)
            except Exception as exc:  # noqa: BLE001 - a read must not 500 the list
                log.warning("could not warm core profile %s for a question read: %s", core.id, exc)
        try:
            yield agents
        finally:
            for agent_id in held:
                self.registry.release(agent_id)

    async def list_questions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        """Pending decision cards (contract §40), across the agents behind the router.

        With a session id the card set belongs to the agent that **owns** the
        session (the binding rule, never the default agent), and an unknown /
        unbound session is an empty list — the host route has no `_session_or_404`
        for this read, so a missing id must not become a 500 or a default-agent
        leak. Without one, every decision-card agent is asked and the merged
        union is returned oldest first (``created_at``, ``id``) with duplicate
        request ids kept once.
        """
        if session_id is not None:
            try:
                async with self._use(session_id) as runtime:
                    lister = getattr(runtime, "list_questions", None)
                    if not callable(lister):
                        return []
                    rows = await lister(session_id)
                    return [dict(row) for row in rows or [] if isinstance(row, Mapping)]
            except KeyError:
                return []
        rows: list[dict[str, Any]] = []
        seen: set[str] = set()
        async with self._question_roster() as agents:
            for agent_id in agents:
                try:
                    runtime = self.registry.runtime(agent_id)
                except Exception:  # noqa: BLE001 - reaped between list and lookup
                    continue
                lister = getattr(runtime, "list_questions", None)
                if not callable(lister):
                    continue
                try:
                    items = await lister(None)
                except Exception as exc:  # noqa: BLE001 - one broken agent must not blind the union
                    log.warning("agent %s did not list questions: %s", agent_id, exc)
                    continue
                for row in items or []:
                    if not isinstance(row, Mapping):
                        continue
                    card = dict(row)
                    key = card.get("id")
                    if isinstance(key, str):
                        if key in seen:
                            continue
                        seen.add(key)
                    rows.append(card)
        rows.sort(key=lambda row: (str(row.get("created_at") or ""), str(row.get("id") or "")))
        return rows

    async def question_row(self, request_id: str) -> dict[str, Any] | None:
        """The ledger row behind one decision card (T1124), across N agents.

        The owning agent (learned from `question.requested`) is asked first, then
        the other live decision-card agents in turn: a card's `author` lives in
        the agent's ledger, and a runtime without one (an adapter with no card
        feature) answers nothing. Any failure returns ``None`` — the service gate
        is fail-closed ("nobody can name the asker" ⇒ host-only), so this read
        must never explode the answer path.
        """
        owner = self._question_agent.get(request_id)
        async with self._question_roster() as agents:
            candidates = (
                [owner, *agents]
                if owner and owner not in agents
                else ([owner] if owner else list(agents))
            )
            for agent_id in candidates:
                try:
                    runtime = self.registry.runtime(agent_id)
                except Exception:  # noqa: BLE001 - a stopped agent has no row to read
                    continue
                reader = getattr(runtime, "question_row", None)
                if not callable(reader):
                    continue
                try:
                    row = reader(request_id)
                    if inspect.isawaitable(row):
                        row = await row
                except LookupError:
                    continue
                except Exception:  # noqa: BLE001 - a ledger read must not 500 the answer
                    log.warning(
                        "agent %s could not read question %s", agent_id, request_id, exc_info=True
                    )
                    continue
                if isinstance(row, Mapping):
                    return dict(row)
        return None

    async def resolve_question(
        self,
        request_id: str,
        answers: Any,
        by: str = "cli",
        *,
        reason: str | None = None,
    ) -> dict[str, Any]:
        """Deliver a decision-card answer to the agent that asked it (§40).

        The owner is learned from `question.requested`; if the router missed that
        event each live decision-card agent is asked in turn (a wrong agent says
        "no such card", which is free). `reason` (T806 / §40.4) is forwarded only
        to a resolver whose signature names it; an unknown / unanswerable card is
        a ``KeyError`` (the adapter not-found sentinel every other router RPC
        uses), never a silent success.
        """
        owner = self._question_agent.get(request_id)
        async with self._question_roster() as agents:
            candidates = (
                [owner, *agents]
                if owner and owner not in agents
                else ([owner] if owner else list(agents))
            )
            for agent_id in candidates:
                try:
                    runtime = self.registry.runtime(agent_id)
                except Exception:  # noqa: BLE001 - a stopped agent has no card to answer
                    continue
                resolver = getattr(runtime, "resolve_question", None)
                if not callable(resolver):
                    continue
                kwargs: dict[str, Any] = {}
                if can_pass(resolver, "by"):
                    kwargs["by"] = by
                if reason is not None:
                    # T1026: commitment — a reason the target cannot name is not
                    # forwarded (it would be a TypeError or a silent drop).
                    if will_handle(resolver, "reason"):
                        kwargs["reason"] = reason
                    else:
                        note_drop(
                            log,
                            runtime,
                            "router.resolve_question",
                            "reason",
                            "agent %s does not name 'reason' on resolve_question: dropping "
                            "reason=%r for card %s",
                            agent_id,
                            reason,
                            request_id,
                        )
                try:
                    if "by" in kwargs:
                        return await resolver(request_id, answers, **kwargs)
                    return await resolver(request_id, answers, by, **kwargs)
                except LookupError:
                    continue
        raise KeyError(request_id)
