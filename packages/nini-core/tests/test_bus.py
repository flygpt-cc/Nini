"""Event bus: monotonic seq, persistence/resume, replay bounds, slow consumers."""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import event_data, event_seq, event_type, seqs
from nini_core import EchoProvider, SqliteRuntime, text_turn
from nini_core.bus import EventBus
from nini_core.errors import DuplicateEvent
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

    async def count_since(self, since: int, until: int | None = None) -> int:
        cap = 10**9 if until is None else int(until)
        return sum(1 for seq in self.rows if since < seq <= cap)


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


class _RowFirstGatedStore:
    """Durable row, then an await the test holds open — sqlite's real shape.

    ``SqliteStore.append_event`` runs ``INSERT`` in autocommit and *then* awaits
    the aiosqlite future's delivery, so a cancel can land with the row already in
    the file. Blocking *after* the row (not before it) is what makes that window
    reachable in a test.
    """

    def __init__(self) -> None:
        self.landed = asyncio.Event()
        self.release = asyncio.Event()
        self.rows: list[int] = []

    async def max_seq(self) -> int:
        return 0

    async def append_event(self, *, seq: int, **_: object) -> None:
        self.rows.append(seq)  # durable
        self.landed.set()
        await self.release.wait()  # still inside publish's await

    async def count_since(self, since: int, until: int | None = None) -> int:
        cap = 10**9 if until is None else int(until)
        return sum(1 for seq in self.rows if since < seq <= cap)


async def test_a_cancelled_publish_still_reaches_every_subscriber():
    """T1004: "row landed" must mean "delivered at least once", cancel or not.

    ``abort()`` cancels the turn task at whatever await it is sitting in — often
    the shielded ``append_event``. The old cancellation branch advanced ``_seq``
    and re-raised *before* ``sub.offer``: the row was in sqlite, the counter
    agreed with it, and no subscriber ever saw the frame. A client cannot repair
    that: it is never told a seq went missing (``replay(since)`` starts at the
    last frame it *did* get, so the hole is only visible to someone reading the
    store). Repeated 20x so the assertion is a rate, not one lucky schedule.
    """
    for n in range(20):
        store = _RowFirstGatedStore()
        bus = EventBus(store)
        await bus.start()
        sub = bus.subscribe()

        task = asyncio.create_task(bus.publish("part.delta", "ses_1", {"n": n}))
        while not store.landed.is_set():  # let the write become durable
            await asyncio.sleep(0)
        task.cancel()  # abort lands after the INSERT, before the fan-out
        store.release.set()

        with pytest.raises(asyncio.CancelledError):
            await task

        assert store.rows == [1], "the row really landed"
        assert bus.latest_seq == 1, "the counter agrees with the row"
        frame = await asyncio.wait_for(sub.__anext__(), timeout=5.0)
        assert (event_seq(frame), event_type(frame)) == (1, "part.delta"), (
            f"iteration {n}: the durable event never reached the subscriber"
        )
        await sub.aclose()


async def test_a_failed_write_is_still_never_announced():
    """The other half of the rule: no row ⇒ no frame, no counter advance.

    `publish` now fans out on the cancelled path too, so this pins that the
    *only* thing licensing an announcement is a write that landed.
    """

    class _Failing(_RowFirstGatedStore):
        async def append_event(self, *, seq: int, **_: object) -> None:
            self.rows.append(seq)
            raise RuntimeError("disk full")

    store = _Failing()
    bus = EventBus(store)
    await bus.start()
    sub = bus.subscribe()

    with pytest.raises(RuntimeError):
        await bus.publish("x", None, {})
    assert bus.latest_seq == 0, "a failed write must not move the counter"
    with pytest.raises(TimeoutError):
        await asyncio.wait_for(sub.__anext__(), timeout=0.05)
    await sub.aclose()


