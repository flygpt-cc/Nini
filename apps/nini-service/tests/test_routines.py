"""Routines (`docs/ROUTINES.md`): a prompt plus a cron plan, fired by the daemon.

The behaviour pinned here is the part a user would notice going wrong:

* a routine fires in a **new session** titled `routine: <name>` and the prompt
  is that session's first message;
* `last_fired_at` is durable — a second `tick()` on the same slot runs nothing;
* every slot missed while the daemon was down collapses into **one** firing;
* a failing run still moves `last_fired_at` and records `lastError`, so it is
  not retried every tick forever;
* a new routine never backfills: creating one at 09:00 for an 08:00 schedule
  does not fire until tomorrow;
* the routes are host-only (no `ROUTE_RULES` entry ⇒ guests are denied).
"""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.guest_policy import required_capabilities
from nini_service.keepawake import SleepGuard
from nini_service.routines_api import RoutineScheduler, RoutineStore
from nini_service.runtime_stub import MemoryRuntime


def _make_app(tmp_path: Path, workspace: Path) -> Any:
    """A daemon with its own home; `e2e="off"` and no relay, as tests do."""
    return create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, e2e="off"),
        runtime=MemoryRuntime(workspace=workspace),
    )


def _client(app: Any) -> TestClient:
    """The host client: the bearer token is what the allow-list gates."""
    client = TestClient(app, raise_server_exceptions=False)
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


def _create(client: TestClient, **overrides: Any) -> dict[str, Any]:
    body = {
        "name": "morning",
        "schedule": "0 8 * * 1-5",
        "prompt": "greet me with my open todos",
        # The one-time acknowledgement a routine cannot be created without.
        "acknowledged": True,
    }
    body.update(overrides)
    response = client.post("/api/routines", json=body)
    assert response.status_code == 200, response.text
    return response.json()["routine"]


# ------------------------------------------------------------------- the API
def test_creating_without_the_acknowledgement_is_422(tmp_path: Path, workspace: Path) -> None:
    """No acknowledgement, no routine: an un-approved routine can never finish."""
    app = _make_app(tmp_path, workspace)
    client = _client(app)
    response = client.post(
        "/api/routines",
        json={"name": "unsafe", "schedule": "0 8 * * *", "prompt": "hi"},
    )
    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "routine_acknowledgement_required"
    assert body["details"]["field"] == "acknowledged"
    assert client.get("/api/routines").json()["items"] == []


def test_a_routine_round_trips_and_reports_its_next_slot(tmp_path: Path, workspace: Path) -> None:
    app = _make_app(tmp_path, workspace)
    with _client(app) as client:
        created = _create(client)
        assert created["id"].startswith("rtn_")
        assert created["enabled"] is True
        assert created["lastFiredAt"] is not None
        assert created["lastSessionId"] is None
        assert created["nextFireAt"] is not None
        listed = client.get("/api/routines").json()
        assert [item["id"] for item in listed["items"]] == [created["id"]]
        assert listed["total"] == 1

        patched = client.patch(f"/api/routines/{created['id']}", json={"enabled": False}).json()[
            "routine"
        ]
        assert patched["enabled"] is False
        # A disabled routine has no next slot to advertise.
        assert patched["nextFireAt"] is None
        assert client.get("/api/routines").json()["items"][0]["enabled"] is False

        removed = client.delete(f"/api/routines/{created['id']}").json()
        assert removed == {"ok": True, "removed": True}
        assert client.get("/api/routines").json()["total"] == 0
        assert client.delete(f"/api/routines/{created['id']}").json()["removed"] is False


