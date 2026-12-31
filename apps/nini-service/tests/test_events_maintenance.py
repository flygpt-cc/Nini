"""T1392: service wiring for `events` archival/retention.

Covers the one-shot pass, the scheduler loop (runs/stops/disabled/cancel/
surviving failures), the module and `__main__` one-shot CLIs, and the app
lifespan starting/stopping the task without leaking it.
"""

from __future__ import annotations

import asyncio
import json
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio
from nini_core.event_retention import ARCHIVE_DB_NAME, RetentionReport
from nini_core.store import MemoryStore, SqliteStore
from nini_service import __main__ as service_main
from nini_service import events_maintenance
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.events_maintenance import (
    rules_from_settings,
    run_events_maintenance_loop,
    run_once,
    runtime_store_for,
)
from nini_service.runtime_stub import MemoryRuntime

pytestmark = pytest.mark.asyncio

NOW = datetime(2026, 12, 24, 12, 0, 0, tzinfo=UTC)

_EVENT_ENV = (
    "NINI_EVENTS_MAINTENANCE",
    "NINI_EVENTS_RETENTION_DAYS",
    "NINI_EVENTS_PART_UPDATED_RETENTION_DAYS",
    "NINI_EVENTS_PROTECT_SEQ",
    "NINI_EVENTS_PRUNE_BATCH",
    "NINI_EVENTS_MAINTENANCE_INTERVAL_S",
    "NINI_EVENTS_MAINTENANCE_DELAY_S",
)


@pytest.fixture(autouse=True)
def _clean_events_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in _EVENT_ENV:
        monkeypatch.delenv(name, raising=False)


def _settings(tmp_path: Path, **overrides: Any) -> Settings:
    values: dict[str, Any] = {
        "home": tmp_path / "home",
        "workspace": tmp_path / "workspace",
        "watch_files": False,
        "e2e": "off",
        "events_maintenance": True,
        "events_retention_days": 7,
        "events_part_updated_retention_days": 30,
        "events_protect_seq": 5000,
        "events_prune_batch": 100,
        "events_maintenance_delay_s": 0.0,
        "events_maintenance_interval_s": 3600.0,
    }
    values.update(overrides)
    return Settings(**values)


async def _seed_old_delta(
    store: SqliteStore,
    *,
    max_seq: int = 5010,
    old_seq: int = 1,
    now: datetime | None = None,
) -> list[int]:
    """Seed one old part.delta at *old_seq* plus recent fillers up to *max_seq*.

    max_seq 5010 with protect_seq 5000 gives watermark 10, so `old_seq` is a
    candidate while every filler (recent `turn.finished`) is never selected.
    """
    reference = now if now is not None else datetime.now(UTC)
    recent_ts = (reference - timedelta(days=1)).isoformat()
    old_ts = (reference - timedelta(days=30)).isoformat()
    rows = []
    for seq in range(1, max_seq + 1):
        if seq == old_seq:
            rows.append((seq, 1, "part.delta", "ses_1", '{"text":"old"}', old_ts))
        else:
            rows.append((seq, 1, "turn.finished", "ses_fill", "{}", recent_ts))
    await store.db.execute("BEGIN IMMEDIATE")
    try:
        await store.db.executemany(
            "INSERT INTO events(seq, v, type, session, data, ts) VALUES(?,?,?,?,?,?)", rows
        )
        await store.db.execute("COMMIT")
    except BaseException:
        await store.db.execute("ROLLBACK")
        raise
    return [old_seq]


_OPEN: list[SqliteStore] = []


@pytest_asyncio.fixture(autouse=True)
async def _close_open_stores():
    yield
    while _OPEN:
        await _OPEN.pop().close()


async def _store(path: Path) -> SqliteStore:
    store = SqliteStore(path)
    await store.open()
    _OPEN.append(store)
    return store


