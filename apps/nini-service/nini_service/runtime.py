"""Resolve the runtime: `nini_core` when it exists, the in-repo stub otherwise.

Contract §9 fixes the seam. `nini-core` has not shipped `nini_core.api` yet, so
the daemon must still boot: we import lazily, filter the constructor kwargs to
whatever the real class accepts, and degrade to `runtime_stub.MemoryRuntime` with
a warning. `/api/info` reports which one is live.
"""

from __future__ import annotations

import inspect
import logging
import os
from typing import Any

from nini_service.config import Settings
from nini_service.errors import ApiError
from nini_service.runtime_stub import MemoryRuntime

log = logging.getLogger("nini_service.runtime")

STUB_MODES = {"stub", "memory", "fake"}
ADAPTER_MODE = "adapter"


def create_runtime(settings: Settings) -> tuple[object, str]:
    """Return `(runtime, source)`; source is `adapter`, `nini_core` or `stub`."""
    mode = os.environ.get("NINI_RUNTIME", "").strip().lower()
    if mode in STUB_MODES:
        return _stub(settings), "stub"
    adapter = _adapter(settings, forced=mode == ADAPTER_MODE)
    if adapter is not None:
        return adapter
    runtime = _core_runtime(settings)
    if runtime is None:
        return _stub(settings), "stub"
    log.info("using %s from nini_core", type(runtime).__name__)
    return runtime, "nini_core"


def _core_runtime(settings: Settings) -> object | None:
    """Build the in-process `SqliteRuntime`, or `None` when nini-core is absent."""
    try:
        from nini_core.api import SqliteRuntime as CoreRuntime  # type: ignore[attr-defined]
    except Exception as exc:  # ImportError, but also a half-written module
        log.info("nini_core.api unavailable (%s); using in-process runtime stub", exc)
        return None
    return _instantiate(CoreRuntime, settings)


def _stub(settings: Settings) -> MemoryRuntime:
    return MemoryRuntime(workspace=settings.workspace, db_path=settings.local_db_path)


#: Candidate kwargs that a class declaring ``**kwargs`` is trusted to forward.
#: `SqliteRuntime(db_path, *, workspace, provider, **kwargs)` passes the rest to
#: `RuntimeBase`, so the context budget must survive the signature filter.
TRANSPARENT_KWARGS = (
    "context_messages",
    "context_chars",
    "tool_output_chars",
    "max_iterations",
    "max_auto_continues",
    "max_turn_steps",
    "fallback_model",
    "turn_budget_seconds",
    "turn_budget_tokens",
    "auto_continue_on_budget",
    "turn_total_seconds",
    "turn_total_tokens",
    "skills_home",
    "nini_home",
    "uploads_dir",
    "skill_sources",
    # Workspace identity files (docs/IDENTITY-FILES.md): `<settings.home>` holds
    # IDENTITY.md / SOUL.md / USER.md / MEMORY.md.
    "identity_home",
)


#: T1383 additions an older core's `RuntimeBase` may not accept yet.
_EXTENDED_TURN_KWARGS = ("auto_continue_on_budget", "turn_total_seconds", "turn_total_tokens")
#: Newer optional core kwargs dropped together when an older core refuses them.
_OPTIONAL_CORE_KWARGS = (*_EXTENDED_TURN_KWARGS, "nini_home", "fallback_model")


def _skill_sources(settings: Settings) -> list[Any]:
    """``NINI_SKILL_REMOTES`` → live ``HttpSkillSource`` objects (may be empty)."""

    raw = getattr(settings, "skill_remotes", "")
    if not raw:
        return []
    try:
        from nini_core.skill_remote import sources_from_config
    except Exception:  # pragma: no cover - older nini-core without remotes
        log.warning("nini_core.skill_remote is unavailable; remote skills are disabled")
        return []
    return sources_from_config(
        raw,
        ttl=settings.skill_remote_ttl,
        timeout=settings.skill_remote_timeout,
        cache_dir=settings.home / "skills-cache",
    )