class _DurableGatedStore:
    """Row lands, then an await the cancel holds open — aiosqlite's real shape.

    ``SqliteStore.append_event`` ends by awaiting the aiosqlite future, so the
    row is already committed (autocommit, ``isolation_level=None``) when the
    cancel arrives. This store refuses a repeated ``seq`` the way sqlite's UNIQUE
    constraint does, which is what turns a stale counter into the
    ``DuplicateEvent`` T1019 is about.
    """

    def __init__(self) -> None:
        self.landed = asyncio.Event()
        self.gate = asyncio.Event()
        self.rows: list[tuple[int, str]] = []

    async def max_seq(self) -> int:
        return 0

    async def append_event(self, *, seq: int, type: str, **_: object) -> None:
        if any(existing == seq for existing, _ in self.rows):
            raise DuplicateEvent(f"event seq {seq} already exists ({type})")
        self.rows.append((seq, type))  # durable before the cancel below
        if type == "part.delta":
            self.landed.set()
            await self.gate.wait()  # never released: cancellation lands here

    async def count_since(self, since: int, until: int | None = None) -> int:
        cap = 10**9 if until is None else int(until)
        return sum(1 for seq, _ in self.rows if since < seq <= cap)


def _shutdown_cancel_wave(*actors: asyncio.Task) -> None:
    """Cancel *actors* and the shielded write task — what ``asyncio.run()`` does.

    ``_cancel_all_tasks`` walks ``asyncio.all_tasks(loop)``, so the shielded
    ``append_event`` task `publish` created with ``ensure_future`` is in the wave
    too — and that is the *only* writer that ever cancels it: a task cancel from
    ``abort()``/``wait_for``/an anyio cancel scope stops at the shield. The wave
    does not end the loop — it keeps running until the tasks settle — so a
    shutdown path that suppresses ``CancelledError`` can still publish afterwards.

    Everything else in the loop (pytest's own tasks) is spared, so the test does
    not fight the harness; the actors below plus the write task are exactly the
    set the real shutdown touches in this scenario.
    """
    current = asyncio.current_task()

    def shielded_write(task: asyncio.Task) -> bool:
        return "append_event" in getattr(task.get_coro(), "__qualname__", "")

    for task in asyncio.all_tasks():
        if task is current:
            continue
        if task in actors or shielded_write(task):
            task.cancel()


async def test_a_cancelled_write_that_landed_is_counted_and_delivered():
    """T1019: a cancelled *task* is not a cancelled *statement*.

    `publish` treated ``write.cancelled()`` as "no row". aiosqlite runs the
    ``INSERT`` in a worker thread, so the loop-shutdown wave can cancel the write
    task with the row already committed: the counter stayed put, and the next
    publish — a shutdown path that survived the wave and kept working — reused
    that seq and hit ``DuplicateEvent`` against a row nobody counted. Read the
    row back and both halves of the invariant hold: the counter advances and the
    frame is delivered.
    """
    store = _DurableGatedStore()
    bus = EventBus(store)
    await bus.start()
    sub = bus.subscribe()

    publisher = asyncio.create_task(bus.publish("part.delta", "ses_1", {"n": 1}))
    while not store.landed.is_set():  # the row is in; the coroutine has not returned
        await asyncio.sleep(0)

    followed: dict[str, object] = {}

    async def shutdown_writer() -> None:
        # The shape of `runtime._watch` / `PtyBridge.close_all`: cancellation is
        # swallowed and the cleanup goes on writing.
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            pass
        try:
            followed["seq"] = await bus.publish("session.closed", "ses_1", {})
        except BaseException as exc:  # noqa: BLE001 - the test reports, not raises
            followed["error"] = exc

    writer = asyncio.create_task(shutdown_writer())
    await asyncio.sleep(0)
    _shutdown_cancel_wave(publisher, writer)

    with pytest.raises(asyncio.CancelledError):
        await publisher
    await writer  # completes: the landed row owns seq 1
    assert "error" not in followed, f"the next publish collided: {followed.get('error')}"
    assert followed["seq"] == 2
    assert store.rows == [(1, "part.delta"), (2, "session.closed")]
    assert bus.latest_seq == 2

    frame = await asyncio.wait_for(sub.__anext__(), timeout=5.0)
    assert (event_seq(frame), event_type(frame)) == (1, "part.delta"), (
        "the row that landed must still be announced, cancelled task or not"
    )
    await sub.aclose()


