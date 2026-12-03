"""Event bus: monotonic seq, persistence/resume, replay bounds, slow consumers."""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import event_data, event_seq, event_type, seqs
from nini_core.bus import EventBus
from nini_core.store import SqliteStore

pytestmark = pytest.mark.asyncio


async def open_bus(tmp_path, **kwargs):
    store = SqliteStore(tmp_path / "events.db")
    await store.open()
    bus = EventBus(store, **kwargs)
    await bus.start()
    return store, bus


async def test_seq_starts_at_one_and_is_contiguous(tmp_path):
    store, bus = await open_bus(tmp_path)
    assigned = [await bus.publish("test.event", None, {"i": i}) for i in range(5)]
    assert assigned == [1, 2, 3, 4, 5]
    assert bus.latest_seq == 5
    replayed = await bus.replay(0)
    assert seqs(replayed) == [1, 2, 3, 4, 5]
    assert all(event_type(item) == "test.event" for item in replayed)
    await store.close()


async def test_seq_resumes_from_sqlite_after_restart(tmp_path):
    path = tmp_path / "restart.db"
    store = SqliteStore(path)
    await store.open()
    bus = EventBus(store)
    await bus.start()
    for i in range(3):
        await bus.publish("before", None, {"i": i})
    await store.close()

    store2 = SqliteStore(path)
    await store2.open()
    bus2 = EventBus(store2)
    await bus2.start()
    assert bus2.latest_seq == 3
    assert await bus2.publish("after", None, {}) == 4
    replayed = await bus2.replay(0)
    assert seqs(replayed) == [1, 2, 3, 4]
    await store2.close()


async def test_replay_boundaries(tmp_path):
    store, bus = await open_bus(tmp_path)
    for i in range(5):
        await bus.publish("x", "ses_1", {"i": i})

    assert seqs(await bus.replay(0)) == [1, 2, 3, 4, 5]
    assert seqs(await bus.replay(3)) == [4, 5]
    assert seqs(await bus.replay(5)) == []
    assert seqs(await bus.replay(99)) == []
    assert seqs(await bus.replay(-10)) == [1, 2, 3, 4, 5]
    await store.close()


async def test_replay_over_limit_returns_resync_required(tmp_path):
    store, bus = await open_bus(tmp_path)
    for i in range(10):
        await bus.publish("x", None, {"i": i})

    overflow = await bus.replay(0, limit=5)
    assert len(overflow) == 1
    assert event_type(overflow[0]) == "resync.required"
    assert event_data(overflow[0]) == {"since": 0, "latest": 10}

    exact = await bus.replay(0, limit=10)
    assert len(exact) == 10
    await store.close()


async def test_slow_subscriber_does_not_block_and_is_marked_for_resync(tmp_path):
    store, bus = await open_bus(tmp_path, queue_size=2)
    subscription = bus.subscribe()
    assert bus.subscriber_count == 1

    # Publishing must never wait on a stalled consumer. That is a structural
    # guarantee (bounded queue + put_nowait), not a latency budget: with the
    # subscriber deliberately not draining, all 10 publishes still land. The
    # wait_for is a deadlock backstop only - it must not encode a wall-clock bar.
    async def publish_all():
        for i in range(10):
            await bus.publish("x", None, {"i": i})

    await asyncio.wait_for(publish_all(), timeout=30.0)
    assert bus.latest_seq == 10

    received = []

    async def drain():
        async for item in subscription:
            received.append(item)
            if event_type(item) == "resync.required":
                return

    await asyncio.wait_for(drain(), timeout=10.0)
    assert event_type(received[-1]) == "resync.required"
    assert event_data(received[-1])["since"] == 0
    assert event_data(received[-1])["latest"] == 10

    # the subscriber is still live after the resync marker
    await bus.publish("after", None, {})
    follow_up = await asyncio.wait_for(subscription.__anext__(), timeout=10.0)
    assert event_seq(follow_up) >= 10
    await subscription.aclose()
    assert bus.subscriber_count == 0
    await store.close()


async def test_concurrent_publishes_have_no_gaps_or_duplicates(tmp_path):
    store, bus = await open_bus(tmp_path)
    results = await asyncio.gather(*[bus.publish("x", None, {"n": n}) for n in range(50)])
    assert sorted(results) == list(range(1, 51))
    assert await store.max_seq() == 50
    replayed = await bus.replay(0)
    assert seqs(replayed) == list(range(1, 51))
    await store.close()


async def test_live_subscriber_receives_events_in_order(tmp_path):
    store, bus = await open_bus(tmp_path)
    subscription = bus.subscribe()
    await bus.publish("a", None, {"n": 1})
    await bus.publish("b", None, {"n": 2})
    first = await asyncio.wait_for(subscription.__anext__(), timeout=10.0)
    second = await asyncio.wait_for(subscription.__anext__(), timeout=10.0)
    assert (event_seq(first), event_type(first)) == (1, "a")
    assert (event_seq(second), event_type(second)) == (2, "b")
    await subscription.aclose()
    await store.close()


class _GatedStore:
    """Store whose ``append_event`` blocks until the test releases it."""

    def __init__(self) -> None:
        self.release = asyncio.Event()
        self.rows: list[int] = []

    async def max_seq(self) -> int:
        return 0

    async def append_event(self, *, seq: int, **_: object) -> None:
        await self.release.wait()
        self.rows.append(seq)


async def test_repeated_cancellation_does_not_reuse_a_seq():
    """Abort cancels a publish at an await point — possibly more than once.

    anyio re-delivers cancellation on every await while a cancel scope is
    cancelled, so the "wait for the shielded write" branch can itself be
    cancelled. Advancing ``_seq`` only on the *first* cancel left the counter one
    behind a row that was already written; the next publish (e.g.
    ``turn.finished`` during abort cleanup) then reused the seq and the store
    refused it with ``DuplicateEvent``. This pins the counter to the row.
    """
    store = _GatedStore()
    bus = EventBus(store)
    await bus.start()

    task = asyncio.create_task(bus.publish("slow", None, {"n": 1}))
    await asyncio.sleep(0)  # let publish reach the gated write
    task.cancel()  # first cancellation: delivered at `await shield(write)`
    await asyncio.sleep(0)
    task.cancel()  # second: delivered while waiting for the shielded write
    await asyncio.sleep(0)
    store.release.set()

    with pytest.raises(asyncio.CancelledError):
        await task
    for _ in range(20):  # the shielded write finishes on its own schedule
        if store.rows:
            break
        await asyncio.sleep(0)

    assert bus.latest_seq == 1, "the counter must not lag a written row"
    assert store.rows == [1], "the shielded write still landed"
    assert await bus.publish("next", None, {}) == 2
    assert store.rows == [1, 2]