def test_bad_writes_are_422_and_name_the_field(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    with _client(app) as client:
        bad = [
            {"name": "", "schedule": "0 8 * * *", "prompt": "x", "acknowledged": True},
            {"name": "n", "schedule": "0 8 * *", "prompt": "x", "acknowledged": True},
            {"name": "n", "schedule": "0 25 * * *", "prompt": "x", "acknowledged": True},
            {"name": "n", "schedule": "0 8 * * *", "prompt": "   ", "acknowledged": True},
        ]
        for body in bad:
            response = client.post("/api/routines", json=body)
            assert response.status_code == 422, (body, response.text)
            assert response.json()["code"] == "unprocessable"
        missing = client.patch("/api/routines/rtn_nope", json={"name": "x"})
        assert missing.status_code == 404
        assert client.post("/api/routines/rtn_nope/run").status_code == 404


def test_the_expression_is_stored_normalised(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    with _client(app) as client:
        created = _create(client, schedule="  0   8 *  *  1-5 ")
        assert created["schedule"] == "0 8 * * 1-5"


def test_an_oversized_prompt_is_refused_with_its_own_code(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    with _client(app) as client:
        response = client.post(
            "/api/routines",
            json={
                "name": "big",
                "schedule": "0 8 * * *",
                "prompt": "x" * (64 * 1024 + 1),
                "acknowledged": True,
            },
        )
        assert response.status_code == 422
        body = response.json()
        assert body["code"] == "routine_prompt_too_large"
        assert body["details"] == {"limit": 64 * 1024, "actual": 64 * 1024 + 1}


def test_routines_are_host_only(tmp_path, workspace) -> None:
    """No `ROUTE_RULES` rule covers `/api/routines` ⇒ a guest is denied (§43)."""
    for method, path in (
        ("GET", "/api/routines"),
        ("POST", "/api/routines"),
        ("PATCH", "/api/routines/rtn_1"),
        ("DELETE", "/api/routines/rtn_1"),
        ("POST", "/api/routines/rtn_1/run"),
        ("GET", "/api/routines/rtn_1/runs"),
    ):
        assert required_capabilities(method, path) is None


@pytest.mark.asyncio
async def test_guests_see_the_routines_bits_but_still_get_no_route(
    tmp_path: Path, workspace: Path
) -> None:
    """Decision: advertise the bits to every actor, deny the route to guests.

    `/api/info.capabilities` describes *the daemon* and stays byte-identical for
    host and guest (T824), so `routines` / `routines.scheduler` reach a guest
    too. The routes themselves stay host-only (no `ROUTE_RULES` entry), and the
    guest's own `effective` matrix carries no routines bit: `GET /api/routines`
    is a `403 guest_forbidden`.
    """
    from test_guest_policy import guest_harness

    async with guest_harness(workspace, tmp_path / "home") as b:
        info = await b.rpc("GET", "/api/info")
        assert info["status"] == 200, info
        caps = info["body"]["capabilities"]
        assert "routines" in caps and "routines.scheduler" in caps
        effective = info["body"]["effective"]["capabilities"]
        assert not any(cap.startswith("routines") for cap in effective), effective
        denied = await b.rpc("GET", "/api/routines")
        assert denied["status"] == 403, denied
        assert denied["body"]["code"] == "guest_forbidden", denied


def test_info_advertises_routines_and_the_scheduler(tmp_path, workspace) -> None:
    """§21.8: no bit ⇒ no entry. Both bits appear on a daemon with a running tick."""
    app = _make_app(tmp_path, workspace)
    with _client(app) as client:
        caps = client.get("/api/info").json()["capabilities"]
    assert "routines" in caps
    assert "routines.scheduler" in caps


def test_the_scheduler_bit_is_honest_when_the_tick_is_off(tmp_path, workspace) -> None:
    """`routines_tick_s=0` still serves CRUD and `…/run`, but never fires by itself."""
    app = create_app(
        settings=Settings(
            home=tmp_path / "home", workspace=workspace, e2e="off", routines_tick_s=0
        ),
        runtime=MemoryRuntime(workspace=workspace),
    )
    with _client(app) as client:
        caps = client.get("/api/info").json()["capabilities"]
    assert "routines" in caps
    assert "routines.scheduler" not in caps


def test_the_run_ledger_is_an_endpoint_and_404s_on_an_unknown_id(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    with _client(app) as client:
        created = client.post(
            "/api/routines",
            json={
                "name": "ledger",
                "schedule": "0 8 * * *",
                "prompt": "hi",
                "acknowledged": True,
            },
        ).json()["routine"]
        response = client.get(f"/api/routines/{created['id']}/runs")
        assert response.status_code == 200
        assert response.json() == {"items": [], "total": 0}
        missing = client.get("/api/routines/rtn_nope/runs")
        assert missing.status_code == 404


# -------------------------------------------------------------- the scheduler
@pytest.mark.asyncio
async def test_a_firing_creates_a_new_session_with_the_prompt(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    store: RoutineStore = app.state.routines
    await store.start()
    try:
        created = await store.create(
            {
                "name": "triage",
                "schedule": "0 8 * * 1-5",
                "prompt": "triage my inbox",
                "cwd": None,
                "model": None,
                "enabled": 1,
            }
        )
        scheduler = RoutineScheduler(store, app.state.runtime, tick_s=0)
        fired = await scheduler.fire(created["id"])
        assert fired is not None and fired["lastError"] is None
        session_id = fired["lastSessionId"]
        assert session_id
        # It is a *new* session: a second firing opens a different one.
        second = await scheduler.fire(created["id"])
        assert second is not None and second["lastSessionId"] != session_id
        session = await app.state.runtime.get_session(session_id)
        assert session is not None
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_a_tick_fires_once_per_slot_and_coalesces_missed_slots(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    store: RoutineStore = app.state.routines
    await store.start()
    try:
        clock = {"at": datetime(2026, 12, 23, 7, 0, 0)}
        # The store stamps `lastFiredAt` at creation from its own clock; it has
        # to be the same fake clock the scheduler reads, or "created before the
        # slot" is a lie about a 2026-12-23 routine created in real `now()`.
        store.clock = lambda: clock["at"]
        created = await store.create(
            {
                "name": "daily",
                "schedule": "0 8 * * *",
                "prompt": "daily digest",
                "cwd": None,
                "model": None,
                "enabled": 1,
            }
        )
        scheduler = RoutineScheduler(store, app.state.runtime, tick_s=0, clock=lambda: clock["at"])
        # 07:00 — the 08:00 slot has not arrived and nothing before it either.
        assert await scheduler.tick() == []

        clock["at"] = datetime(2026, 12, 23, 8, 0, 30)
        first = await scheduler.tick()
        assert [item["id"] for item in first] == [created["id"]]
        # Same slot on the next tick: nothing.
        clock["at"] = datetime(2026, 12, 23, 8, 1, 0)
        assert await scheduler.tick() == []

        # The daemon is "down" for three days; two slots pass unnoticed.
        clock["at"] = datetime(2026, 12, 26, 9, 0, 0)
        caught_up = await scheduler.tick()
        assert [item["id"] for item in caught_up] == [created["id"]]
        # ... and that one catch-up run is all: the missed days do not each fire.
        assert await scheduler.tick() == []
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_a_new_routine_does_not_backfill_an_earlier_slot(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    store: RoutineStore = app.state.routines
    await store.start()
    try:
        store.clock = lambda: datetime(2026, 12, 23, 9, 0, 0)
        created = await store.create(
            {
                "name": "late",
                "schedule": "0 8 * * *",
                "prompt": "x",
                "cwd": None,
                "model": None,
                "enabled": 1,
            }
        )
        scheduler = RoutineScheduler(
            store,
            app.state.runtime,
            tick_s=0,
            clock=lambda: datetime(2026, 12, 23, 9, 0, 0),
        )
        # Created at 09:00 (creation stamps `last_fired_at = now`); the 08:00
        # slot predates it, so the same afternoon's tick fires nothing.
        assert await scheduler.tick() == []
        assert (await store.get(created["id"]))["lastSessionId"] is None
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_a_failing_run_still_moves_last_fired_and_records_the_error(
    tmp_path, workspace
) -> None:
    app = _make_app(tmp_path, workspace)
    store: RoutineStore = app.state.routines
    await store.start()

    class Broken:
        async def create_session(self, **_: Any) -> Any:
            raise RuntimeError("model unavailable")

    try:
        clock = {"at": datetime(2026, 12, 23, 8, 30, 0)}
        store.clock = lambda: clock["at"]
        created = await store.create(
            {
                "name": "broken",
                "schedule": "0 8 * * *",
                "prompt": "x",
                "cwd": None,
                "model": None,
                "enabled": 1,
            }
        )
        # One minute later, so the stamp strictly moves (two real-clock calls in
        # the same millisecond would not) and the 08:00 slot is already past.
        clock["at"] = datetime(2026, 12, 23, 9, 0, 0)
        scheduler = RoutineScheduler(store, Broken(), tick_s=0, clock=lambda: clock["at"])
        updated = await scheduler.fire(created["id"])
        assert updated is not None
        assert updated["lastError"].startswith("RuntimeError: model unavailable")
        assert updated["lastSessionId"] is None
        assert updated["lastFiredAt"] > created["lastFiredAt"]
        # Not retried on the next tick within the same slot.
        clock["at"] = datetime(2026, 12, 23, 9, 1, 0)
        assert await scheduler.tick() == []
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_the_run_button_fires_immediately(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    with _client(app) as client:
        created = _create(client)
        response = client.post(f"/api/routines/{created['id']}/run")
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["ok"] is True
        assert body["sessionId"]
        assert body["error"] is None
        assert body["routine"]["lastSessionId"] == body["sessionId"]


def test_the_cap_is_a_409_not_a_silent_drop(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    app.state.routines.limit = 1
    with _client(app) as client:
        _create(client)
        second = client.post(
            "/api/routines",
            json={
                "name": "second",
                "schedule": "0 9 * * *",
                "prompt": "x",
                "acknowledged": True,
            },
        )
        assert second.status_code == 409
        assert second.json()["code"] == "routines_full"


# ------------------------------------------------------------------- the loop
class _LoopRuntime:
    """A runtime double that can serve `/loop`: `start_loop` + `loop_status`.

    It wraps `MemoryRuntime` so session creation and `prompt` behave exactly
    like the real stub, and records which call the scheduler chose.
    """

    def __init__(self, inner: MemoryRuntime) -> None:
        self.inner = inner
        self.loops: list[tuple[str, str, bool]] = []
        self.prompts: list[str] = []
        self.status: dict[str, dict[str, Any]] = {}

    def loop_supported(self) -> bool:
        return True

    async def create_session(self, **kwargs: Any) -> Any:
        return await self.inner.create_session(**kwargs)

    async def prompt(self, session_id: str, text: str, **_: Any) -> Any:
        self.prompts.append(session_id)
        return None

    async def start_loop(self, session_id: str, goal: str, *, acknowledged: bool = False) -> Any:
        self.loops.append((session_id, goal, acknowledged))
        self.status[session_id] = {"status": "running"}
        return {"status": "running"}

    async def loop_status(self, session_id: str) -> dict[str, Any] | None:
        return self.status.get(session_id)


@pytest.mark.asyncio
async def test_an_acknowledged_routine_starts_a_loop_not_a_plain_turn(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    store: RoutineStore = app.state.routines
    await store.start()
    try:
        runtime = _LoopRuntime(app.state.runtime)
        created = await store.create(
            {
                "name": "nightly",
                "schedule": "0 3 * * *",
                "prompt": "pick up tonight's triage",
                "cwd": None,
                "model": None,
                "enabled": 1,
                "acknowledged": 1,
            }
        )
        scheduler = RoutineScheduler(store, runtime, tick_s=0)
        fired = await scheduler.fire(created["id"])
        assert fired is not None and fired["lastError"] is None
        session_id = fired["lastSessionId"]
        # The acknowledged create-time confirmation is forwarded, not re-asked.
        assert runtime.loops == [(session_id, "pick up tonight's triage", True)]
        assert runtime.prompts == []
        runs = await store.list_runs(created["id"])
        assert runs[0]["status"] == "ok" and runs[0]["mode"] == "loop"
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_an_unacknowledged_routine_still_sends_a_plain_prompt(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    store: RoutineStore = app.state.routines
    await store.start()
    try:
        runtime = _LoopRuntime(app.state.runtime)
        created = await store.create(
            {
                "name": "watcher",
                "schedule": "*/5 * * * *",
                "prompt": "just look",
                "cwd": None,
                "model": None,
                "enabled": 1,
            }
        )
        scheduler = RoutineScheduler(store, runtime, tick_s=0)
        fired = await scheduler.fire(created["id"])
        assert fired is not None
        assert runtime.loops == []
        assert runtime.prompts == [fired["lastSessionId"]]
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_a_still_running_loop_skips_the_slot_instead_of_stacking(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    store: RoutineStore = app.state.routines
    await store.start()
    try:
        runtime = _LoopRuntime(app.state.runtime)
        created = await store.create(
            {
                "name": "busy",
                "schedule": "0 * * * *",
                "prompt": "long job",
                "cwd": None,
                "model": None,
                "enabled": 1,
                "acknowledged": 1,
            }
        )
        scheduler = RoutineScheduler(store, runtime, tick_s=0)
        first = await scheduler.fire(created["id"])
        assert first is not None
        session_id = first["lastSessionId"]
        assert len(runtime.loops) == 1
        # The loop from the first firing is still `running`: the next slot is
        # skipped, the slot is still consumed, and the skip is on the ledger.
        second = await scheduler.fire(created["id"])
        assert second is not None
        assert second["lastSessionId"] == session_id
        assert second["lastError"] is None
        assert len(runtime.loops) == 1
        runs = await store.list_runs(created["id"])
        assert [run["status"] for run in runs] == ["skipped", "ok"]
        assert "still running" in (runs[0]["detail"] or "")
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_an_old_routines_db_gains_the_acknowledged_column(tmp_path, workspace) -> None:
    """A `routines.db` written before `acknowledged` existed must still list."""
    import aiosqlite

    db = tmp_path / "routines.db"
    async with aiosqlite.connect(db) as conn:
        await conn.execute(
            "CREATE TABLE routines (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
            "schedule TEXT NOT NULL, prompt TEXT NOT NULL, cwd TEXT, model TEXT, "
            "enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, "
            "updated_at TEXT NOT NULL, last_fired_at TEXT, last_session_id TEXT, "
            "last_error TEXT)"
        )
        await conn.execute(
            "INSERT INTO routines VALUES ('rtn_old', 'legacy', '0 8 * * *', 'hi', "
            "NULL, NULL, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', "
            "NULL, NULL, NULL)"
        )
        await conn.commit()
    store = RoutineStore(db, clock=lambda: datetime(2026, 12, 23, 8, 0, 0))
    await store.start()
    try:
        rows = await store.list()
        assert [row["id"] for row in rows] == ["rtn_old"]
        # Default 0: an old row was never acknowledged, so it never gets a loop.
        assert rows[0]["acknowledged"] is False
        assert await store.list_runs("rtn_old") == []
    finally:
        await store.stop()


class _SoftRuntime:
    """A runtime that never touches a session: the keep-awake tests only care
    about whether the OS assertion is held, not about what fires."""

    async def create_session(self, **_: Any) -> Any:  # pragma: no cover - unused
        raise AssertionError("a keep-awake test must not fire a routine")


class _RecordingGuard:
    """Stands in for `keepawake.SleepGuard`; records every `sync(enabled)`."""

    def __init__(self) -> None:
        self.calls: list[bool] = []

    def sync(self, enabled: bool) -> None:
        self.calls.append(enabled)


@pytest.mark.asyncio
async def test_the_scheduler_holds_and_drops_the_sleep_assertion(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    store: RoutineStore = app.state.routines
    await store.start()
    try:
        store.clock = lambda: datetime(2026, 12, 23, 8, 0, 0)
        created = await store.create(
            {
                "name": "24h",
                "schedule": "0 4 * * *",
                "prompt": "x",
                "cwd": None,
                "model": None,
                "enabled": 1,
            }
        )
        guard = _RecordingGuard()
        scheduler = RoutineScheduler(
            store,
            _SoftRuntime(),
            tick_s=3600,
            clock=lambda: datetime(2026, 12, 23, 8, 5, 0),
            keepawake=guard,
        )
        # Boot with an enabled routine: the assertion is held immediately, not
        # one tick later (a laptop closed in the first 20 s would still sleep).
        await scheduler.start()
        assert guard.calls == [True]
        # A tick with nothing due still re-asserts "enabled" — idempotent, the
        # guard is what stops it from stacking holders.
        assert await scheduler.tick() == []
        assert guard.calls == [True, True]
        # The console disables it: the next tick drops the assertion.
        await store.update(created["id"], {"enabled": 0})
        assert await scheduler.tick() == []
        assert guard.calls[-1] is False
        await scheduler.stop()
        assert guard.calls[-1] is False
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_a_scheduler_with_no_enabled_routine_never_holds(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    store: RoutineStore = app.state.routines
    await store.start()
    try:
        store.clock = lambda: datetime(2026, 12, 23, 8, 0, 0)
        await store.create(
            {
                "name": "paused",
                "schedule": "0 4 * * *",
                "prompt": "x",
                "cwd": None,
                "model": None,
                "enabled": 0,
            }
        )
        guard = _RecordingGuard()
        scheduler = RoutineScheduler(
            store,
            _SoftRuntime(),
            tick_s=3600,
            clock=lambda: datetime(2026, 12, 23, 8, 5, 0),
            keepawake=guard,
        )
        await scheduler.start()
        assert await scheduler.tick() == []
        await scheduler.stop()
        # Never True: a daemon whose routines are all disabled costs no battery.
        assert guard.calls and not any(guard.calls)
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_a_broken_guard_cannot_take_the_scheduler_down(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    store: RoutineStore = app.state.routines
    await store.start()
    try:
        store.clock = lambda: datetime(2026, 12, 23, 8, 0, 0)
        await store.create(
            {
                "name": "loud",
                "schedule": "0 4 * * *",
                "prompt": "x",
                "cwd": None,
                "model": None,
                "enabled": 1,
            }
        )

        class Angry:
            def sync(self, enabled: bool) -> None:
                raise RuntimeError("no caffeinate here")

        scheduler = RoutineScheduler(
            store,
            _SoftRuntime(),
            tick_s=3600,
            clock=lambda: datetime(2026, 12, 23, 8, 5, 0),
            keepawake=Angry(),
        )
        await scheduler.start()
        assert await scheduler.tick() == []
        await scheduler.stop()
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_the_daemon_wires_the_guard_and_the_scheduler_together(tmp_path, workspace) -> None:
    app = _make_app(tmp_path, workspace)
    guard = app.state.sleep_guard
    assert isinstance(guard, SleepGuard)
    # The app-level guard is the one the scheduler syncs — a second, unattached
    # guard would hold nothing and the 24H contract would silently be a lie.
    assert app.state.routine_scheduler.keepawake is guard