async def test_a_cancelled_write_whose_row_never_landed_does_not_advance_the_seq():
    """The other direction: nothing landed ⇒ nothing counted, and no gap.

    A write cancelled *before* the statement runs must leave the counter alone —
    advancing on a bare cancel would punch a hole in the sequence, which every
    reconnecting client would then have to guess about. The read-back answers
    "no row" here, so the next publish legitimately takes seq 1.
    """

    class _NeverLanded:
        def __init__(self) -> None:
            self.started = asyncio.Event()
            self.rows: list[int] = []
            self._gated = False

        async def max_seq(self) -> int:
            return 0

        async def append_event(self, *, seq: int, **_: object) -> None:
            if not self._gated:  # the first attempt is the one the cancel hits
                self._gated = True
                self.started.set()
                await asyncio.Event().wait()  # the INSERT never runs
            self.rows.append(seq)

        async def count_since(self, since: int, until: int | None = None) -> int:
            cap = 10**9 if until is None else int(until)
            return sum(1 for seq in self.rows if since < seq <= cap)

    store = _NeverLanded()
    bus = EventBus(store)
    await bus.start()
    sub = bus.subscribe()

    publisher = asyncio.create_task(bus.publish("lost", None, {"n": 1}))
    await store.started.wait()
    _shutdown_cancel_wave(publisher)
    with pytest.raises(asyncio.CancelledError):
        await publisher

    assert bus.latest_seq == 0, "no row ⇒ the counter must not move"
    with pytest.raises(TimeoutError):
        await asyncio.wait_for(sub.__anext__(), timeout=0.05)
    assert store.rows == []

    assert await bus.publish("after", None, {}) == 1  # the seq is free again
    frame = await asyncio.wait_for(sub.__anext__(), timeout=5.0)
    assert (event_seq(frame), event_type(frame)) == (1, "after")
    await sub.aclose()


async def test_an_abort_never_strands_a_stored_seq_no_subscriber_saw(tmp_path):
    """Same invariant through the **production** abort path (not a fake store).

    A real ``SqliteRuntime`` streams a real turn; ``store.append_event`` is held
    open for one ``part.delta`` *after* its row landed, then ``runtime.abort()``
    cancels the turn there. Every seq in sqlite must appear on a live subscriber:
    before T1004 exactly that delta was stored and never fanned out, which is what
    showed up in the E2E as ``{N: 'no host frame'}``.
    """
    tmp = tmp_path
    runtime = SqliteRuntime(
        tmp / "nini.db",
        workspace=tmp / "ws",
        provider=EchoProvider([text_turn("z" * 200, chunk_size=1)]),
    )
    await runtime.start()
    runtime.provider.delay = 0.01  # type: ignore[attr-defined]
    session = await runtime.create_session()

    store = runtime.store
    original = store.append_event
    landed = asyncio.Event()
    release = asyncio.Event()

    async def gated(**kwargs: object) -> None:
        await original(**kwargs)  # type: ignore[arg-type]
        if kwargs.get("type") == "part.delta" and not landed.is_set():
            landed.set()
            await release.wait()

    store.append_event = gated  # type: ignore[method-assign]

    # Subscribe after `session.created`, so every seq after it is a fact of the
    # turn rather than a registration race.
    subscription = runtime.bus.subscribe()
    floor = runtime.bus.latest_seq
    try:
        await runtime.prompt(session.id, "talk")
        await asyncio.wait_for(landed.wait(), timeout=10)

        abort = asyncio.create_task(runtime.abort(session.id))
        await asyncio.sleep(0.05)  # let the cancel be delivered into publish's await
        release.set()
        await asyncio.wait_for(abort, timeout=10)

        live: list[int] = []
        while True:
            try:
                live.append(int((await asyncio.wait_for(subscription.__anext__(), 0.2))["seq"]))
            except (TimeoutError, StopAsyncIteration):
                break

        stored = [item["seq"] for item in await runtime.replay(0)]
    finally:
        release.set()
        await subscription.aclose()
        await runtime.stop()

    stranded = sorted({seq for seq in stored if seq > floor} - set(live))
    assert stranded == [], f"stored but never delivered: {stranded}"


