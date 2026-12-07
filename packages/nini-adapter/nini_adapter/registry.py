"""Several agents, one daemon (ADR-0006).

A `[runtime]` section names one agent, so the daemon used to be able to run
exactly one. `AgentRegistry` keeps a *set* of them: each `AgentSpec` becomes a
`RemoteRuntime` the first time a session asks for it, and is stopped again once
it has been idle — a second agent must not cost a process for as long as the
daemon lives.

The registry owns no session state on purpose. Which agent a session belongs to
is stored on the session row (``sessions.agent``), so a restart reattaches
instead of re-guessing from whichever profile is default now.

```python
registry = AgentRegistry(resolve_agents(), workspace="/path")
runtime = await registry.acquire("doubao")   # starts it on demand
try:
    await runtime.prompt(session_id, "hi")
finally:
    registry.release("doubao")
await registry.reap()                        # stops what nobody is using
```
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from .config import AgentSpec
from .errors import AdapterConfigError, AdapterFailed
from .remote import RemoteRuntime

log = logging.getLogger("nini_adapter.registry")

#: Seconds an idle agent is kept alive. Long enough that a user switching back
#: and forth between two agents in one sitting never pays a cold start twice.
DEFAULT_IDLE_TIMEOUT = 300.0

RuntimeFactory = Callable[[AgentSpec], RemoteRuntime]


class UnknownAgent(AdapterConfigError):
    """The id a session points at is not configured any more."""


class AgentRegistry:
    """Lazily started `RemoteRuntime`s, keyed by `AgentSpec.id`."""

    def __init__(
        self,
        specs: Sequence[AgentSpec],
        *,
        workspace: str | None = None,
        idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
        clock: Callable[[], float] = time.monotonic,
        factory: RuntimeFactory | None = None,
    ) -> None:
        if not specs:
            raise AdapterConfigError("AgentRegistry needs at least one agent profile")
        seen: set[str] = set()
        for spec in specs:
            if spec.id in seen:
                raise AdapterConfigError(f"duplicate agent id {spec.id!r}")
            seen.add(spec.id)
        self._specs: dict[str, AgentSpec] = {spec.id: spec for spec in specs}
        self.workspace = workspace
        self.idle_timeout = idle_timeout
        self._clock = clock
        self._factory: RuntimeFactory = factory or self._default_factory
        self._runtimes: dict[str, RemoteRuntime] = {}
        self._refs: dict[str, int] = {}
        self._last_used: dict[str, float] = {}
        self._lock = asyncio.Lock()
        #: ``agent id → pending login`` supplied by the owner that pumps the
        #: agents' event streams (`AgentRouter`). A bare registry has no stream
        #: and therefore reports ``auth: null`` instead of inventing state.
        self.auth_lookup: Callable[[str], dict[str, Any] | None] | None = None

    # ------------------------------------------------------------- profiles
    @property
    def specs(self) -> list[AgentSpec]:
        """Configured profiles in file order (the order UIs should list them)."""
        return list(self._specs.values())

    def spec(self, agent_id: str | None) -> AgentSpec:
        """The profile for *agent_id*; `None` means "whoever is default"."""
        if agent_id is None:
            return self.default_spec()
        try:
            return self._specs[agent_id]
        except KeyError:
            known = ", ".join(sorted(self._specs)) or "none"
            raise UnknownAgent(f"agent {agent_id!r} is not configured (known: {known})") from None

    def default_spec(self) -> AgentSpec:
        for spec in self._specs.values():
            if spec.default:
                return spec
        return next(iter(self._specs.values()))

    def core_spec(self) -> AgentSpec | None:
        """The in-process profile (``transport = "core"``), if one is configured.

        The router uses it as the fallback owner for sessions that predate the
        multi-agent switch: they have no binding, and their history lives in the
        built-in runtime, so guessing any other agent would corrupt it.
        """
        for spec in self._specs.values():
            if spec.transport == "core":
                return spec
        return None

    def describe(self) -> dict[str, Any]:
        """`agents.list` / `/api/info` payload — no secrets, no commands."""
        items = []
        for spec in self._specs.values():
            runtime = self._runtimes.get(spec.id)
            items.append(
                {
                    "id": spec.id,
                    "name": spec.label,
                    "transport": spec.transport,
                    "default": spec.default,
                    "running": runtime is not None and runtime.connected,
                    "pid": runtime.pid if runtime is not None else None,
                    "capabilities": dict(runtime.capabilities) if runtime is not None else {},
                    "error": runtime.runtime_error if runtime is not None else None,
                    "auth": self._auth_for(spec),
                }
            )
        return {"items": items, "default": self.default_spec().id}

    def _auth_for(self, spec: AgentSpec) -> dict[str, Any] | None:
        """The pending-login block for one row, or ``None`` (ADR-0006 additive).

        The in-process core profile can never require a browser login, so it is
        always ``null`` even if a lookup were supplied. An external agent is only
        ``required`` once the event stream (owned by :class:`AgentRouter`) saw an
        ``adapter.auth_required``; otherwise the row stays ``null``.
        """
        if spec.transport == "core" or self.auth_lookup is None:
            return None
        try:
            pending = self.auth_lookup(spec.id)
        except Exception as exc:  # noqa: BLE001 - a catalogue read must never 500
            log.warning("could not read auth state for %s: %s", spec.id, exc)
            return None
        if not isinstance(pending, Mapping) or pending.get("required") is not True:
            return None
        url = pending.get("url")
        if not isinstance(url, str) or not url:
            return None
        return {
            "required": True,
            "url": url,
            "method": pending.get("method"),
            "provider": pending.get("provider"),
        }

    # ------------------------------------------------------------ lifecycle
    def runtime(self, agent_id: str | None) -> RemoteRuntime:
        """The live runtime for *agent_id*, or raise — never starts anything."""
        runtime = self._runtimes.get(self.spec(agent_id).id)
        if runtime is None:
            raise AdapterFailed(
                f"agent {self.spec(agent_id).id!r} is not running; acquire it first",
                code="adapter_unavailable",
            )
        return runtime

    def running(self) -> list[str]:
        return [agent_id for agent_id, rt in self._runtimes.items() if rt.connected]

    async def acquire(self, agent_id: str | None = None) -> RemoteRuntime:
        """Start *agent_id* if needed and mark it in use until `release`."""
        spec = self.spec(agent_id)
        async with self._lock:
            self._refs[spec.id] = self._refs.get(spec.id, 0) + 1
            self._last_used[spec.id] = self._clock()
            runtime = self._runtimes.get(spec.id)
            if runtime is None:
                runtime = self._factory(spec)
                self._runtimes[spec.id] = runtime
        try:
            await runtime.start()
        except BaseException:
            # A failed start must not leak a half-open entry that every later
            # acquire would hand out again.
            async with self._lock:
                self._refs[spec.id] = max(0, self._refs.get(spec.id, 1) - 1)
                if self._runtimes.get(spec.id) is runtime:
                    self._runtimes.pop(spec.id, None)
            raise
        return runtime

    def release(self, agent_id: str | None = None) -> None:
        spec_id = self.spec(agent_id).id
        self._refs[spec_id] = max(0, self._refs.get(spec_id, 0) - 1)
        self._last_used[spec_id] = self._clock()

    def busy(self, agent_id: str) -> bool:
        """True while someone holds the agent (an in-flight turn)."""
        return self._refs.get(agent_id, 0) > 0

    async def reap(self, *, now: float | None = None) -> list[str]:
        """Stop agents nobody holds and nobody touched for `idle_timeout`."""
        moment = self._clock() if now is None else now
        stopped: list[str] = []
        async with self._lock:
            targets = [
                agent_id
                for agent_id, runtime in self._runtimes.items()
                if not self.busy(agent_id)
                and moment - self._last_used.get(agent_id, moment) >= self.idle_timeout
            ]
            runtimes = [(agent_id, self._runtimes.pop(agent_id)) for agent_id in targets]
        for agent_id, runtime in runtimes:
            try:
                await runtime.stop()
            except Exception as exc:  # a stuck agent must not block the reap
                log.warning("agent %s did not stop cleanly: %s", agent_id, exc)
            log.info("reaped idle agent %s", agent_id)
            stopped.append(agent_id)
        return stopped

    async def restart(self, agent_id: str) -> RemoteRuntime:
        """Drop a dead runtime so the next `acquire` cold-starts it again."""
        async with self._lock:
            runtime = self._runtimes.pop(self.spec(agent_id).id, None)
        if runtime is not None:
            await runtime.stop()
        return await self.acquire(agent_id)

    async def aclose(self) -> None:
        """Stop every agent; the daemon calls this on shutdown."""
        async with self._lock:
            runtimes = list(self._runtimes.items())
            self._runtimes.clear()
            self._refs.clear()
        for agent_id, runtime in runtimes:
            try:
                await runtime.stop()
            except Exception as exc:  # pragma: no cover - shutdown is best effort
                log.warning("agent %s did not stop cleanly: %s", agent_id, exc)

    # ------------------------------------------------------------- internals
    def _default_factory(self, spec: AgentSpec) -> RemoteRuntime:
        return RemoteRuntime(spec, workspace=self.workspace)


def registry_from_config(
    *,
    home: Any = None,
    environ: Mapping[str, str] | None = None,
    workspace: str | None = None,
) -> AgentRegistry | None:
    """Build a registry from `~/.nini/config.toml`, or `None` outside adapter mode."""
    from .config import resolve_agents

    specs = resolve_agents(home=home, environ=environ)
    if not specs:
        return None
    return AgentRegistry(specs, workspace=workspace)


__all__ = [
    "DEFAULT_IDLE_TIMEOUT",
    "AgentRegistry",
    "RuntimeFactory",
    "UnknownAgent",
    "registry_from_config",
]
