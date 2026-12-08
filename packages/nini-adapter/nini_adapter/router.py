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
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from nini_protocol import Message as WireMessage
from nini_protocol import Session as WireSession

from .errors import (
    CompactUnsupported,
    ConsoleLogUnsupported,
    CwdUnsupported,
    DeliveryUnsupported,
    LoopUnsupported,
    ModelSwitchUnsupported,
    PagingUnsupported,
    PinUnsupported,
    RenameUnsupported,
    SubagentsUnsupported,
)
from .protocol import session_from_wire
from .registry import AgentRegistry, UnknownAgent
from .remote import EVENT_BUFFER, SUBSCRIBER_QUEUE, RemoteRuntime
from .session_cache import SessionRowCache

log = logging.getLogger("nini_adapter.router")

ROUTER_VERSION = "0.1.0"

#: Contract §32: at most this many pins form the `pinned` block; the rest stay
#: in `items`. Same value as `nini_adapter.server.PINNED_LIMIT`.
_PINNED_LIMIT = 50


def _iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _hook_params(fn: Any) -> frozenset[str]:
    """The keyword names a runtime hook really accepts (empty when unknown)."""
    inner = getattr(fn, "__func__", fn)
    try:
        return frozenset(inspect.signature(inner).parameters)
    except (TypeError, ValueError):  # pragma: no cover - exotic callables
        return frozenset()


def _prompt_params(runtime: Any) -> frozenset[str]:
    """The keyword names a runtime's ``prompt`` really accepts.

    Read from the signature — the same probe `nini-service` uses — so an agent
    that never declared §36 answers a plain "no" instead of a `hasattr` guess.
    """
    fn = getattr(runtime, "prompt", None)
    return frozenset() if fn is None else _hook_params(fn)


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
    if "delivery" not in _prompt_params(runtime):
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


class _PinHook:
    """``pin_session`` on the router: present only when some agent can pin.

    The route feature-detects with ``getattr(runtime, "pin_session")``, so a
    router whose every agent lacks the hook must not expose the writer — that
    would show the pin entry and answer ``501 pin_unsupported`` on click. A core
    profile always counts (it owns a pin store); an external agent counts once
    its handshake declared ``sessions.pin`` (which is why the check is dynamic:
    capabilities only exist after a handshake, and `start()` warms the default
    agent before the first ``/api/info``). The per-session call still checks the
    owner and raises :class:`PinUnsupported` for an agent that cannot pin.
    """

    def __get__(self, instance: Any, owner: type[Any] | None = None) -> Any:
        if instance is None:
            return self
        if instance._pin_capable():
            return instance._pin_session
        raise AttributeError("pin_session")


