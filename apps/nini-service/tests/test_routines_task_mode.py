"""Routines in task mode: a slot runs as an Agent Workstation Task.

Pinned here:

* a pre-`task_mode` `routines.db` gains `task_mode` / `last_task_id` on open;
* `task_mode` round-trips through create / list / patch and the wire carries
  `taskMode` / `lastTaskId`;
* firing a `task_mode` routine calls `task_orchestrator.create_task(...)` with
  the routine's prompt / cwd / title and records `lastTaskId` + ledger
  `mode="task" status="ok"`;
* a create_task exception records `lastError` + ledger `failed` and never
  blows up the tick;
* a previous Task still non-terminal skips the slot (no second Task), while a
  terminal one (`passed`) lets the next fire create a new Task;
* non-task routines (or a missing/disabled orchestrator) keep the original
  session path;
* the app wires `RoutineScheduler.task_orchestrator` to
  `app.state.task_orchestrator`.
"""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import aiosqlite
import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.routines_api import RoutineScheduler, RoutineStore
from nini_service.runtime_stub import MemoryRuntime


def _make_app(tmp_path: Path, workspace: Path, **overrides: Any) -> Any:
    settings = Settings(home=tmp_path / "home", workspace=workspace, e2e="off", **overrides)
    return create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))


def _client(app: Any) -> TestClient:
    client = TestClient(app, raise_server_exceptions=False)
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


def _clean(**overrides: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "name": "nightly",
        "schedule": "0 8 * * *",
        "prompt": "triage open tasks",
        "cwd": "/tmp/work",
        "model": None,
        "enabled": 1,
        "acknowledged": 1,
        "task_mode": 1,
    }
    body.update(overrides)
    return body


class _FakeTask:
    def __init__(self, task_id: str, status: str = "pending") -> None:
        self.id = task_id
        self.status = status


class _FakeOrchestrator:
    """Records `create_task` calls; the test controls task statuses."""

    def __init__(self, *, enabled: bool = True, status: str = "pending") -> None:
        self.config = SimpleNamespace(enabled=enabled)
        self.calls: list[dict[str, Any]] = []
        self.tasks: dict[str, _FakeTask] = {}
        self.status = status
        self.error: Exception | None = None

    async def create_task(self, **kwargs: Any) -> _FakeTask:
        if self.error is not None:
            raise self.error
        self.calls.append(kwargs)
        task_id = f"task_{len(self.calls):04d}"
        task = _FakeTask(task_id, self.status)
        self.tasks[task_id] = task
        return task

    async def get_task(self, task_id: str) -> _FakeTask | None:
        return self.tasks.get(task_id)


class _RecordingRuntime:
    def __init__(self) -> None:
        self.sessions: list[dict[str, Any]] = []
        self.prompts: list[tuple[str, str]] = []

    async def create_session(self, **kwargs: Any) -> Any:
        session_id = f"ses_{len(self.sessions) + 1}"
        self.sessions.append({"id": session_id, **kwargs})
        return SimpleNamespace(id=session_id)

    async def prompt(self, session_id: str, text: str, **_: Any) -> None:
        self.prompts.append((session_id, text))


# --------------------------------------------------------------- migration
@pytest.mark.asyncio
async def test_an_old_routines_db_gains_task_mode_columns(tmp_path: Path) -> None:
    db = tmp_path / "routines.db"
    async with aiosqlite.connect(db) as conn:
        await conn.execute(
            "CREATE TABLE routines (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
            "schedule TEXT NOT NULL, prompt TEXT NOT NULL, cwd TEXT, model TEXT, "
            "enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, "
            "updated_at TEXT NOT NULL, last_fired_at TEXT, last_session_id TEXT, "
            "last_error TEXT, acknowledged INTEGER NOT NULL DEFAULT 0)"
        )
        await conn.execute(
            "INSERT INTO routines VALUES ('rtn_old', 'legacy', '0 8 * * *', 'hi', "
            "NULL, NULL, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', "
            "NULL, NULL, NULL, 1)"
        )
        await conn.commit()
    store = RoutineStore(db, clock=lambda: datetime(2026, 12, 23, 8, 0, 0))
    await store.start()
    try:
        rows = await store.list()
        assert [row["id"] for row in rows] == ["rtn_old"]
        assert rows[0]["taskMode"] is False
        assert rows[0]["lastTaskId"] is None
        patched = await store.update("rtn_old", {"task_mode": True})
        assert patched["taskMode"] is True
        assert patched["lastTaskId"] is None
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_task_mode_round_trips_through_create_list_patch(tmp_path: Path) -> None:
    store = RoutineStore(tmp_path / "routines.db", clock=lambda: datetime(2026, 12, 23, 8, 0, 0))
    await store.start()
    try:
        created = await store.create(_clean(name="tasks"))
        assert created["taskMode"] is True
        assert created["lastTaskId"] is None
        listed = await store.list()
        assert listed[0]["taskMode"] is True
        patched = await store.update(created["id"], {"task_mode": False})
        assert patched["taskMode"] is False
        patched = await store.update(created["id"], {"task_mode": True})
        assert patched["taskMode"] is True
        await store.mark_fired(
            created["id"],
            fired_at="2026-12-23T08:00:00Z",
            session_id=None,
            error=None,
            task_id="task_abc",
        )
        fetched = await store.get(created["id"])
        assert fetched is not None and fetched["lastTaskId"] == "task_abc"
    finally:
        await store.stop()