def _instantiate(cls: object, settings: Settings) -> object | None:
    candidates = {
        "workspace": str(settings.workspace),
        "root": str(settings.workspace),
        "cwd": str(settings.workspace),
        "db_path": settings.db_path,
        "path": settings.db_path,
        "database": settings.db_path,
        # Bounded context knobs (`nini_core.context.ContextBudget`).
        "context_messages": settings.context_messages,
        "context_chars": settings.context_chars,
        "tool_output_chars": settings.tool_output_chars,
        # Contract §34: checkpoint interval + automatic continuations + budgets.
        "max_iterations": settings.max_iterations,
        "max_auto_continues": settings.max_auto_continues,
        "max_turn_steps": settings.max_turn_steps,
        # 2026-12-31 stop-loss: provider/model fallback reference (empty = off).
        "fallback_model": settings.fallback_model,
        "turn_budget_seconds": settings.turn_budget_seconds,
        "turn_budget_tokens": settings.turn_budget_tokens,
        # Whether a budget/step checkpoint continues the turn automatically.
        "auto_continue_on_budget": settings.auto_continue_on_budget,
        "turn_total_seconds": settings.turn_total_seconds,
        "turn_total_tokens": settings.turn_total_tokens,
        # `@skill:` expansion must read the same `<home>/skills` the daemon's
        # `/api/skills` scans (important when the daemon runs with `--home`).
        "skills_home": str(settings.home),
        # Data home for the trusted-root auto-approval policy + scratch dir.
        "nini_home": str(settings.home),
        # Workspace identity files live in the same home (docs/IDENTITY-FILES.md).
        "identity_home": str(settings.home),
        # `POST /api/uploads` stores `<sha256>.<ext>` here; the agent reads the
        # same directory so a direct-transport attachment resolves to its bytes.
        "uploads_dir": settings.home / "uploads",
        # Remote skill catalogues (ADR-0004 §4.4). Parsed here so the runtime
        # receives ready objects: core must not read the daemon's env.
        "skill_sources": _skill_sources(settings),
    }
    try:
        signature = inspect.signature(cls)  # type: ignore[arg-type]
        forwarded = any(
            parameter.kind is inspect.Parameter.VAR_KEYWORD
            for parameter in signature.parameters.values()
        )
        kwargs = {
            name: value
            for name, value in candidates.items()
            if (
                name in signature.parameters
                and signature.parameters[name].kind
                in {inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY}
            )
            or (forwarded and name in TRANSPARENT_KWARGS)
        }
    except Exception as exc:
        log.warning("could not construct nini_core runtime (%s); falling back to stub", exc)
        return None
    try:
        return cls(**kwargs)  # type: ignore[operator]
    except TypeError as exc:
        # T1383 knobs are forwarded through `**kwargs`; a core build that
        # predates them raises `unexpected keyword argument`. Drop only those
        # newer keys and retry once, so a newer daemon still runs an older core
        # (the daemon's `/api/info` carries the configured values meanwhile).
        missing = [name for name in _OPTIONAL_CORE_KWARGS if name in kwargs]
        if missing and "unexpected keyword argument" in str(exc):
            trimmed = {key: value for key, value in kwargs.items() if key not in missing}
            log.info("nini_core runtime predates %s; constructing without them", ", ".join(missing))
            try:
                return cls(**trimmed)  # type: ignore[operator]
            except Exception as retry_exc:
                log.warning(
                    "could not construct nini_core runtime (%s); falling back to stub", retry_exc
                )
                return None
        log.warning("could not construct nini_core runtime (%s); falling back to stub", exc)
        return None
    except Exception as exc:
        log.warning("could not construct nini_core runtime (%s); falling back to stub", exc)
        return None


# ---------------------------------------------------------------------------
# Adapter runtime (contract §25): any Personal Agent that speaks the 9 methods
# ---------------------------------------------------------------------------