class _SlowReplayStore(_GatedStore):
    """Gated store that also serves the replay queries `replay()` issues."""

    async def count_since(self, since: int, until: int | None = None) -> int:
        cap = len(self.rows) if until is None else int(until)
        return sum(1 for seq in self.rows if since < seq <= cap)

    async def events_since(self, since: int, limit: int) -> list[dict]:
        return [
            {
                "seq": seq,
                "v": 1,
                "type": "t",
                "session": None,
                "data": {},
                "ts": "2026-01-01T00:00:00Z",
            }
            for seq in sorted(self.rows)
            if seq > since
        ][:limit]


async def test_open_stream_never_repeats_an_event_that_lands_mid_open():
    """`replay()` then `subscribe()` raced the publisher (duplicate seq on /ws).

    A publish that is mid-``append_event`` already holds the sequence; a replay
    read *and* a subscription registered in that window both see its event. The
    atomic opener takes the same lock, so the replay watermark and the
    subscription baseline are the same instant.
    """
    store = _SlowReplayStore()
    bus = EventBus(store)
    await bus.start()

    publishing = asyncio.create_task(bus.publish("racing", None, {"n": 1}))
    for _ in range(50):  # let publish take the lock and block on the write
        if bus._lock.locked():
            break
        await asyncio.sleep(0)
    opening = asyncio.create_task(bus.open_stream(0))
    await asyncio.sleep(0.01)
    assert not opening.done(), "the opener must wait for the in-flight publish"

    store.release.set()
    replayed, subscription = await asyncio.wait_for(opening, timeout=10.0)
    assert await publishing == 1
    assert seqs(replayed) == [1], "the racing event is part of the replay"

    await bus.publish("after", None, {"n": 2})
    following = await asyncio.wait_for(subscription.__anext__(), timeout=10.0)
    assert event_seq(following) == 2, "and must not be streamed a second time"
    await subscription.aclose()


async def _drain(bus: EventBus, since: int, total: int) -> list[int]:
    """Open a stream mid-publish and read until ``total`` events exist."""
    events, subscription = await bus.open_stream(since, 10_000)
    seen = [event_seq(event) for event in events]
    try:
        while bus.latest_seq < total or not seen:
            seen.append(event_seq(await asyncio.wait_for(subscription.__anext__(), 10.0)))
            if len(seen) >= total:
                break
    finally:
        await subscription.aclose()
    return seen


async def test_open_stream_loses_and_repeats_nothing_under_concurrent_publish(tmp_path):
    """Property: an opener attached mid-flight still sees each event exactly once."""
    store, bus = await open_bus(tmp_path)
    total = 40

    async def publish_all() -> None:
        for _ in range(total):
            await bus.publish("tick", None, {})
            await asyncio.sleep(0)

    publisher = asyncio.create_task(publish_all())
    drains = [asyncio.create_task(_drain(bus, 0, total)) for _ in range(5)]
    seen_per_drain = await asyncio.gather(*drains)
    await publisher

    for seen in seen_per_drain:
        assert seen == list(range(1, total + 1)), (
            f"stream saw {len(seen)} events, duplicates={len(seen) - len(set(seen))}"
        )
    await store.close()


# ---------------------------------------------------------------------------
# replay moved out of the publish lock (perf 2.3)
#
# The replay of a reconnecting client used to run inside `EventBus._lock`, so
# every `publish()` waited for the whole backlog read. These tests pin the new
# three-phase opener: watermark under the lock → replay outside it → tail +
# register under it. The latches below are the tests' own synchronisation
# points (a stand-in for a slow store); production code has no sleeps.
# ---------------------------------------------------------------------------


