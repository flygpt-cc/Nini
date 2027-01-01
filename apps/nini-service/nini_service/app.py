"""FastAPI application factory for the nini-service daemon.

The factory owns the wiring only; every piece of behaviour lives in a module of
its own (stream, runtime, files, pty, watcher, routes, ws). Tests build an app with
`create_app(settings=..., runtime=...)` and never bind a port.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from nini_core.event_retention import supports_event_retention
from nini_core.identity import load_identity
from nini_core.workstation import (
    RoleConfig,
    TaskOrchestrator,
    VerificationRunner,
    WorkstationConfig,
    WorkstationStore,
    WorktreeManager,
)
from nini_protocol import PROTOCOL_VERSION

from nini_service import __version__
from nini_service.agents_api import router as agents_router
from nini_service.approvals import ApprovalPolicy, HostOnlyApprovals
from nini_service.browse_api import router as browse_router
from nini_service.config import DEFAULT_MAX_TURN_STEPS, Settings, TokenStore
from nini_service.echo_area import EchoAreaSeeder
from nini_service.errors import install_error_handlers
from nini_service.events_maintenance import run_events_maintenance_loop, runtime_store_for
from nini_service.favorites_api import FavoriteStore
from nini_service.favorites_api import router as favorites_router
from nini_service.files import FileService
from nini_service.git_api import router as git_router
from nini_service.guest_api import router as guest_router
from nini_service.guest_policy import (
    GuestAudit,
    GuestPolicy,
    check_admin_rule_coverage,
    check_route_rule_coverage,
)
from nini_service.guest_policy_api import router as guest_policy_router
from nini_service.identity_api import router as identity_router
from nini_service.imports import ImportManager
from nini_service.insights_api import router as insights_router
from nini_service.keepawake import SleepGuard
from nini_service.local_workspaces_api import router as local_workspaces_router
from nini_service.logs_api import router as logs_router
from nini_service.mcp_api import McpFacade, config_path
from nini_service.mcp_api import router as mcp_router
from nini_service.media_api import MediaManager
from nini_service.media_api import router as media_router
from nini_service.media_token import MediaTokenAudit, MediaTokenStore
from nini_service.models import mask_model_name
from nini_service.providers_api import router as providers_router
from nini_service.relay import RelayClient
from nini_service.restart_api import router as restart_router
from nini_service.routes import _pairing_admin_gate
from nini_service.routes import router as api_router
from nini_service.routines_api import RoutineScheduler, RoutineStore, publisher_for
from nini_service.routines_api import router as routines_router
from nini_service.runtime import DisabledPty, create_runtime, pty_manager_for
from nini_service.search_api import router as search_router
from nini_service.security import TokenAuthMiddleware
from nini_service.share_api import router as share_router
from nini_service.shelljobs import ShellJobManager
from nini_service.skills_api import router as skills_router
from nini_service.stream import LocalStream, build_stream
from nini_service.task_runtime import RuntimeTaskExecutor, RuntimeVerifier
from nini_service.tasks_api import router as tasks_router
from nini_service.tasks_api import workstation_publisher
from nini_service.uploads import router as uploads_router
from nini_service.usage_api import router as usage_router
from nini_service.watcher import watch_workspace
from nini_service.workspaces_api import WorkspaceRegistry
from nini_service.workspaces_api import router as workspaces_router
from nini_service.ws import router as ws_router

log = logging.getLogger("nini_service.app")


def _runtime_default_model(runtime: Any) -> str | None:
    """The runtime's current default model, or ``None`` (unconfigured / echo)."""
    try:
        info = runtime.info() if hasattr(runtime, "info") else {}
    except Exception:  # noqa: BLE001 - a probe must never stop the daemon booting
        info = {}
    model = info.get("model") if isinstance(info, dict) else None
    masked = mask_model_name(model)
    return masked if isinstance(masked, str) and masked.strip() else None