async def _live_seqs(store: SqliteStore) -> set[int]:
    cursor = await store.db.execute("SELECT seq FROM events")
    return {int(row[0]) for row in await cursor.fetchall()}


async def _wait_until(predicate, *, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if await predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("condition not met within timeout")


# --------------------------------------------------------------- rules / pass
async def test_rules_from_settings_disables_zero_days(tmp_path: Path) -> None:
    default = rules_from_settings(_settings(tmp_path))
    assert [(r.type, r.retention_days) for r in default] == [
        ("part.delta", 7.0),
        ("part.updated", 30.0),
    ]
    disabled_delta = rules_from_settings(_settings(tmp_path, events_retention_days=0))
    assert [r.type for r in disabled_delta] == ["part.updated"]
    disabled_both = rules_from_settings(
        _settings(tmp_path, events_retention_days=0, events_part_updated_retention_days=0)
    )
    assert disabled_both == ()


async def test_run_once_uses_settings_and_archive_dir(tmp_path: Path) -> None:
    store = await _store(tmp_path / "nini.db")
    await _seed_old_delta(store, now=NOW)
    settings = _settings(tmp_path)
    report = await run_once(store, settings, now=NOW)
    assert report.stop_reason == "done", report.error
    assert report.deleted == 1
    assert report.archived == 1
    assert Path(report.archive_path) == settings.event_archive_dir / ARCHIVE_DB_NAME
    assert Path(report.archive_path).exists()
    live = await _live_seqs(store)
    assert 1 not in live
    assert 5010 in live
    # rules with 0 days disabled: nothing old is selected even with a fresh row.
    store2 = await _store(tmp_path / "nini2.db")
    await _seed_old_delta(store2, now=NOW)
    off = _settings(tmp_path, events_retention_days=0, events_part_updated_retention_days=0)
    report2 = await run_once(store2, off, now=NOW)
    assert (report2.scanned, report2.deleted) == (0, 0)
    assert 1 in await _live_seqs(store2)


# ------------------------------------------------------------------ scheduler
async def test_scheduler_runs_and_stops_cleanly(tmp_path: Path) -> None:
    store = await _store(tmp_path / "nini.db")
    await _seed_old_delta(store)
    settings = _settings(tmp_path, events_maintenance_interval_s=0.05)
    stop = asyncio.Event()
    task = asyncio.create_task(run_events_maintenance_loop(store, settings, stop))

    async def _old_row_gone() -> bool:
        return 1 not in await _live_seqs(store)

    await _wait_until(_old_row_gone)
    stop.set()
    await asyncio.wait_for(task, timeout=2.0)
    assert task.done()
    assert not task.cancelled()
    assert task.exception() is None
    assert (settings.event_archive_dir / ARCHIVE_DB_NAME).exists()


async def test_scheduler_returns_immediately_when_disabled(tmp_path: Path) -> None:
    store = await _store(tmp_path / "nini.db")
    await _seed_old_delta(store)
    settings = _settings(tmp_path, events_maintenance=False)
    stop = asyncio.Event()
    await asyncio.wait_for(run_events_maintenance_loop(store, settings, stop), timeout=1.0)
    assert 1 in await _live_seqs(store)
    assert not (settings.event_archive_dir / ARCHIVE_DB_NAME).exists()


async def test_scheduler_skips_unsupported_store(tmp_path: Path) -> None:
    settings = _settings(tmp_path)
    await asyncio.wait_for(
        run_events_maintenance_loop(MemoryStore(), settings, asyncio.Event()),
        timeout=1.0,
    )
    assert not (settings.event_archive_dir / ARCHIVE_DB_NAME).exists()


async def test_scheduler_exits_promptly_on_cancel(tmp_path: Path) -> None:
    store = await _store(tmp_path / "nini.db")
    await _seed_old_delta(store)
    # A long startup delay: the task is parked on stop.wait(), never runs a pass.
    settings = _settings(tmp_path, events_maintenance_delay_s=30.0)
    stop = asyncio.Event()
    task = asyncio.create_task(run_events_maintenance_loop(store, settings, stop))
    await asyncio.sleep(0.05)
    assert not task.done()
    task.cancel()
    await asyncio.wait_for(task, timeout=1.0)
    assert task.done()
    assert task.exception() is None
    assert 1 in await _live_seqs(store)


async def test_scheduler_survives_a_failing_pass(tmp_path: Path, monkeypatch) -> None:
    store = await _store(tmp_path / "nini.db")
    calls: list[int] = []

    async def flaky_run_once(*args, **kwargs) -> RetentionReport:
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("boom")
        return RetentionReport(stop_reason="done")

    async def _two_calls() -> bool:
        return len(calls) >= 2

    monkeypatch.setattr(events_maintenance, "run_once", flaky_run_once)
    settings = _settings(tmp_path, events_maintenance_interval_s=0.01)
    stop = asyncio.Event()
    task = asyncio.create_task(run_events_maintenance_loop(store, settings, stop))
    await _wait_until(_two_calls)
    stop.set()
    await asyncio.wait_for(task, timeout=2.0)
    assert task.exception() is None
    assert len(calls) >= 2


# ------------------------------------------------------------------ one-shot CLI
async def test_module_cli_once_runs_on_temp_db(tmp_path: Path, capsys, monkeypatch) -> None:
    home = tmp_path / "home"
    monkeypatch.setenv("NINI_EVENTS_PROTECT_SEQ", "5000")
    monkeypatch.setenv("NINI_EVENTS_PRUNE_BATCH", "100")
    store = await _store(home / "nini.db")
    await _seed_old_delta(store, now=NOW)
    await store.close()
    _OPEN.remove(store)

    rc = await asyncio.to_thread(events_maintenance.main, ["--home", str(home), "--once"])
    assert rc == 0
    lines = [line for line in capsys.readouterr().out.splitlines() if line.strip()]
    payload = json.loads(lines[-1])
    assert payload["stop_reason"] == "done"
    assert payload["deleted"] == 1
    assert payload["archived"] == 1
    assert Path(payload["archive_path"]) == home / "archive" / ARCHIVE_DB_NAME
    assert Path(payload["archive_path"]).exists()

    # The db really lost the row (re-open read-only via a fresh store).
    check = await _store(home / "nini.db")
    assert 1 not in await _live_seqs(check)


async def test_main_flag_events_maintenance_once(tmp_path: Path, capsys, monkeypatch) -> None:
    home = tmp_path / "home"
    monkeypatch.setenv("NINI_EVENTS_PROTECT_SEQ", "5000")
    monkeypatch.setenv("NINI_EVENTS_PRUNE_BATCH", "100")
    store = await _store(home / "nini.db")
    await _seed_old_delta(store, now=NOW)
    await store.close()
    _OPEN.remove(store)

    rc = await asyncio.to_thread(
        service_main.main, ["--home", str(home), "--events-maintenance-once"]
    )
    assert rc == 0
    lines = [line for line in capsys.readouterr().out.splitlines() if line.strip()]
    payload = json.loads(lines[-1])
    assert payload["stop_reason"] == "done"
    assert payload["deleted"] == 1
    check = await _store(home / "nini.db")
    assert 1 not in await _live_seqs(check)


async def test_normal_cli_parser_is_unchanged_without_flag() -> None:
    args = service_main.build_parser().parse_args([])
    assert args.events_maintenance_once is False
    assert args.port == 4096
    assert args.host == "127.0.0.1"


# ------------------------------------------------------------------ lifespan
async def test_lifespan_starts_and_stops_events_maintenance(tmp_path: Path) -> None:
    core_api = pytest.importorskip("nini_core.api")
    home = tmp_path / "home"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    runtime = core_api.SqliteRuntime(db_path=home / "nini.db", workspace=workspace)
    settings = _settings(
        tmp_path,
        events_maintenance_interval_s=0.05,
        events_prune_batch=100,
    )
    app = create_app(settings=settings, runtime=runtime)
    async with app.router.lifespan_context(app):
        task = app.state.events_maintenance_task
        assert task is not None
        assert not task.done()
        store = runtime.store
        await _seed_old_delta(store)

        async def _old_row_gone() -> bool:
            return 1 not in await _live_seqs(store)

        await _wait_until(_old_row_gone, timeout=10.0)
    # Shutdown cancelled/awaited the task cleanly: it is done and no
    # `events-maintenance` task is left pending in this loop.
    assert task.done()
    leftover = [t for t in asyncio.all_tasks() if t is not asyncio.current_task() and not t.done()]
    assert not [t for t in leftover if t.get_name() == "events-maintenance"]


async def test_lifespan_disabled_events_maintenance_starts_no_task(tmp_path: Path) -> None:
    core_api = pytest.importorskip("nini_core.api")
    home = tmp_path / "home"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    runtime = core_api.SqliteRuntime(db_path=home / "nini.db", workspace=workspace)
    settings = _settings(tmp_path, events_maintenance=False)
    app = create_app(settings=settings, runtime=runtime)
    async with app.router.lifespan_context(app):
        assert app.state.events_maintenance_task is None
    leftover = [t for t in asyncio.all_tasks() if t is not asyncio.current_task() and not t.done()]
    assert not [t for t in leftover if t.get_name() == "events-maintenance"]


async def test_lifespan_memory_store_is_skipped(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    settings = _settings(tmp_path, events_maintenance=True)
    app = create_app(
        settings=settings,
        runtime=MemoryRuntime(workspace=workspace),
    )
    async with app.router.lifespan_context(app):
        assert app.state.events_maintenance_task is None


# ------------------------------------------------ adapter / router core store
async def test_runtime_store_for_uses_core_runtime_and_falls_back_to_stub() -> None:
    """2026-12-31: AgentRouter has no `.store`; the core store lives behind it."""
    from types import SimpleNamespace

    store = object()

    class _Router:
        def __init__(self, core: Any) -> None:
            self.core_runtime = core

    assert runtime_store_for(_Router(SimpleNamespace(store=store))) is store
    assert runtime_store_for(SimpleNamespace(store=store)) is store
    assert runtime_store_for(object()) is None


class _RouterLike:
    """Adapter-shaped runtime: `core_runtime` set, no `.store` on the router."""

    def __init__(self, core: Any) -> None:
        self.core_runtime = core

    def __getattr__(self, name: str) -> Any:
        if name == "store":
            raise AttributeError("router has no store")
        return getattr(self.core_runtime, name)


async def test_lifespan_adapter_router_starts_maintenance_and_indexer(
    tmp_path: Path,
) -> None:
    """Adapter mode: both tasks resolve the core store through `core_runtime`."""
    core_api = pytest.importorskip("nini_core.api")
    home = tmp_path / "home"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    core = core_api.SqliteRuntime(db_path=home / "nini.db", workspace=workspace)
    indexer_started = asyncio.Event()
    original_indexer = core.store.run_bigram_indexer

    async def _wrapped_indexer(stop: asyncio.Event | None = None) -> None:
        indexer_started.set()
        await original_indexer(stop)

    core.store.run_bigram_indexer = _wrapped_indexer  # type: ignore[method-assign]
    router = _RouterLike(core)
    settings = _settings(
        tmp_path,
        events_maintenance_interval_s=0.05,
        events_prune_batch=100,
    )
    app = create_app(settings=settings, runtime=router)
    async with app.router.lifespan_context(app):
        task = app.state.events_maintenance_task
        assert task is not None, "adapter mode must start events maintenance"
        assert not task.done()
        await asyncio.wait_for(indexer_started.wait(), timeout=5.0)
    assert task.done()