class _GatedReplayStore(SqliteStore):
    """``SqliteStore`` whose *first* replay read waits for the test to release it.

    Rows are fetched first, then the gate is held: the sqlite connection is free
    while the replay "runs", exactly like a replay that is slow because it is
    materialising / shipping a large backlog.
    """

    def __init__(self, path) -> None:
        super().__init__(path)
        self.replay_entered = asyncio.Event()
        self.replay_release = asyncio.Event()
        self._gated = False

    async def events_since(self, since: int, limit: int) -> list[dict]:
        rows = await super().events_since(since, limit)
        if not self._gated:
            self._gated = True
            self.replay_entered.set()
            await self.replay_release.wait()
        return rows

    async def max_seq(self) -> int:
        return await super().max_seq()


class _OwnerTrackingLock(asyncio.Lock):
    """The publish lock, remembering **who** holds it — ``asyncio.Lock`` keeps that private.

    The property under test is a lock *relation* ("the replay must not own the
    lock a live publish needs"), not a duration, so the test needs the holder.
    Swapping the bus's lock for this subclass makes the holder observable
    without touching production code.

    Wall clocks are deliberately **not** the judge here. An earlier version of
    `test_replay_of_5000_events_does_not_block_a_publish` asserted
    ``publish_ms < replay_ms / 2``; on the 2-core CI runner the mid-replay
    *commit* alone took 104.6 ms of a 125.8 ms replay (83%), with the lock
    discipline perfectly intact — a commit's latency scales with the disk, while
    the replay's duration is mostly the test's own fixed ``sleep`` (T1165).
    """

    def __init__(self) -> None:
        super().__init__()
        self.owner: asyncio.Task | None = None

    async def acquire(self) -> bool:
        granted = await super().acquire()
        if granted:
            self.owner = asyncio.current_task()
        return granted

    def release(self) -> None:
        self.owner = None
        super().release()

    @staticmethod
    def name_of(task: asyncio.Task | None) -> str:
        return "nobody" if task is None else task.get_name()


async def test_publishes_during_a_replay_are_neither_gapped_nor_duplicated(tmp_path):
    """400 persisted + 200 published *while* the replay runs ⇒ exactly 1..600.

    The opener must hand the 200 racing events over exactly once: not as part of
    the replay (they are past its watermark) and not twice through the tail.
    """
    store = _GatedReplayStore(tmp_path / "events.db")
    await store.open()
    bus = EventBus(store)
    await bus.start()
    for i in range(400):
        await bus.publish("history", None, {"i": i})

    opening = asyncio.create_task(bus.open_stream(0))
    await asyncio.wait_for(store.replay_entered.wait(), 10.0)

    racing = [await bus.publish("live", None, {"i": i}) for i in range(200)]
    assert racing == list(range(401, 601)), "publishing must not wait for the replay"
    assert not opening.done(), "the replay is still held open"

    store.replay_release.set()
    events, subscription = await asyncio.wait_for(opening, 10.0)
    seen = [event_seq(event) for event in events]
    try:
        while len(seen) < 600:
            seen.append(event_seq(await asyncio.wait_for(subscription.__anext__(), 10.0)))
    finally:
        await subscription.aclose()

    assert seen == list(range(1, 601)), (
        f"got {len(seen)} seqs, duplicates={len(seen) - len(set(seen))}, "
        f"gaps={sorted(set(range(1, 601)) - set(seen))[:5]}"
    )
    await store.close()