def _workstation_limits(settings: Settings) -> dict[str, int]:
    """Per-attempt caps for `WorkstationConfig` (task budget = 3 × one turn).

    Tokens/seconds follow the whole-turn ceilings (`turn_total_tokens` /
    `turn_total_seconds`); `max_turn_steps = 0` means "step guard off" for
    turns, but the workstation needs a positive per-attempt step cap, so it
    falls back to the shipped default (160).
    """
    return {
        "per_attempt_tokens": int(settings.turn_total_tokens),
        "per_attempt_seconds": int(settings.turn_total_seconds),
        "per_attempt_steps": int(settings.max_turn_steps) or DEFAULT_MAX_TURN_STEPS,
    }


def create_app(
    *,
    settings: Settings | None = None,
    runtime: Any | None = None,
    relay: RelayClient | None = None,
) -> FastAPI:
    settings = settings or Settings.from_env()
    settings.ensure_home()

    # Machine identity (docs/IDENTITY.md): stable per host + OS account, cached
    # in the OS-user-global `~/.nini/identity.json` (0600), independent of
    # NINI_HOME. `settings.home/identity.json` is only a legacy migration source.
    identity = load_identity(legacy_path=settings.home / "identity.json")

    token_store = TokenStore(settings.token_path)
    token_store.ensure()

    if runtime is None:
        runtime, runtime_source = create_runtime(settings)
    else:
        runtime_source = getattr(runtime, "kind", "injected")

    stream, stream_source = build_stream(runtime, settings)

    app = FastAPI(
        title="nini-service",
        version=__version__,
        lifespan=_lifespan,
    )
    app.state.settings = settings
    app.state.token_store = token_store
    app.state.token = token_store.read()
    # Machine identity for /api/info.user_id and server.hello.user_id. Not a
    # data key: sessions/messages keep their own ids.
    app.state.identity = identity
    app.state.runtime = runtime
    app.state.runtime_source = runtime_source
    app.state.stream = stream
    app.state.stream_source = stream_source
    # T804: a guest's `ask` capability becomes a host-only approval queue (or a
    # plain refusal when `policy.approval.mode = "deny"`). The publisher is the
    # same event stream every client follows, so the request lands on `/ws` and
    # in `?since=` replay; the scope filter hides it from every guest but its
    # requester (and the host).
    app.state.approvals = HostOnlyApprovals(
        ApprovalPolicy(
            mode=settings.guest_approval_mode,
            timeout_s=settings.guest_approval_timeout_s,
        )
    )
    app.state.approvals.bind_publisher(
        lambda type_, session, data: stream.publish(type_, session, data)
    )
    # R1 writable roots = workspace ∪ projects.path; the registry is also what
    # the session route and the PTY validate a caller's cwd against.
    app.state.workspaces = WorkspaceRegistry(settings.workspace, runtime)
    # Contract §38: favourites are daemon state (one list per machine, fanned out
    # as `favorites.changed`), not a per-browser localStorage entry any more.
    app.state.favorites = FavoriteStore(settings.favorites_path)
    # Routines (`docs/ROUTINES.md`): a prompt plus a cron plan, fired by the
    # daemon itself in a fresh session. Its own sqlite file, like favourites.
    app.state.routines = RoutineStore(settings.routines_path)
    # Built here (not in the lifespan) so a route still works under a test
    # client that never runs startup hooks; the lifespan starts/stops the loop.
    app.state.sleep_guard = SleepGuard()
    # R2.1: `?root=` on `/api/files/*` resolves through the same set; without
    # it (no parameter) the service is the workspace one, exactly as before.
    # Contract §41: the daemon's own home (`$NINI_HOME`, and the default
    # `~/.nini` it falls back to) is never a byte source, even when a project
    # row points at it — `raw()` would otherwise serve `token`/`nini.db`.
    app.state.files = FileService(
        settings.workspace,
        roots=app.state.workspaces.root_set,
        private=(settings.home, Path.home() / ".nini"),
    )
    # Contract §41.8: media elements cannot send `Authorization`, so the byte
    # pipe also accepts a short-lived, path-scoped `?mt=`. Grants are in memory
    # (a restart invalidates every URL, which is the point) and the audit ring is
    # allowlisted so a token string can never be recorded.
    app.state.media_tokens = MediaTokenStore()
    app.state.media_token_audit = MediaTokenAudit()
    # PTY stays the daemon's own (contract §25) unless the adapter owns a terminal.
    app.state.pty = pty_manager_for(runtime, settings, stream, workspaces=app.state.workspaces)
    # `/api/info.capabilities` must not advertise a PTY the daemon will refuse.
    app.state.pty_available = not isinstance(app.state.pty, DisabledPty)
    # Background `!cmd`: one POST starts it, `/ws` streams it, nothing blocks.
    # Same cwd rules as the PTY (they share `resolve_shell_cwd`), and the same
    # "the daemon owns shells" rule (§25) — an adapter that owns a terminal owns
    # background commands too, so there is nothing honest to advertise.
    app.state.shelljobs = (
        None
        if isinstance(app.state.pty, DisabledPty)
        else ShellJobManager(settings.workspace, stream, roots=app.state.workspaces.root_set)
    )
    # T794: media generation (`GET /api/media/generators`, `POST /api/media/jobs`).
    # The table is probed lazily (binaries + arkcli credential/resource) and
    # cached; `/api/info` advertises `media.generate` only while one is usable.
    app.state.media = MediaManager(
        settings.home,
        settings.workspace,
        stream,
        roots=app.state.workspaces.root_set,
        config_path=settings.home / "generators.json",
    )
    # Connectors are opt-in and optional: a broken mcp.json is recorded in
    # `state.mcp.error` (surfaced via /api/info) and never blocks the daemon.
    app.state.mcp = McpFacade(config_path(settings), runtime=runtime)
    # One import at a time; the route holds a single-flight flag (409 otherwise).
    app.state.importer = ImportManager(settings, getattr(runtime, "core_runtime", runtime))
    app.state.started_at = None
    app.state.protocol_version = PROTOCOL_VERSION
    # Background search-index maintenance (T683's bigram outbox). On by default
    # — without it a queued part is never built, so 2-char CJK queries would
    # stay on the LIKE path forever. A test that wants a deterministic LIKE
    # answer (or a deterministic backlog) turns it off before the lifespan
    # starts instead of racing the worker.
    app.state.background_search_indexer = True
    # The relay dials out (contract §14). Disabled unless a relay_url is configured.
    relay_client = relay if relay is not None else RelayClient(settings)
    app.state.relay = relay_client.bind(app)
    # Contract §43 (T824): what a relayed (guest) client may do, resolved over
    # three tiers — the code's override, the template of the user that holds the
    # code, then the shipped default. The rows live beside the sessions
    # (`guest_policy`, schema v15) and `pairing` is what maps a digest to its
    # user; a corrupt legacy `guest-policy.json` falls back to the default
    # instead of refusing to serve, and is left on disk untouched.
    app.state.guest_policy = GuestPolicy(
        settings.db_path, users=getattr(relay_client, "pairing", None)
    ).load()
    # Last 200 guest denials/asks, in memory only (audit is host-only).
    app.state.guest_audit = GuestAudit()
    # T1218: the one-time upgrade migration ran inside GuestPolicy.load(); replay
    # what it granted into the host-only audit ring so the host can see (and
    # revoke) it instead of a silent default change.
    for granted in getattr(app.state.guest_policy, "migrations", []):
        app.state.guest_audit.record(
            "guest.policy.migrated",
            {"code_id": granted.get("code_id"), "channel": None},
            granted.get("capability"),
            decision=granted.get("state"),
            by="upgrade-migration:T1218",
        )

    def _audit_host_only(request: Any, decision: str, by: str) -> None:
        """T804 rule ④: approval/denial names `by` and the triggering channel."""
        app.state.guest_audit.record(
            "permission.resolved",
            {"code_id": request.code_id, "channel": request.channel},
            request.capability,
            method=request.method,
            path=request.path,
            decision=decision,
            by=by,
        )

    app.state.approvals.bind_audit(_audit_host_only)
    # T828: the shared visitor area (`project_id="echo"`, `agent="echo"`) is
    # seeded once per install, and only while the relay is on — a machine no
    # guest can reach gets no row. The seeder reads `state.relay.enabled`
    # lazily, so turning the relay on (a restart here) is enough to catch up.
    app.state.echo_area = EchoAreaSeeder(
        runtime,
        settings.home,
        relay_enabled=lambda: bool(getattr(app.state.relay, "enabled", False)),
    )
    # Nini Agent Workstation (`/api/tasks`, `/api/roles/config`). The store is
    # constructed here but opened by the lifespan (or lazily on the first task
    # request); `enabled=False` leaves every `/api/tasks*` path unmounted (404).
    app.state.workstation_store = None
    app.state.worktree_manager = None
    app.state.task_orchestrator = None
    app.state.tasks = None
    if settings.workstation_enabled:
        workstation_store = WorkstationStore(settings.db_path)
        worktree_manager = WorktreeManager(settings.home)
        default_model = _runtime_default_model(runtime)
        workstation_config = WorkstationConfig(
            enabled=True,
            roles=RoleConfig.from_dict(settings.workstation_roles),
            allowlist=settings.workstation_allowlist,
            default_model=default_model,
            **_workstation_limits(settings),
        )
        # One executor, one verifier: each call opens a fresh runtime session;
        # the verifier never receives the executor's transcript.
        task_executor = RuntimeTaskExecutor(runtime, default_model=default_model)
        task_verifier = RuntimeVerifier(runtime, default_model=default_model)
        app.state.workstation_store = workstation_store
        app.state.worktree_manager = worktree_manager
        app.state.task_orchestrator = TaskOrchestrator(
            workstation_store,
            git=worktree_manager,
            verification=VerificationRunner(
                workstation_store, config=workstation_config, verifier=task_verifier
            ),
            executor=task_executor,
            verifier=task_verifier,
            config=workstation_config,
            publish=workstation_publisher(stream),
            home=settings.home,
        )
        # Convenience alias for routes/tests that read `app.state.tasks`.
        app.state.tasks = app.state.task_orchestrator
    # Routines built after the workstation so a `taskMode` routine can create a
    # Task (`task_orchestrator=None` when the workstation is disabled -> the
    # routine falls back to the plain session path).
    app.state.routine_scheduler = RoutineScheduler(
        app.state.routines,
        runtime,
        publish=publisher_for(stream),
        tick_s=settings.routines_tick_s,
        keepawake=app.state.sleep_guard,
        task_orchestrator=app.state.task_orchestrator,
    )

    install_error_handlers(app)
    # Added first => runs inside CORS, so preflight and 401s both get headers.
    app.add_middleware(
        TokenAuthMiddleware,
        token_store=token_store,
        media_audit=app.state.media_token_audit,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["*"],
        # T1412: a public HTTPS console (`https://nini.flygpt.cc/console`) that
        # dials the local daemon on 127.0.0.1 is a Private Network Access
        # request; Chrome sends
        # `Access-Control-Request-Private-Network: true` on the preflight and
        # Starlette rejects it with 400 unless this is enabled. No-op for
        # ordinary preflights that omit that request header.
        allow_private_network=True,
        max_age=600,
    )
    app.include_router(api_router)
    if app.state.task_orchestrator is not None:
        # Agent Workstation: `/api/tasks*` + `/api/roles/config`. Host-only
        # (no `ROUTE_RULES` entry exists: a guest is denied by the allow-list
        # default, §43). `/api/tasks/snapshot` and `/api/tasks/cleanup` are
        # registered before `/api/tasks/{task_id}` inside the router.
        app.include_router(tasks_router)
    # `GET /api/search` (transcript full-text search). Its own module because it
    # needs a store-level index, not another CRUD route; the path is new, so it
    # collides with nothing in `api_router`.
    app.include_router(search_router)
    # `agents.manage`: GET /api/agents/presets, POST /api/agents,
    # DELETE /api/agents/{id}. `GET /api/agents` (the catalogue) stays in
    # `api_router`; none of these paths collide with it.
    app.include_router(agents_router)
    app.include_router(insights_router)
    # T823: `GET /api/usage/stats` (contract §55) reads the same local
    # `console_calls` table as the insights boards; absent in adapter mode.
    app.include_router(usage_router)
    app.include_router(restart_router, dependencies=[Depends(_pairing_admin_gate)])
    app.include_router(workspaces_router)
    # Contract §43: host-only guest-policy read/write + the denial audit.
    app.include_router(guest_policy_router)
    # Contract §43.9: host-only guest roster (people, their codes, their role).
    app.include_router(guest_router)
    # `GET/POST/DELETE /api/favorites` (§38): the shared favourite list. Path does
    # not collide with anything in `api_router` (no `/api/favorites` there).
    app.include_router(favorites_router)
    # `GET/POST/PATCH/DELETE /api/routines` + `POST …/run`. Host-only by the
    # allow-list default (§43): no `ROUTE_RULES` entry, so a guest is denied.
    app.include_router(routines_router)
    app.include_router(providers_router)
    app.include_router(mcp_router)
    app.include_router(identity_router, dependencies=[Depends(_pairing_admin_gate)])
    app.include_router(logs_router)
    app.include_router(local_workspaces_router)
    app.include_router(browse_router)
    app.include_router(git_router)
    app.include_router(skills_router)
    app.include_router(uploads_router)
    # `POST /api/share` + `DELETE /api/share/{id}` (T1335): public read-only
    # HTML snapshots in TOS. Unmapped in `ROUTE_RULES`, so guests are denied by
    # the allow-list default; the host (and host-level actor) may share.
    app.include_router(share_router)
    # `/api/media/generators` + `/api/media/jobs` (contract §50). Included after
    # `api_router` because no path here exists in it.
    app.include_router(media_router)
    app.include_router(ws_router)
    # T897 / T1301: one admin table for RPC + REST; a relay / service / import /
    # identity route outside it fails boot.
    check_admin_rule_coverage([*api_router.routes, *restart_router.routes, *identity_router.routes])
    # T1211: every guest allow rule must match a mounted route — a dead rule
    # fails boot instead of waiting for a route to land under its path.
    check_route_rule_coverage(app.routes)

    @app.get("/health")
    async def health() -> dict[str, object]:
        return {"ok": True, "name": settings.name, "version": __version__}

    return app