def test_api_creates_and_patches_task_mode(tmp_path: Path, workspace: Path) -> None:
    app = _make_app(tmp_path, workspace)
    with _client(app) as client:
        response = client.post(
            "/api/routines",
            json={
                "name": "tracked",
                "schedule": "0 8 * * *",
                "prompt": "do the thing",
                "acknowledged": True,
                "task_mode": True,
            },
        )
        assert response.status_code == 200, response.text
        routine = response.json()["routine"]
        assert routine["taskMode"] is True
        assert routine["lastTaskId"] is None
        listed = client.get("/api/routines").json()["items"]
        assert listed[0]["taskMode"] is True
        assert listed[0]["lastTaskId"] is None
        patched = client.patch(f"/api/routines/{routine['id']}", json={"task_mode": False}).json()[
            "routine"
        ]
        assert patched["taskMode"] is False


# ------------------------------------------------------------- task firing
@pytest.mark.asyncio
async def test_fire_task_mode_creates_a_task_and_records_the_ledger(tmp_path: Path) -> None:
    store = RoutineStore(tmp_path / "routines.db", clock=lambda: datetime(2026, 12, 23, 8, 0, 0))
    await store.start()
    try:
        created = await store.create(_clean())
        orchestrator = _FakeOrchestrator()
        runtime = _RecordingRuntime()
        scheduler = RoutineScheduler(store, runtime, task_orchestrator=orchestrator, tick_s=0)
        fired = await scheduler.fire(created["id"], fired_at=datetime(2026, 12, 23, 9, 0, 0))
        assert fired is not None
        assert fired["lastError"] is None
        assert fired["lastSessionId"] is None
        assert fired["lastTaskId"] == "task_0001"
        assert fired["lastFiredAt"] > created["lastFiredAt"]
        assert orchestrator.calls == [
            {
                "goal": "triage open tasks",
                "cwd": "/tmp/work",
                "title": "routine: nightly",
                "owner": "routine",
                "auto_start": True,
            }
        ]
        assert runtime.sessions == [] and runtime.prompts == []
        runs = await store.list_runs(created["id"])
        assert runs[0]["status"] == "ok"
        assert runs[0]["mode"] == "task"
        assert runs[0]["sessionId"] is None
        assert "task_0001" in (runs[0]["detail"] or "")
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_task_create_failure_is_recorded_and_does_not_crash_the_tick(
    tmp_path: Path,
) -> None:
    store = RoutineStore(tmp_path / "routines.db", clock=lambda: datetime(2026, 12, 23, 8, 0, 0))
    await store.start()
    try:
        created = await store.create(_clean())
        orchestrator = _FakeOrchestrator()
        orchestrator.error = RuntimeError("orchestrator boom")
        runtime = _RecordingRuntime()
        scheduler = RoutineScheduler(store, runtime, task_orchestrator=orchestrator, tick_s=0)
        updated = await scheduler.fire(created["id"], fired_at=datetime(2026, 12, 23, 9, 0, 0))
        assert updated is not None
        assert updated["lastError"].startswith("RuntimeError: orchestrator boom")
        assert updated["lastTaskId"] is None
        assert updated["lastSessionId"] is None
        runs = await store.list_runs(created["id"])
        assert runs[0]["status"] == "failed"
        assert runs[0]["mode"] == "task"
        # A tick on the same slot is a no-op, not an exception.
        assert await scheduler.tick(datetime(2026, 12, 23, 9, 1, 0)) == []
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_a_previous_task_in_flight_skips_the_slot(tmp_path: Path) -> None:
    store = RoutineStore(tmp_path / "routines.db", clock=lambda: datetime(2026, 12, 23, 8, 0, 0))
    await store.start()
    try:
        created = await store.create(_clean())
        orchestrator = _FakeOrchestrator(status="executing")
        runtime = _RecordingRuntime()
        scheduler = RoutineScheduler(store, runtime, task_orchestrator=orchestrator, tick_s=0)
        first = await scheduler.fire(created["id"], fired_at=datetime(2026, 12, 23, 9, 0, 0))
        assert first is not None and first["lastTaskId"] == "task_0001"
        second = await scheduler.fire(created["id"], fired_at=datetime(2026, 12, 23, 10, 0, 0))
        assert second is not None
        assert second["lastTaskId"] == "task_0001"
        assert second["lastError"] is None
        assert second["lastFiredAt"] > first["lastFiredAt"]
        assert len(orchestrator.calls) == 1
        runs = await store.list_runs(created["id"])
        assert [run["status"] for run in runs] == ["skipped", "ok"]
        assert runs[0]["mode"] == "task"
        assert "task_0001" in (runs[0]["detail"] or "")
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_a_passed_task_lets_the_next_fire_create_a_new_task(tmp_path: Path) -> None:
    store = RoutineStore(tmp_path / "routines.db", clock=lambda: datetime(2026, 12, 23, 8, 0, 0))
    await store.start()
    try:
        created = await store.create(_clean())
        orchestrator = _FakeOrchestrator(status="executing")
        scheduler = RoutineScheduler(
            store, _RecordingRuntime(), task_orchestrator=orchestrator, tick_s=0
        )
        first = await scheduler.fire(created["id"], fired_at=datetime(2026, 12, 23, 9, 0, 0))
        assert first is not None and first["lastTaskId"] == "task_0001"
        orchestrator.tasks["task_0001"].status = "passed"
        orchestrator.status = "pending"
        second = await scheduler.fire(created["id"], fired_at=datetime(2026, 12, 23, 10, 0, 0))
        assert second is not None
        assert second["lastTaskId"] == "task_0002"
        assert len(orchestrator.calls) == 2
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_task_mode_false_keeps_the_session_path(tmp_path: Path) -> None:
    store = RoutineStore(tmp_path / "routines.db", clock=lambda: datetime(2026, 12, 23, 8, 0, 0))
    await store.start()
    try:
        created = await store.create(_clean(task_mode=0))
        orchestrator = _FakeOrchestrator()
        runtime = _RecordingRuntime()
        scheduler = RoutineScheduler(store, runtime, task_orchestrator=orchestrator, tick_s=0)
        fired = await scheduler.fire(created["id"], fired_at=datetime(2026, 12, 23, 9, 0, 0))
        assert fired is not None
        assert fired["lastSessionId"] == "ses_1"
        assert fired["lastTaskId"] is None
        assert orchestrator.calls == []
        assert runtime.prompts == [("ses_1", "triage open tasks")]
        runs = await store.list_runs(created["id"])
        assert runs[0]["mode"] == "prompt" and runs[0]["status"] == "ok"
    finally:
        await store.stop()