async def test_replay_of_5000_events_does_not_block_a_publish(tmp_path):
    """The replay never owns the lock a live publish has to take.

    Under the old opener both took the same lock, so the publish queued behind
    the whole read (the 26 ms stall the benchmark measures). The replay is held
    open by a test gate, so the lock's state while it reads is a **fact at one
    instant** — not a sample statistic that a stalled event loop can turn into a
    false red (T1171). The earlier versions measured either two wall clocks or
    ``len(owners) >= 2``; both were reproducible reds when the runner stalled
    while the lock discipline was intact.
    """
    store = _GatedReplayStore(tmp_path / "events.db")
    await store.open()
    # Same cap as the benchmark: the heartbeat below publishes from the first
    # scheduling tick, so the backlog must stay comfortably under the limit.
    bus = EventBus(store, replay_limit=12_000)
    lock = _OwnerTrackingLock()
    bus._lock = lock
    await bus.start()
    for i in range(5000):
        await bus.publish("filler", None, {"i": i})

    beat_once = asyncio.Event()
    stop = asyncio.Event()

    async def heartbeat() -> None:
        # A live `part.delta` publisher: must keep ticking while the replay runs.
        while not stop.is_set():
            await bus.publish("heartbeat", None, {})
            beat_once.set()
            await asyncio.sleep(0.005)

    beat = asyncio.create_task(heartbeat(), name="heartbeat")
    opening = asyncio.create_task(bus.open_stream(0), name="opener")
    subscription = None
    try:
        await asyncio.wait_for(store.replay_entered.wait(), 10.0)

        # The replay is parked inside its read (the gate holds it there): no
        # I/O, no cursor, and therefore the opener must not own the publish
        # lock. One instantaneous observation is enough — the gate makes the
        # property true for as long as we choose, however late the loop wakes.
        assert not lock.locked(), (
            "the replay held the publish lock while it was reading: "
            f"owner={_OwnerTrackingLock.name_of(lock.owner)}"
        )

        await asyncio.wait_for(beat_once.wait(), 10.0)
        seq = await asyncio.wait_for(bus.publish("live", None, {"during": "replay"}), 10.0)
        assert not opening.done(), "the replay is still parked in its read"

        store.replay_release.set()
        events, subscription = await asyncio.wait_for(opening, 30.0)
        stop.set()
        await beat

        replayed = seqs(events)
        assert replayed == list(range(1, len(replayed) + 1)), "replay is contiguous from 1"
        assert len(replayed) >= 5000
        base = len(replayed)
        assert seq > base, "the timed publish landed after the replay watermark"
        # EVERY event published mid-replay (heartbeats included) is the tail: the
        # stream picks up right after the watermark and delivers each exactly once.
        expected_tail = list(range(base + 1, bus.latest_seq + 1))
        tail = [
            event_seq(await asyncio.wait_for(subscription.__anext__(), 10.0)) for _ in expected_tail
        ]
        assert tail == expected_tail
        assert tail.count(seq) == 1
    finally:
        store.replay_release.set()
        stop.set()
        await beat
        if subscription is not None:
            await subscription.aclose()
        elif not opening.done():
            try:
                _, leftover = await asyncio.wait_for(opening, 10.0)
                await leftover.aclose()
            except (TimeoutError, asyncio.CancelledError):
                opening.cancel()
        await store.close()


async def test_publish_inside_a_write_transaction_raises_and_announces_nothing(tmp_path):
    """T1020: publish inside ``_write_transaction()`` must not run (or wait) silently.

    On a ``:memory:`` store ``append_event`` shares the transaction's connection,
    so a rollback would delete an event already offered to subscribers. On a
    file-backed store the two connections are separate — SQLite's write lock
    blocks the event INSERT until the transaction ends (measured: the old code
    waited ~67 s and raised ``StoreBusy``), and the event would still outlive a
    rollback. The guard turns both shapes into a loud ``RuntimeError`` with no
    row, no seq advance and no frame.
    """
    store, bus = await open_bus(tmp_path)
    subscription = bus.subscribe()
    try:
        with pytest.raises(RuntimeError, match="transaction"):
            async with store._write_transaction():
                await bus.publish("in.tx", None, {"n": 1})
        assert store.in_transaction is False
        assert bus.latest_seq == 0
        assert await store.max_seq() == 0

        # The bus keeps working once the transaction is closed, and nothing
        # stale is sitting in the subscriber's queue.
        assert await bus.publish("after", None, {"n": 2}) == 1
        first = await asyncio.wait_for(subscription.__anext__(), timeout=10.0)
        assert (event_seq(first), event_type(first)) == (1, "after")
        assert await store.max_seq() == 1
    finally:
        await subscription.aclose()
        await store.close()