def _adapter(settings: Settings, *, forced: bool) -> tuple[object, str] | None:
    """Build a `RemoteRuntime`, or `None` when the daemon is not in adapter mode.

    Adapter mode is on when ``NINI_RUNTIME=adapter`` or ``[runtime] kind="adapter"``
    in ``$NINI_HOME/config.toml``. The handshake is probed *before* committing:
    a broken adapter must fail loudly (ERROR log + `runtime_error` on
    `/api/info`), never leave a daemon that answers 503 to every request.
    """
    try:
        from nini_adapter.config import resolve_agents
        from nini_adapter.errors import AdapterConfigError
        from nini_adapter.remote import RemoteRuntime, probe_sync
        from nini_adapter.session_cache import FILE_NAME as SESSIONS_FILE
    except Exception as exc:  # SDK not installed (pip/uv without the workspace)
        if not forced:
            return None
        return _degraded(settings, f"nini-adapter is not installed: {exc}")

    try:
        specs = resolve_agents(home=settings.home)
    except AdapterConfigError as exc:
        return _degraded(settings, f"adapter config is unusable: {exc}")
    except Exception as exc:  # pragma: no cover - unreadable config file
        return _degraded(settings, f"adapter config could not be read: {exc}")
    # ADR-0006: more than one profile means the daemon routes by session binding.
    # One profile keeps the pre-multi-agent `RemoteRuntime` path byte for byte —
    # except a lone `transport = "core"` profile, which is the built-in runtime
    # with no adapter to probe.
    if len(specs) > 1:
        return _multi_adapter(settings, specs)
    spec = specs[0] if specs else None
    if spec is not None and spec.transport == "core":
        runtime = _core_runtime(settings)
        if runtime is None:
            return _degraded(
                settings,
                'transport = "core" is configured but nini_core.api is unavailable',
            )
        log.info("using the built-in runtime for core profile %s", spec.label)
        return runtime, "nini_core"
    if spec is None:
        if not forced:
            return None
        return _degraded(
            settings,
            "NINI_RUNTIME=adapter but neither command nor url is configured "
            "([runtime] in config.toml, or NINI_ADAPTER_CMD / NINI_ADAPTER_URL)",
        )

    try:
        info = probe_sync(spec, workspace=str(settings.workspace)) or {}
    except Exception as exc:
        return _degraded(settings, f"adapter handshake failed for {spec.describe()!r}: {exc}")
    runtime = RemoteRuntime(
        spec,
        workspace=str(settings.workspace),
        capabilities=info.get("capabilities") or {},
        # T1007: with one profile there is no router to persist the guest that
        # created a session (T845), so the runtime itself keeps that fact in
        # the same `agent_sessions.json` the router would use. Without this a
        # restart dropped the owner and the guest's own session answered 404.
        owners_path=settings.home / SESSIONS_FILE,
    )
    log.info(
        "using adapter runtime %s (%s, transport=%s)",
        info.get("name") or spec.describe(),
        spec.command or spec.url,
        spec.transport,
    )
    return runtime, ADAPTER_MODE


