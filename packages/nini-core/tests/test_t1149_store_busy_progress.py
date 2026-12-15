"""T1149 (core side): what is observable during a long store-busy wait.

The 67 s turn retry from T1104 produced **no event** while the write lock was
held — a durable `EventBus.publish` cannot help, because its own INSERT would
wait on the very lock it would report. Core therefore exposes a low-frequency
progress sink (`SqliteStore.busy_progress`, shape `store.busy{phase, retries,
waited_ms, budget, session}`) that the service can forward as a transient frame
(and web/mobile can render as 「正在等待存储」; those layers are outside this
card's core-only boundary).

These tests pin the two core facts:

* the sink fires while the wait is in progress, is throttled (not one call per
  retry) and always ends with `recovered` / `exhausted`;
* while the lock is held no persisted event reaches the bus — the gap the
  user-facing indicator has to fill — and events resume as soon as it lifts.
"""

from __future__ import annotations

import asyncio

import aiosqlite
import nini_core.store as store_module
import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, text_turn
from nini_core.store import TURN_WRITE_BUDGET

pytestmark = pytest.mark.asyncio

NARROW_BUSY_TIMEOUT_MS = 30


async def hold_write_lock(path) -> aiosqlite.Connection:
    locker = await aiosqlite.connect(str(path), isolation_level=None)
    await locker.execute(f"PRAGMA busy_timeout={store_module.BUSY_TIMEOUT_MS}")
    await locker.execute("BEGIN IMMEDIATE")
    return locker


async def release_lock(locker: aiosqlite.Connection) -> None:
    await locker.execute("COMMIT")
    await locker.close()


def narrow(monkeypatch: pytest.MonkeyPatch, **extra: object) -> None:
    monkeypatch.setattr(store_module, "BUSY_TIMEOUT_MS", NARROW_BUSY_TIMEOUT_MS)
    monkeypatch.setattr(store_module, "_busy_backoff_s", lambda attempt: 0.0)
    for key, value in extra.items():
        monkeypatch.setattr(store_module, key, value)


async def test_busy_progress_is_low_frequency_and_ends_recovered(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    narrow(monkeypatch, BUSY_PROGRESS_INTERVAL_MS=70)
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")])
    )
    await runtime.start()
    try:
        session = await runtime.create_session("root")
        notices: list[dict] = []
        runtime.store.busy_progress = notices.append
        locker = await hold_write_lock(runtime.store.path)
        try:
            write = asyncio.create_task(runtime.store.update_session(session.id, status="running"))
            await wait_until(lambda: runtime.store.busy_write_retries >= 4, timeout=15)
        finally:
            await release_lock(locker)
        assert await write is True
    finally:
        await runtime.stop()

    assert notices, "the busy wait produced no progress signal"
    assert all(item["type"] == "store.busy" for item in notices)
    assert notices[0]["phase"] == "waiting"
    assert notices[0]["retries"] == 1
    assert notices[-1]["phase"] == "recovered"
    assert notices[-1]["retries"] == runtime.store.busy_write_retries
    assert notices[-1]["budget"] == TURN_WRITE_BUDGET.name
    assert notices[-1]["session"] == session.id
    waiting = [item for item in notices if item["phase"] == "waiting"]
    assert len(waiting) < runtime.store.busy_write_retries, (
        f"not throttled: {len(waiting)} notices for {runtime.store.busy_write_retries} retries"
    )
    for before, after in zip(waiting, waiting[1:], strict=False):
        assert after["waited_ms"] - before["waited_ms"] >= store_module.BUSY_PROGRESS_INTERVAL_MS
    waited = [item["waited_ms"] for item in notices]
    assert waited == sorted(waited), f"waited_ms went backwards: {waited}"


async def test_no_event_reaches_the_bus_while_the_store_lock_is_held(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    narrow(monkeypatch)
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([text_turn("hi")])
    )
    await runtime.start()
    try:
        session = await runtime.create_session("root")
        subscription = runtime.bus.subscribe()
        floor = runtime.bus.latest_seq
        locker = await hold_write_lock(runtime.store.path)
        try:
            runtime.agent.start(session.id)
            await wait_until(lambda: runtime.store.busy_write_retries >= 2, timeout=15)
            # The turn is trying to write its status row; nothing can be
            # persisted (and therefore no frame can be offered) meanwhile.
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(subscription.__anext__(), timeout=0.05)
            assert runtime.bus.latest_seq == floor
        finally:
            await release_lock(locker)

        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=20)
        events = await runtime.store.events_for_session(session.id, limit=200)
        kinds = [item["type"] for item in events]
        assert "turn.finished" in kinds
        first = await asyncio.wait_for(subscription.__anext__(), timeout=10)
        assert int(first["seq"]) > floor, "events must resume once the lock is released"
        await subscription.aclose()
    finally:
        await runtime.stop()