async def test_publish_inside_a_shared_connection_transaction_raises(tmp_path):
    """T1020: a ``BEGIN`` on the shared connection (where events are written) is refused."""
    store, bus = await open_bus(tmp_path)
    try:
        await store.db.execute("BEGIN IMMEDIATE")
        try:
            with pytest.raises(RuntimeError, match="transaction"):
                await bus.publish("in.tx", None, {})
        finally:
            await store.db.execute("ROLLBACK")
        assert store.in_transaction is False
        assert bus.latest_seq == 0
        assert await store.max_seq() == 0
        assert await bus.publish("after", None, {}) == 1
    finally:
        await store.close()


async def test_in_transaction_is_task_local(tmp_path):
    """The guard is task-local: another coroutine's ``_write_transaction`` is not "ours".

    SQLite still serialises the actual write (a concurrent publish waits on the
    busy window instead of failing the guard), but only the task inside the
    transaction reports ``in_transaction`` — so a future publish from an
    unrelated coroutine is not refused as a false positive.
    """
    store, bus = await open_bus(tmp_path)
    entered = asyncio.Event()
    release = asyncio.Event()
    seen: dict[str, bool] = {}

    async def writer() -> None:
        async with store._write_transaction():
            seen["writer"] = store.in_transaction
            entered.set()
            await release.wait()
        seen["after"] = store.in_transaction

    task = asyncio.create_task(writer())
    try:
        await asyncio.wait_for(entered.wait(), timeout=10.0)
        seen["main"] = store.in_transaction
    finally:
        release.set()
        await task
        await store.close()
    assert seen == {"writer": True, "after": False, "main": False}
    assert bus.latest_seq == 0


async def test_open_stream_still_resyncs_when_the_backlog_exceeds_the_limit(tmp_path):
    """Over-limit backlog ⇒ one ``resync.required`` (watermark as ``latest``).

    Moving the replay out of the lock must not turn an over-limit backlog into a
    partial replay, and the subscription must still be live afterwards.
    """
    store = SqliteStore(tmp_path / "events.db")
    await store.open()
    bus = EventBus(store, replay_limit=10)
    await bus.start()
    for i in range(100):
        await bus.publish("history", None, {"i": i})

    events, subscription = await bus.open_stream(0)
    assert len(events) == 1
    assert event_type(events[0]) == "resync.required"
    assert event_data(events[0]) == {"since": 0, "latest": 100}
    assert bus.subscriber_count == 1

    seq = await bus.publish("after", None, {})
    following = await asyncio.wait_for(subscription.__anext__(), 10.0)
    assert event_seq(following) == seq == 101
    await subscription.aclose()
    await store.close()


# ---------------------------------------------------------------------------
# T1042 / T1043: cancelled-write read-back
# ---------------------------------------------------------------------------
class _CountFailsButHasSeqStore:
    """Row-last-gated store whose range probe fails but exact `has_seq` answers."""

    def __init__(self, *, has_seq_answer: bool | None) -> None:
        self.landed = asyncio.Event()
        self.gate = asyncio.Event()
        self.rows: list[int] = []
        self.has_seq_calls: list[int] = []
        self._has_seq_answer = has_seq_answer

    async def max_seq(self) -> int:
        return max(self.rows) if self.rows else 0

    async def append_event(self, *, seq: int, type: str, **_: object) -> None:
        if seq in self.rows:
            raise DuplicateEvent(f"event seq {seq} already exists ({type})")
        self.rows.append(seq)
        if type == "part.delta":
            self.landed.set()
            await self.gate.wait()

    async def count_since(self, since: int, until: int | None = None) -> int:
        raise RuntimeError("range probe could not answer")

    async def has_seq(self, seq: int) -> bool:
        self.has_seq_calls.append(int(seq))
        if self._has_seq_answer is None:
            raise RuntimeError("exact probe could not answer either")
        return bool(self._has_seq_answer)