def _multi_adapter(settings: Settings, specs: list[Any]) -> tuple[object, str]:
    """Several profiles: one `AgentRegistry` behind an `AgentRouter` (ADR-0006).

    The default profile is probed first so a broken adapter is still a loud
    startup error (the same rule as the single-agent path). Session → agent
    bindings persist to ``<home>/agents.json``; the agents' own stores remain the
    source of truth for session rows, and the router stamps ``Session.agent``.

    ``transport = "core"`` profiles are served by the daemon's own
    `SqliteRuntime`, wrapped in `CoreAgentRuntime`. It is built once here (not
    per acquire) so the core bus, provider and store survive idle reaping; the
    factory hands every acquire the same wrapper target.
    """
    from nini_adapter.registry import AgentRegistry
    from nini_adapter.remote import RemoteRuntime, probe_sync
    from nini_adapter.router import AgentRouter, SessionBindings

    from nini_service.core_agent import CoreAgentRuntime

    default = next((spec for spec in specs if spec.default), specs[0])
    core_spec = next((spec for spec in specs if spec.transport == "core"), None)
    core_runtime = None
    if core_spec is not None:
        core_runtime = _core_runtime(settings)
        if core_runtime is None:
            return _degraded(
                settings,
                f'adapter profile {core_spec.id!r} uses transport = "core" '
                "but nini_core.api is unavailable",
            )
    # Warm-check the default only when it is an external adapter; the built-in
    # runtime has no handshake to fail.
    if default.transport != "core":
        try:
            probe_sync(default, workspace=str(settings.workspace))
        except Exception as exc:
            return _degraded(
                settings, f"adapter handshake failed for {default.describe()!r}: {exc}"
            )

    def factory(spec: Any) -> Any:
        if spec.transport == "core":
            return CoreAgentRuntime(core_runtime, spec)
        # No ``owners_path`` here (T1007/T1038): the router's `sessions_cache` is
        # the live owner of ``agent_sessions.json`` in this topology, and it
        # stamps ``owner_code_id`` on create itself. The *file* tolerates a
        # second writer (each write merges over a fresh read —
        # `SessionMetaCache.flush`), but a `RemoteRuntime` seeds its in-memory
        # owner map once at construction, so wiring a second one in would answer
        # reads from a stale snapshot. One writer, one reader: the router.
        return RemoteRuntime(spec, workspace=str(settings.workspace))

    registry = AgentRegistry(specs, workspace=str(settings.workspace), factory=factory)
    router = AgentRouter(
        registry,
        bindings=SessionBindings(settings.home / "agents.json"),
        workspace=str(settings.workspace),
    )
    # The importer writes to the core store; expose the raw runtime it wraps so
    # `app.state.importer` can reach `.store` in adapter (multi-agent) mode too.
    if core_runtime is not None:
        router.core_runtime = core_runtime  # type: ignore[attr-defined]
    log.info(
        "using multi-agent router (%s; default %s)",
        ", ".join(spec.id for spec in specs),
        default.id,
    )
    return router, ADAPTER_MODE


def _degraded(settings: Settings, message: str) -> tuple[object, str]:
    """Fall back to the stub, but make the reason impossible to miss."""
    log.error("adapter runtime unavailable: %s; falling back to the in-process stub", message)
    runtime = _stub(settings)
    runtime.runtime_error = message  # surfaced by GET /api/info
    return runtime, "stub"


class DisabledPty:
    """PTY endpoints answer 501 while the adapter owns the terminal (contract §25).

    `capabilities.pty=true` means the *agent* has a shell. Proxying it would need
    a PTY method the 9-method protocol does not define, so the daemon refuses
    instead of opening a second, unrelated shell in the same workspace.
    """

    def __init__(self, reason: str) -> None:
        self.reason = reason

    async def create(self, *args: Any, **kwargs: Any) -> Any:
        raise ApiError(501, "pty_unsupported", self.reason)

    def list(self) -> list[dict[str, Any]]:
        return []

    async def close(self, pty_id: str) -> None:
        return None

    async def stop_all(self) -> None:
        return None


def pty_manager_for(
    runtime: object, settings: Settings, stream: object, *, workspaces: object | None = None
) -> object:
    """Who owns the PTY: the daemon, unless the adapter says it owns one (§25)."""
    supports = getattr(runtime, "supports_pty", None)
    if supports is True:
        return DisabledPty(
            "this adapter declares capabilities.pty=true (the agent owns its terminal); "
            "PTY proxying is not part of adapter protocol v1"
        )
    from nini_service.pty import PtyManager

    # R1: a terminal may open in any registered project root (not just the
    # workspace), so the manager asks the registry for the current RootSet.
    roots = getattr(workspaces, "root_set", None)
    return PtyManager(settings.workspace, stream, roots=roots)