@contextlib.asynccontextmanager
async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
    state = app.state
    settings: Settings = state.settings
    stream = state.stream

    settings.ensure_home()
    await stream.start()
    await state.favorites.start()
    await state.routines.start()
    if settings.routines_tick_s > 0:
        await state.routine_scheduler.start()
    state.started_at = time.monotonic()
    with contextlib.suppress(Exception):
        await state.relay.start()

    pump: asyncio.Task[None] | None = None
    if isinstance(stream, LocalStream):
        # The local log only sees the stub's events because we relay them here;
        # with a core runtime the bus *is* the log and needs no relay.
        pump = asyncio.create_task(_pump_events(state))
    await state.runtime.start()
    # T828: seed the shared visitor area once the store is open. It runs before
    # `yield`, so the first guest to connect after boot already has somewhere to
    # post; a seed failure is logged and retried on the next boot, never fatal.
    try:
        await state.echo_area.ensure()
    except Exception:  # noqa: BLE001 - a visitor area must never block the daemon
        log.exception("could not seed the shared visitor area")
    # T794: probe media generators once, off the event loop, so the first
    # `/api/info` already carries (or omits) `media.generate` honestly.
    with contextlib.suppress(Exception):
        await state.media.ensure_probed()
    # Connectors start after the runtime so a slow/hanging MCP server only
    # delays optional features; start_all() never raises.
    await state.mcp.start()
    # Agent Workstation: open its store (idempotent; `start()` also re-opens).
    # A corrupt/unwritable db must not stop the daemon: log it and let
    # `/api/tasks` answer 503 until the file is fixed.
    if getattr(state, "task_orchestrator", None) is not None:
        try:
            await state.task_orchestrator.start()
        except Exception:  # noqa: BLE001 - workstation trouble never blocks boot
            log.exception("task workstation failed to start; /api/tasks will answer 503")

    stop_watch = asyncio.Event()
    watcher: asyncio.Task[None] | None = None
    if settings.watch_files:
        watcher = asyncio.create_task(
            watch_workspace(settings.workspace, stream, stop_event=stop_watch)
        )
    # The CJK 2-char index (T683) is built *behind* the writer, never in it: a
    # `parts` write only queues a rowid (≈19 µs), and this task pays the body
    # generation in ≤ 8 ms batches. Without it the queue never drains, which is
    # correct but slow — 2-char queries would stay on the LIKE path forever, so
    # a runtime that cannot run it (adapter, stub) simply has no bigram index.
    stop_index = asyncio.Event()
    indexer: asyncio.Task[None] | None = None
    runtime_store = runtime_store_for(state.runtime)
    run_indexer = getattr(runtime_store, "run_bigram_indexer", None)
    if callable(run_indexer) and getattr(state, "background_search_indexer", True):
        indexer = asyncio.create_task(run_indexer(stop_index))
    # T1392: archive + trim old streaming `part.delta`/`part.updated` events.
    # Started after the runtime so the store is open; a stub / adapter / memory
    # store has no sqlite `events` capability and is skipped. The task waits
    # its startup delay before the first pass, so boot stays non-blocking.
    stop_events_maint = asyncio.Event()
    events_maint: asyncio.Task[None] | None = None
    events_store = runtime_store
    if settings.events_maintenance and supports_event_retention(events_store):
        events_maint = asyncio.create_task(
            run_events_maintenance_loop(events_store, settings, stop_events_maint),
            name="events-maintenance",
        )
    state.events_maintenance_task = events_maint
    try:
        yield
    finally:
        stop_events_maint.set()
        if events_maint is not None:
            events_maint.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await events_maint
        stop_index.set()
        if indexer is not None:
            indexer.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await indexer
        stop_watch.set()
        if watcher is not None:
            watcher.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await watcher
        with contextlib.suppress(Exception):
            await state.relay.stop()
        # T824: the guest tables live in `nini.db`; closing the two connections
        # checkpoints the WAL instead of leaving it for the next boot to recover.
        with contextlib.suppress(Exception):
            pairing = getattr(state.relay, "pairing", None)
            if pairing is not None:
                pairing.close()
        with contextlib.suppress(Exception):
            state.guest_policy.close()
        if pump is not None:
            pump.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await pump
        with contextlib.suppress(Exception):
            await state.pty.stop_all()
        if getattr(state, "shelljobs", None) is not None:
            with contextlib.suppress(Exception):
                await state.shelljobs.stop_all()
        with contextlib.suppress(Exception):
            await state.media.stop_all()
        with contextlib.suppress(Exception):
            await state.mcp.stop()
        # Agent Workstation: cancel background task runs and close the store
        # before the runtime/stream go away (an in-flight executor aborts its
        # own session).
        if getattr(state, "task_orchestrator", None) is not None:
            with contextlib.suppress(Exception):
                await state.task_orchestrator.close()
        with contextlib.suppress(Exception):
            await state.runtime.stop()
        with contextlib.suppress(Exception):
            await state.routine_scheduler.stop()
        with contextlib.suppress(Exception):
            await state.routines.stop()
        with contextlib.suppress(Exception):
            await state.favorites.stop()
        with contextlib.suppress(Exception):
            await stream.stop()


async def _pump_events(state: Any) -> None:
    """Forward stub-runtime events into the local log (bus assigns the sequence)."""
    stream = state.stream
    try:
        async for event in state.runtime.subscribe():
            await stream.publish(
                event.get("type", "unknown"),
                event.get("session"),
                event.get("data") or {},
                agent=event.get("agent"),
            )
    except asyncio.CancelledError:
        raise
    except RuntimeError:
        return  # stream went away during shutdown


def __getattr__(name: str) -> Any:
    """`uvicorn nini_service.app:app` support without import-time side effects."""
    if name == "app":
        return create_app()
    raise AttributeError(name)