async def test_a_failed_range_probe_retries_with_exact_has_seq():
    """T1042 (B): when `count_since` cannot answer, `has_seq` decides the row.

    The range probe is the first read-back. If it is itself cancelled or raises
    (the shutdown wave can do that), the store's primary-key probe gets one
    retry: the row exists, so the seq must advance and the frame must be
    delivered — without it the next publish collides with `DuplicateEvent`.
    """
    store = _CountFailsButHasSeqStore(has_seq_answer=True)
    bus = EventBus(store)
    await bus.start()
    sub = bus.subscribe()

    publisher = asyncio.create_task(bus.publish("part.delta", "ses_1", {"n": 1}))
    while not store.landed.is_set():
        await asyncio.sleep(0)
    _shutdown_cancel_wave(publisher)

    with pytest.raises(asyncio.CancelledError):
        await publisher

    assert store.has_seq_calls == [1], "the exact probe was not retried"
    assert store.rows == [1], "the row really landed"
    assert bus.latest_seq == 1, "the exact probe must advance the counter"
    assert await bus.publish("after", None, {}) == 2
    frame = await asyncio.wait_for(sub.__anext__(), timeout=5.0)
    assert (event_seq(frame), event_type(frame)) == (1, "part.delta")
    await sub.aclose()


async def test_unknown_stays_silent_but_restart_reconciles_to_the_store():
    """T1042: when both probes fail, the row stays UNKNOWN — restart repairs it.

    Nothing is announced and the counter does not advance (a phantom frame is
    unrepairable). The row is still in the store, so the next `EventBus.start()`
    seeds `_seq` from `max_seq()` and the following publish continues at +1
    instead of colliding with `DuplicateEvent`.
    """
    store = _CountFailsButHasSeqStore(has_seq_answer=None)
    bus = EventBus(store)
    await bus.start()

    publisher = asyncio.create_task(bus.publish("part.delta", "ses_1", {"n": 1}))
    while not store.landed.is_set():
        await asyncio.sleep(0)
    _shutdown_cancel_wave(publisher)
    with pytest.raises(asyncio.CancelledError):
        await publisher

    assert store.rows == [1]
    assert bus.latest_seq == 0, "UNKNOWN must not fabricate an announcement"
    assert store.has_seq_calls == [1]

    restarted = EventBus(store)
    await restarted.start()
    assert restarted.latest_seq == 1, "start() must seed the counter from the row"
    assert await restarted.publish("after", None, {}) == 2
    assert store.rows == [1, 2]


class _CountingReadBackStore:
    """Normal appends finish at once; only a `"slow"` event is gated after landing."""

    def __init__(self) -> None:
        self.landed = asyncio.Event()
        self.release = asyncio.Event()
        self.rows: list[int] = []
        self.count_calls = 0

    async def max_seq(self) -> int:
        return max(self.rows) if self.rows else 0

    async def append_event(self, *, seq: int, type: str, **_: object) -> None:
        self.rows.append(seq)
        if type == "slow":
            self.landed.set()
            await self.release.wait()

    async def count_since(self, since: int, until: int | None = None) -> int:
        self.count_calls += 1
        cap = 10**9 if until is None else int(until)
        return sum(1 for seq in self.rows if since < seq <= cap)


async def test_normal_publish_does_no_read_back_only_a_cancelled_write_does():
    """T1043: the extra store round trip exists only on the cancelled cold path."""
    store = _CountingReadBackStore()
    bus = EventBus(store)
    await bus.start()
    assert await bus.publish("normal", None, {}) == 1
    assert store.count_calls == 0

    task = asyncio.create_task(bus.publish("slow", None, {"n": 2}))
    while not store.landed.is_set():
        await asyncio.sleep(0)
    # The shutdown wave cancels the shielded write task too — the only path on
    # which `publish` has to read the row back.
    _shutdown_cancel_wave(task)
    with pytest.raises(asyncio.CancelledError):
        await task
    assert store.count_calls == 1