class AgentRouter:
    """A `Runtime` over `AgentRegistry`: every call is routed by session binding."""

    kind = "adapter"

    #: Contract §32 writer, capability-gated (see :class:`_PinHook`).
    pin_session = _PinHook()

    def __init__(
        self,
        registry: AgentRegistry,
        *,
        bindings: SessionBindings | None = None,
        sessions_cache: SessionRowCache | None = None,
        workspace: str | None = None,
        event_buffer: int = EVENT_BUFFER,
    ) -> None:
        self.registry = registry
        self.bindings = bindings if bindings is not None else SessionBindings()
        #: The durable half of ``_sessions``: ``<home>/agent_sessions.json`` beside
        #: the bindings file, so a row outlives the daemon that saw it.
        self.sessions_cache = (
            sessions_cache
            if sessions_cache is not None
            else SessionRowCache.beside(self.bindings.path)
        )
        self.workspace = workspace or registry.workspace
        self.capabilities: dict[str, Any] = {"agents.multi": True, "agents.items": True}
        if registry.core_spec() is not None:
            # Contract §32: the built-in runtime owns a pin store in the daemon,
            # so a router with a core profile always serves both the `pinned`
            # block and pin/unpin. External agents are checked per session
            # (`pin_unsupported` when they cannot pin).
            self.capabilities["sessions.pin"] = True
        self.runtime_error: str | None = None
        self._events: deque[dict[str, Any]] = deque(maxlen=event_buffer)
        self._subs: set[asyncio.Queue[dict[str, Any]]] = set()
        self._seq = 0
        self._pumps: dict[str, asyncio.Task[None]] = {}
        #: Last known session rows, so a session does not vanish from the list
        #: when its agent is reaped for being idle — or when the *daemon* is
        #: restarted (seeded from :attr:`sessions_cache`, and written back on every
        #: remember). Memory alone is why sleeping agents lost their history.
        self._sessions: dict[str, WireSession] = self.sessions_cache.rows()
        #: ``request_id → agent id``, learned from `permission.requested`.
        self._perm_agent: dict[str, str] = {}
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
        return {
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
                self._forget(key)
        elif type_ == "permission.requested":
            request = data.get("request")
            if isinstance(request, Mapping):
                request_id = request.get("id")
                if isinstance(request_id, str) and event.get("agent"):
                    self._perm_agent[request_id] = str(event["agent"])
        elif type_ == "permission.resolved":
            request_id = data.get("request_id")
            if isinstance(request_id, str):
                self._perm_agent.pop(request_id, None)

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
        """Cache a session row and make sure its binding is right."""
        session = raw if isinstance(raw, WireSession) else session_from_wire(raw)
        agent = agent_id or self.bindings.get(session.id)
        if agent:
            session.agent = agent
            self.bindings.set(session.id, agent)
        self._sessions[session.id] = session
        # Durable too: the row is what a list shows while its agent sleeps, and it
        # has to survive the daemon being restarted (see `sessions_cache`).
        self.sessions_cache.put(session)
        return session

    def _forget(self, session_id: str) -> None:
        """Drop a session everywhere: memory, disk cache and routing binding.

        One helper because the three must agree — a cached row that outlives its
        binding would be listed and then 404 on the first read, and a row left in
        the file would come back after the next restart.
        """
        self._sessions.pop(session_id, None)
        self.sessions_cache.drop(session_id)
        self.bindings.drop(session_id)

    def _cached_owner(self, session_id: str) -> str | None:
        """The agent a cached row names, when that agent is still configured.

        A cache row's ``agent`` was stamped by the router the moment the owning
        agent claimed the session, so it is a recorded routing fact — not a guess
        like "whichever profile is default now". It is consulted only when
        ``agents.json`` has **no** binding for the id (a map lost, truncated or
        written by a daemon that died between the two files): the session is then
        still usable instead of 404ing while it sits in the list.

        A binding always wins (it is the promise the last successful route made),
        and an agent that is no longer configured is **not** invented: the row is
        still listed, and the call stays a miss.
        """
        cached = self._sessions.get(session_id)
        owner = cached.agent if cached is not None else None
        if not isinstance(owner, str) or not owner:
            return None
        try:
            self.registry.spec(owner)
        except UnknownAgent:
            return None
        log.info("re-binding %s to %s from the session cache (no agent binding)", session_id, owner)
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

    async def list_sessions(self, limit: int = 50) -> list[WireSession]:
        """Union over the agents that are up, plus last-known rows of those that are not.

        Listing never cold-starts an agent: a session of a sleeping agent keeps
        its last known row (title, status) and is refreshed on the first call
        that actually needs that agent. The rows come from memory and, across a
        daemon restart, from ``<home>/agent_sessions.json`` — that is what makes
        "my history is gone after a restart" impossible for an agent that simply
        is not up yet.
        """
        rows: dict[str, WireSession] = {}
        #: Agents that answered this listing. A cached row whose owner is in here
        #: was *not* reported by the agent that owns it, so it is gone there; only
        #: a row of an agent that is not up falls back to the cache.
        listed: set[str] = set()
        for agent_id in self.registry.running():
            runtime = self.registry.runtime(agent_id)
            try:
                live = await runtime.list_sessions(limit)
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
                    rows[claimed.id] = claimed
        for session_id, cached in self._sessions.items():
            if session_id in rows:
                continue
            owner = cached.agent or self.bindings.get(session_id)
            if owner is not None and owner in listed:
                # Its agent is up and did not report it: the row was deleted there.
                continue
            rows[session_id] = cached
        # Merge done: persist what was just learned (a row first seen through a
        # live list, or one remembered by a detail read, must be on disk for the
        # next boot). Cheap no-op when nothing changed.
        self.sessions_cache.flush()
        # Contract §32: the first PINNED_LIMIT pins belong to the `pinned`
        # block, never to `items`. The cache above can hold a pinned row (a
        # detail/pin call remembered it), and core's own list already lifts its
        # pins, so only the cache needs filtering here. Rows pinned beyond the
        # window stay in `items` (their `pinned_at` is intact), exactly like
        # the single-runtime list.
        pinned_ids = {row.id for row in await self.list_pinned_sessions(_PINNED_LIMIT)}
        ordered = sorted(rows.values(), key=lambda row: str(row.updated_at), reverse=True)
        return [row for row in ordered if row.id not in pinned_ids][: max(int(limit), 1)]

    async def list_pinned_sessions(
        self, limit: int = 50, *, project_id: str | None = None
    ) -> list[WireSession]:
        """Contract §32: the union of every live agent's `pinned` block.

        Pinning is per-agent state (`pinned_at` lives in the agent's own store),
        so the router asks each running agent that can serve the block and
        merges. The core profile is woken when it is configured but not running:
        it is in-process (cheap, `start()` is idempotent) and it holds the pins
        of every session that predates the multi-agent switch, which must not
        disappear from the list just because its wrapper was never warmed.

        ``project_id`` narrows the block to one project, which only the core
        profile can answer: a project is a core concept and an ACP session
        belongs to none, so the block is asked from core alone (an external
        agent's pins are never mixed into a project view).

        Order is `pinned_at` descending, exactly what core returns (pins are
        newest-first); a duplicate id from two agents keeps the first binding,
        the same rule `list_sessions` enforces.
        """
        size = max(int(limit), 1)
        if project_id is not None:
            return await self._project_pins(size, project_id)
        rows: dict[str, WireSession] = {}
        candidates = list(self.registry.running())
        core = self.registry.core_spec()
        started_core = False
        if core is not None and core.id not in candidates:
            try:
                core_runtime = await self.registry.acquire(core.id)
            except Exception as exc:  # a broken core must not 500 the list
                log.warning("could not start core profile %s for pins: %s", core.id, exc)
            else:
                self._ensure_pump(core.id, core_runtime)
                started_core = True
                candidates.append(core.id)
        try:
            for agent_id in candidates:
                # Everything below can fail because this agent is *right now*
                # being reaped or restarted: `runtime()` raises `AdapterFailed`
                # once the entry is gone, and the hook itself may die mid-call.
                # One vanishing agent must cost only its own pins — an exception
                # escaping here would make the whole block look like "no pins".
                try:
                    runtime = self.registry.runtime(agent_id)
                    hook = getattr(runtime, "list_pinned_sessions", None)
                    if not callable(hook):
                        continue
                    live = await hook(size)
                    for session in live:
                        claimed = self._claim(session, agent_id=agent_id)
                        if claimed is not None and claimed.pinned_at is not None:
                            rows.setdefault(claimed.id, claimed)
                except Exception as exc:  # one broken agent must not blind the block
                    log.warning("agent %s did not list pinned sessions: %s", agent_id, exc)
                    continue
        finally:
            if started_core:
                self.registry.release(core.id)
        ordered = sorted(rows.values(), key=lambda row: str(row.pinned_at), reverse=True)
        return ordered[:size]

    async def _project_pins(self, size: int, project_id: str) -> list[WireSession]:
        """One project's pin block, asked from the core profile alone.

        A project is a core concept (an ACP session belongs to none), so an
        external agent's pins are never mixed into a project view: that would
        show a session under a project it was never filed in. Rows the core
        store merely *mirrors* from another agent are dropped for the same
        reason :meth:`list_sessions` drops them — claiming one would bind a
        foreign id to core.
        """
        acquired = await self._core_runtime()
        if acquired is None:
            return []
        agent_id, runtime = acquired
        try:
            hook = getattr(runtime, "list_pinned_sessions", None)
            if not callable(hook):
                return []
            live = await hook(size, project_id=project_id)
            owned = await self._owned_ids(runtime, [session.id for session in live])
            rows: list[WireSession] = []
            for session in live:
                if owned is not None and session.id not in owned:
                    continue
                claimed = self._claim(session, agent_id=agent_id)
                if claimed is not None and claimed.pinned_at is not None:
                    rows.append(claimed)
            return rows[:size]
        finally:
            self.registry.release(agent_id)

    # -------------------------------------------- projects (core-only concept)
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

    async def page_sessions(
        self,
        limit: int = 50,
        before: Any = None,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
        project_id: str | None = None,
    ) -> tuple[list[WireSession], bool, Any]:
        """One page of sessions: core-only when filtered by project, union otherwise.

        * ``project_id`` given → **only** the core profile is asked, because a
          project belongs to the core store and an ACP session belongs to none.
          Mixing the union into a project view would show sessions the project
          never held. ``has_more`` / the cursor are core's own, so they resume
          inside the filter.
        * no ``project_id`` → exactly the pre-existing behaviour: the union from
          :meth:`list_sessions`, ``has_more=False`` and no cursor. That is the
          payload the service produced when this method did not exist
          (``items`` byte-for-byte the same, ``next_before`` still ``None``).
        * a cursor or a ``parent_id`` filter without a project stays the typed
          501 it always was: the union has no cross-agent cursor and no notion
          of one agent's subagent tree, and replaying page one under a
          "resume" request is the bug this refusal exists to prevent.
        """
        size = max(int(limit), 1)
        if project_id is not None:
            acquired = await self._core_runtime()
            if acquired is None:
                return [], False, None
            agent_id, runtime = acquired
            try:
                hook = getattr(runtime, "page_sessions", None)
                if not callable(hook):
                    return [], False, None
                page, has_more, cursor = await hook(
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
                    claimed = self._claim(session, agent_id=agent_id)
                    tagged.append(claimed if claimed is not None else session)
                return tagged, has_more, cursor
            finally:
                self.registry.release(agent_id)
        if before is not None:
            raise PagingUnsupported(
                "the multi-agent router cannot page the merged session list "
                "(no cross-agent cursor); filter by project to use `before`"
            )
        if parent_id is not None:
            raise SubagentsUnsupported(
                "the multi-agent router cannot list subagents by `parent_id` "
                "(the union has no per-agent subagent tree)"
            )
        return await self.list_sessions(size), False, None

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
        """True when a **connected** agent keeps the `/consolelog` per-call ring.

        Probed like :meth:`subagents_supported`: a core profile always exposes
        ``console_log``; an ACP bridge / stock adapter proxy has no such hook, so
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
                    found.update(await hook(ids))
            except Exception as exc:  # noqa: BLE001 - a read model must not fail the page
                log.warning("agent %s did not summarize subagents: %s", agent_id, exc)
            finally:
                self.registry.release(agent_id)
        return found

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
            return dict(summary) if isinstance(summary, Mapping) else {}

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
        """Paged `/consolelog` history from the owning agent (v9).

        Same probe as :meth:`console_log`: only a core profile keeps the ring and
        the sqlite history; an ACP agent gets the typed 501. The page shape is
        forwarded verbatim so the route never invents `has_more`/`next_before`.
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
            accepted = _hook_params(hook)
            options: dict[str, Any] = {"before": before, "cwd": cwd}
            if "scope" in accepted:
                options["scope"] = scope
            if "include_subagents" in accepted:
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
        """Import one of *agent_id*'s sessions and bind it to that agent."""
        runtime = await self._history_runtime(agent_id)
        try:
            hook = getattr(runtime, "adopt_session", None)
            if not callable(hook):
                raise NotImplementedError(
                    f"agent {agent_id!r} cannot adopt its own sessions (no `sessions.adopt`)"
                )
            session, already = await hook(session_id, title=title, cwd=cwd)
            # The binding is the promise that this id now routes here: without
            # it the imported session would 404 on its first messages.list.
            claimed = self._claim(session, agent_id=runtime.agent_id)
            return (claimed if claimed is not None else session), bool(already)
        finally:
            self.registry.release(runtime.agent_id)

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
        *,
        agent: str | None = None,
    ) -> WireSession:
        """New session on *agent* (default when omitted), bound before it is returned."""
        runtime = await self.registry.acquire(agent)
        agent_id = runtime.agent_id
        # Subscribe **before** the first RPC: `acquire` runs the handshake, and a
        # WorkBuddy login URL is emitted while `initialize` is still in flight.
        # A `session/new` that then fails with `auth_required` never reaches the
        # post-call `_ensure_pump`, so the event would be lost and `/api/agents`
        # would keep answering `auth: null` exactly when the client needs the URL.
        self._ensure_pump(agent_id, runtime)
        try:
            session = await runtime.create_session(title=title, cwd=cwd, model=model)
        finally:
            if agent_id is not None:
                self.registry.release(agent_id)
        # Creating a session means the agent answered a real RPC: any pending
        # login it had announced is resolved for this process generation. Only
        # the *success* path clears; a failure must keep the login visible.
        self._clear_auth(agent_id)
        claimed = self._claim(session, agent_id=agent_id)
        return claimed if claimed is not None else session

    async def get_session(self, session_id: str) -> WireSession:
        async with self._use(session_id) as runtime:
            fresh = await runtime.get_session(session_id)
            return self._remember(fresh, agent_id=runtime.agent_id)

    async def rename_session(self, session_id: str, title: str) -> WireSession:
        """Rename the session on the agent that owns it (contract §35).

        The hook is probed exactly like :meth:`set_session_model` /
        :meth:`_pin_session`: an agent that never declared ``sessions.rename``
        (a stock adapter proxy) has no ``rename_session``, and calling the
        attribute blindly is what made ``PATCH /api/sessions/{id}`` answer HTTP
        **500** (``AttributeError``). The typed answer is
        :class:`RenameUnsupported` → ``501 rename_unsupported``.
        """
        async with self._use(session_id) as runtime:
            hook = getattr(runtime, "rename_session", None)
            if not callable(hook):
                raise RenameUnsupported(
                    f"agent {runtime.agent_id!r} cannot rename sessions (no `sessions.rename`)"
                )
            renamed = await hook(session_id, title)
            return self._remember(renamed, agent_id=runtime.agent_id)

    async def update_session(self, session_id: str, **fields: Any) -> WireSession:
        """Apply ``PATCH /api/sessions/{id}``'s optional fields on the owning agent (R2).

        Routed exactly like :meth:`rename_session`: the row lives with the agent
        that owns the conversation, so a move goes through :meth:`_use` and never
        to "whatever is configured now" — a cold-but-bound agent is started, and
        an unknown id stays a miss (``KeyError`` → 404).

        The keywords the route sends (``title=``, ``cwd=``) are forwarded
        **verbatim**, so a field added to the patch later does not need a second
        edit here. ``cwd`` is a core-store fact — the directory the next turn runs
        in, plus the project row the session files under — and an agent without
        the hook (an ACP bridge owns its own workspace) is refused with
        :class:`CwdUnsupported` → ``501 cwd_unsupported``, never a 500 and never a
        silent success.

        A **title-only** patch keeps the pre-R2 behaviour on such an agent: it
        falls back to ``rename_session`` (§35), so gaining this hook does not turn
        a plain rename into a ``cwd_unsupported`` refusal.
        """
        async with self._use(session_id) as runtime:
            hook = getattr(runtime, "update_session", None)
            if callable(hook):
                session = await hook(session_id, **fields)
                return self._remember(session, agent_id=runtime.agent_id)
            if fields.get("cwd") is None and fields.get("title") is not None:
                renamer = getattr(runtime, "rename_session", None)
                if not callable(renamer):
                    raise RenameUnsupported(
                        f"agent {runtime.agent_id!r} cannot rename sessions (no `sessions.rename`)"
                    )
                renamed = await renamer(session_id, fields["title"])
                return self._remember(renamed, agent_id=runtime.agent_id)
            raise CwdUnsupported(
                f"agent {runtime.agent_id!r} cannot move a session (no `sessions.cwd`)"
            )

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
            return self._remember(session, agent_id=runtime.agent_id)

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

    def _pin_capable(self) -> bool:
        """True when at least one agent behind the router can pin (§32).

        Core owns a pin store; an external agent must have declared
        ``sessions.pin`` in its handshake (or expose the hook). Answered from the
        agents that are **up** — no cold-start guess — exactly like
        :meth:`model_supported`; ``start()`` warms the default profile, so a
        normally configured daemon reports the bit from the first ``/api/info``.
        """
        if self.registry.core_spec() is not None:
            return True
        for agent_id in self.registry.running():
            try:
                runtime = self.registry.runtime(agent_id)
            except Exception:  # noqa: BLE001 - a capability probe must not raise
                continue
            if _declares(runtime, "sessions.pin"):
                return True
            if callable(getattr(runtime, "pin_session", None)):
                return True
        return False

    async def _pin_session(self, session_id: str, pinned: bool = True) -> WireSession:
        """Pin/unpin the session on the agent that owns it (contract §32).

        Bound to the public name only when a core profile is configured (see
        ``__init__``). ``_use`` finds the owner — an unbound session is adopted
        by the core profile, so history from before the switch can be pinned
        directly. Agents that never declared ``sessions.pin`` have no
        ``pin_session`` and are refused with :class:`PinUnsupported` → 501.
        """
        async with self._use(session_id) as runtime:
            hook = getattr(runtime, "pin_session", None)
            if not callable(hook):
                raise PinUnsupported(
                    f"agent {runtime.agent_id!r} cannot pin sessions (no `sessions.pin`)"
                )
            session = await hook(session_id, pinned=pinned)
            return self._remember(session, agent_id=runtime.agent_id)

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

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        async with self._use(session_id) as runtime:
            snap = await runtime.snapshot(session_id)
            session = snap.get("session")
            if session is not None:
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
    ) -> Any:
        """Deliver a prompt to the agent that owns the session (contract §25/§28/§36).

        The router is one `Runtime` in front of N agents, so the optional kwargs
        must be decided **per target**, not once for the daemon:

        * no ``delivery`` and no ``queue``/``priority`` → the call is exactly what
          it was before §36 existed (same kwargs, same order);
        * the owning agent accepts ``delivery`` → forwarded verbatim, so a steer
          reaches the core agent that can actually cut in;
        * an explicit ``delivery`` on an agent that cannot take it is refused
          with :class:`DeliveryUnsupported` (→ 409) — **never** silently turned
          into a queued prompt, which would tell the user "you cut in" while the
          message sits at the back of a queue;
        * ``delivery:"queue"`` on an agent that only speaks §28 is the same
          request in its old spelling, so it is forwarded as ``queue=True``.

        ``queue``/``priority`` are forwarded only when the target's signature
        names them; an agent with neither keeps today's behaviour (busy →
        ``session_busy`` → 409) instead of pretending it queued something.
        """
        async with self._use(session_id) as runtime:
            params = _prompt_params(runtime)
            kwargs: dict[str, Any] = {
                "attachments": attachments,
                "client_request_id": client_request_id,
            }
            if delivery is not None:
                if "delivery" in params and _accepts_delivery(runtime):
                    kwargs["delivery"] = delivery
                elif delivery == "queue" and "queue" in params:
                    # §36's `queue` spelling is §28 verbatim: an agent that only
                    # speaks §28 still gets the message.
                    kwargs["queue"] = True
                else:
                    raise DeliveryUnsupported(
                        f"agent {runtime.agent_id!r} cannot be steered "
                        f"(delivery={delivery!r} needs contract §36)"
                    )
            else:
                if queue and "queue" in params:
                    kwargs["queue"] = True
                if priority and "priority" in params:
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