@pytest.mark.asyncio
async def test_task_mode_falls_back_when_the_orchestrator_is_missing_or_disabled(
    tmp_path: Path,
) -> None:
    store = RoutineStore(tmp_path / "routines.db", clock=lambda: datetime(2026, 12, 23, 8, 0, 0))
    await store.start()
    try:
        created = await store.create(_clean())
        for orchestrator in (None, _FakeOrchestrator(enabled=False)):
            runtime = _RecordingRuntime()
            scheduler = RoutineScheduler(store, runtime, task_orchestrator=orchestrator, tick_s=0)
            fired = await scheduler.fire(created["id"], fired_at=datetime(2026, 12, 23, 9, 0, 0))
            assert fired is not None
            assert fired["lastSessionId"] is not None
            assert fired["lastTaskId"] is None
            assert len(runtime.prompts) == 1
    finally:
        await store.stop()


# ------------------------------------------------------------------ wiring
def test_app_wires_the_task_orchestrator_into_the_routine_scheduler(
    tmp_path: Path, workspace: Path
) -> None:
    app = _make_app(tmp_path, workspace)
    assert app.state.task_orchestrator is not None
    assert app.state.routine_scheduler.task_orchestrator is app.state.task_orchestrator


def test_app_passes_none_when_the_workstation_is_disabled(tmp_path: Path, workspace: Path) -> None:
    app = _make_app(tmp_path, workspace, workstation_enabled=False)
    assert app.state.task_orchestrator is None
    assert app.state.routine_scheduler.task_orchestrator is None
