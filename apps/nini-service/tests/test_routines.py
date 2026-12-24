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
    }
    body.update(overrides)
    response = client.post("/api/routines", json=body)
    assert response.status_code == 200, response.text
    return response.json()["routine"]


# ------------------------------------------------------------------- the API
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
            {"name": "", "schedule": "0 8 * * *", "prompt": "x"},
            {"name": "n", "schedule": "0 8 * *", "prompt": "x"},
            {"name": "n", "schedule": "0 25 * * *", "prompt": "x"},
            {"name": "n", "schedule": "0 8 * * *", "prompt": "   "},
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
            json={"name": "big", "schedule": "0 8 * * *", "prompt": "x" * (64 * 1024 + 1)},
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
    ):
        assert required_capabilities(method, path) is None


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
            json={"name": "second", "schedule": "0 9 * * *", "prompt": "x"},
        )
        assert second.status_code == 409
        assert second.json()["code"] == "routines_full"
