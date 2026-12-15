"""Monotonic, persisted, fan-out event bus.

Guarantees
----------
* **No gaps, no duplicates**: `seq` starts at 1 and is assigned under one lock;
  the row is written to the store *before* the counter advances and before any
  subscriber sees the event. A failed write therefore leaves `seq` untouched —
  and "failed" is a fact about the *store*, never about the caller: a cancelled
  write is read back (``count_since``), because `SqliteStore.append_event` runs
  its ``INSERT`` in aiosqlite's worker thread and a cancel can land with the row
  already committed. "Row exists" and "counter advanced" hold together or the
  failure path repairs them explicitly; neither is inferred from the cancel.
* **A durable event is always offered to every subscriber queue**: cancellation
  is honoured only *up to* the write. Once the row exists, the counter advances
  and every subscriber is offered the frame **before** the `CancelledError` is
  re-raised (mirrors the `_settle.py` rule: the row decides, not the caller's
  intent).
  "At least once" ends at the subscriber's **bounded queue**, not at the
  socket: a full queue drops the backlog and replaces it with one
  ``resync.required`` frame, which the client repairs by replay (T1020 — this
  is the design, not a bug in `_announce`). Aborting a turn can therefore
  cancel the turn without silently dropping the event it was publishing.
* **`publish()` refuses to run inside a store transaction**: if the store
  reports ``in_transaction`` (shared connection open transaction, or this task
  inside ``_write_transaction()``), `publish` raises :class:`RuntimeError`
  before writing or announcing (T1020). Otherwise a broadcast could outlive a
  rollback — subscribers would see an event whose state never committed.
* **Restart continues the sequence**: `start()` seeds the counter from
  `store.max_seq()`. That is also the reconciliation for an ``UNKNOWN``
  cancelled write (T1042): a row whose read-back could not answer is left
  un-announced, and the next `start()` — because the row, not the counter, is
  authoritative — seeds the counter past it, so subsequent events stay aligned
  with the store.
* **Slow subscribers never block publishing**: each subscriber gets a bounded
  queue. When it overflows, the oldest frames are dropped, a ``resync.required``
  event is synthesised for that subscriber, and publishing continues.
* **Replay is gap-aware**: `replay(since, limit)` returns the events with
  ``seq > since``. If the backlog exceeds ``limit`` (contract: 5000), it returns
  a single ``resync.required`` event instead, which the service forwards as-is.
* **Replay never blocks publishing**: `open_stream()` reads a watermark, does
  the (possibly large) replay *outside* the lock, then catches up the handful of
  events published meanwhile and registers the subscriber in one critical
  section. Publishing therefore never waits for a 5000-row replay.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
from collections import deque
from typing import Any

from ._compat import WireEvent, iso_now, make_event, to_iso
from .store import Store

log = logging.getLogger(__name__)

_RESYNC = object()
_CLOSED = object()

#: T1018 — read-only observation hook for the three-end E2E. When the
#: `NINI_E2E_BUS_TRACE` environment variable names a file, every `announce` and
#: subscriber `offer`/overflow writes one JSON line there so a missing frame can
#: be attributed to a stage (write/counter vs offer/queue vs socket/client).
#: Unset in production and tests: no behaviour change, no I/O.
_TRACE_FH: Any = None
_TRACE_PATH = ""


def _trace(record: dict[str, Any]) -> None:
    global _TRACE_FH, _TRACE_PATH
    path = os.environ.get("NINI_E2E_BUS_TRACE")
    if not path:
        return
    try:
        if _TRACE_FH is None or path != _TRACE_PATH:
            _TRACE_FH = open(path, "a", encoding="utf-8", buffering=1)
            _TRACE_PATH = path
        _TRACE_FH.write(json.dumps(record, separators=(",", ":")) + "\n")
    except OSError:
        pass


#: Rows converted per event-loop turn while replaying. A 6000-row backlog has to
#: be json-decoded and wrapped in one envelope per row; doing that in one go
#: blocks the loop for ~15 ms, which shows up as a gap in every live stream
#: (measured with ``scripts/bench_event_latency.py``). Pages bound that stall.
_REPLAY_PAGE = 512


def _store_in_transaction(store: Store | None) -> bool:
    """Does *store* report an open write transaction? (T1020)

    ``SqliteStore.in_transaction`` covers both the shared connection (where
    ``append_event`` writes) and the task-local ``_write_transaction()`` scope.
    Fake stores in tests may not expose the property at all — that is "no".
    """
    if store is None:
        return False
    probe = getattr(store, "in_transaction", False)
    return bool(probe() if callable(probe) else probe)


class _Subscriber:
    __slots__ = ("queue", "last_seq", "dropped", "overflow")

    def __init__(self, maxsize: int) -> None:
        self.queue: asyncio.Queue[Any] = asyncio.Queue(maxsize=maxsize)
        self.last_seq = 0
        self.dropped = 0
        self.overflow = False

    def offer(self, event: WireEvent) -> None:
        """Queue *event*; overflow drops the backlog for one ``resync.required``.

        T1020: "delivered at least once" ends at this bounded queue, not at the
        socket. A full queue means the consumer is too slow, so the backlog is
        dropped and a resync marker is queued instead — the client re-fetches
        the world. That is the design; do not "fix" it by blocking `publish`.
        """
        seq = event.get("seq") if isinstance(event, dict) else None
        try:
            self.queue.put_nowait(event)
        except asyncio.QueueFull:
            # Slow consumer: drop the backlog, flag a resync, keep publishing.
            self.dropped += 1
            self.overflow = True
            while True:
                try:
                    self.queue.get_nowait()
                except asyncio.QueueEmpty:
                    break
            try:
                self.queue.put_nowait(_RESYNC)
            except asyncio.QueueFull:  # pragma: no cover - defensive
                pass
            if isinstance(seq, int):
                _trace({"stage": "offer_overflow", "seq": seq, "dropped": self.dropped})
        else:
            if isinstance(seq, int):
                _trace({"stage": "offer", "seq": seq, "qsize": self.queue.qsize()})

    def close(self) -> None:
        try:
            self.queue.put_nowait(_CLOSED)
        except asyncio.QueueFull:  # pragma: no cover - defensive
            pass


class Subscription:
    """Async iterator over the live stream, registered eagerly on creation."""

    def __init__(self, bus: EventBus, subscriber: _Subscriber) -> None:
        self._bus = bus
        self._sub = subscriber
        self._closed = False

    def __aiter__(self) -> Subscription:
        return self

    async def __anext__(self) -> Any:
        while True:
            item = await self._sub.queue.get()
            if item is _CLOSED:
                self._closed = True
                raise StopAsyncIteration
            if item is _RESYNC:
                self._sub.overflow = False
                latest = self._bus.latest_seq
                return make_event(
                    seq=latest,
                    type="resync.required",
                    session=None,
                    data={"since": self._sub.last_seq, "latest": latest},
                    v=self._bus.version,
                )
            seq = int(item["seq"])
            if seq <= self._sub.last_seq:
                # Already delivered (or covered by the replay this subscriber
                # was opened with): never hand the same `seq` out twice.
                continue
            self._sub.last_seq = seq
            return make_event(
                seq=seq,
                type=item["type"],
                session=item.get("session"),
                data=item.get("data") or {},
                ts=item.get("ts"),
                v=item.get("v", self._bus.version),
            )

    async def aclose(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._bus._unregister(self._sub)

    async def __aenter__(self) -> Subscription:
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.aclose()


class EventBus:
    """Sequence authority + fan-out hub."""

    def __init__(
        self,
        store: Store | None = None,
        *,
        queue_size: int = 1000,
        replay_limit: int = 5000,
        version: int = 1,
        ring_size: int = 20000,
    ) -> None:
        self._store = store
        self.queue_size = int(queue_size)
        self.replay_limit = int(replay_limit)
        self.version = int(version)
        self._seq = 0
        self._lock = asyncio.Lock()
        self._subs: set[_Subscriber] = set()
        self._ring: deque[dict[str, Any]] = deque(maxlen=ring_size)
        self._started = False
        self._closed = False

    # -- lifecycle ---------------------------------------------------------
    async def start(self) -> None:
        if self._started:
            return
        if self._store is not None:
            self._seq = await self._store.max_seq()
        self._started = True

    async def stop(self) -> None:
        self._closed = True
        for sub in list(self._subs):
            sub.close()
        self._subs.clear()

    @property
    def latest_seq(self) -> int:
        return self._seq

    @property
    def started(self) -> bool:
        return self._started

    @property
    def subscriber_count(self) -> int:
        return len(self._subs)

    # -- publishing --------------------------------------------------------
    async def publish(
        self,
        type: str,
        session: str | None = None,
        data: dict[str, Any] | None = None,
        *,
        v: int | None = None,
    ) -> int:
        """Persist + broadcast one event. Returns the assigned ``seq``.

        Raises :class:`RuntimeError` if the store is currently inside a write
        transaction (T1020): a frame announced before the transaction commits
        can outlive its rollback, so publishing there is refused before
        anything is written or offered to subscribers.
        """
        if self._closed:
            raise RuntimeError("EventBus has been stopped")
        if _store_in_transaction(self._store):
            raise RuntimeError(
                "EventBus.publish must not be called inside a store transaction "
                "(a broadcast would outlive a rollback)"
            )
        async with self._lock:
            seq = self._seq + 1
            event = make_event(
                seq=seq,
                type=type,
                session=session,
                data=data or {},
                ts=iso_now(),
                v=v if v is not None else self.version,
            )
            if self._store is not None:
                # Shield the write: aborting a turn can cancel this coroutine at
                # any await point, and a cancel *between* the INSERT and the
                # counter advance would leave the row in sqlite while `_seq`
                # still pointed at it — the next publish would then reuse that
                # seq and hit DuplicateEvent. Waiting for the shielded write on
                # cancellation keeps the "row and counter advance together"
                # invariant intact (abort is exactly when this race shows up).
                #
                # anyio re-delivers cancellation on *every* await while a cancel
                # scope is cancelled, so the wait itself can be cancelled again:
                # keep waiting (the write is shielded and will finish) instead of
                # letting a second CancelledError skip the counter advance.
                write = asyncio.ensure_future(
                    self._store.append_event(
                        seq=seq,
                        v=event["v"],
                        type=type,
                        session=session,
                        data=event["data"],
                        ts=event["ts"],
                    )
                )
                try:
                    await asyncio.shield(write)
                except asyncio.CancelledError:
                    # Keep waiting even if cancellation is re-delivered.
                    while not write.done():
                        try:
                            await asyncio.shield(write)
                        except asyncio.CancelledError:
                            continue
                    if not write.cancelled() and write.exception() is None:
                        # The row is durable: the cancel arrived *after* the
                        # INSERT but *before* the fan-out below. Announcing here
                        # is what keeps "row landed ⇒ delivered" true (T1004:
                        # skipping it left the seq in sqlite and no frame on any
                        # subscriber, which a client cannot repair — it was never
                        # told a seq was missing).
                        self._announce(seq, event)
                    elif write.cancelled() and await self._write_landed(seq):
                        # A cancelled *task* is not a cancelled *statement*
                        # (T1019): the INSERT may have committed before the
                        # cancel reached the awaiting coroutine. Read back — the
                        # row, not the cancel, decides whether `seq` may advance.
                        # This read-back is the one cold-path store round trip
                        # taken while holding `_lock` (T1043). It happens only
                        # when a write was cancelled (normal publishes do no
                        # extra I/O) and it is one indexed probe — either a
                        # one-row `count_since` or, if that cannot answer, an
                        # exact primary-key `has_seq` retry (T1042). Measured
                        # on the 200-row events table (T1258 report, load ~200):
                        # `count_since(seq-1, seq)` p50 0.77 ms (worst 52 ms),
                        # `has_seq` p50 0.29 ms. So for N=1/10/100 publishers
                        # queued at shutdown the added wait is at most one
                        # probe span (~0.8 ms typical, ~52 ms worst), not N
                        # probes — accepted rather than moving the probe out of
                        # the lock (which would let the next publisher reuse the
                        # same `_seq + 1` before the read-back answers).
                        self._announce(seq, event)
                    raise
            else:
                self._ring.append(event)
            # Only advance after the durable write succeeded: no gaps on failure.
            self._announce(seq, event)
            return seq

    async def publish_many(
        self,
        items: list[tuple[str, str | None, dict[str, Any] | None]],
    ) -> list[int]:
        """Persist + broadcast several events in one store commit (T1172).

        Each item is ``(type, session, data)``; every event keeps its own ``seq``
        and its own frame, only the SQLite commit is shared. This is the
        ``part.delta`` batching path: ``_stream_assistant`` buffers a small burst
        of deltas and calls this once instead of one autocommit+fsync per token.
        A single-item call delegates to :meth:`publish` so the existing
        single-event cancellation semantics (and fakes) are unchanged.

        The batch's ``seq`` values are still assigned and announced under the
        one publish lock, in order, and the multi-row INSERT is atomic: either
        every row lands or none does, so a failure cannot punch a hole.
        """
        batch = list(items)
        if not batch:
            return []
        if len(batch) == 1:
            kind, session, data = batch[0]
            return [await self.publish(kind, session, data)]
        if self._closed:
            raise RuntimeError("EventBus has been stopped")
        if _store_in_transaction(self._store):
            raise RuntimeError(
                "EventBus.publish_many must not be called inside a store transaction "
                "(a broadcast would outlive a rollback)"
            )
        async with self._lock:
            base = self._seq
            built: list[tuple[int, str, str | None, WireEvent]] = []
            for offset, (kind, session, data) in enumerate(batch, 1):
                seq = base + offset
                event = make_event(
                    seq=seq,
                    type=kind,
                    session=session,
                    data=data or {},
                    ts=iso_now(),
                    v=self.version,
                )
                built.append((seq, kind, session, event))
            if self._store is not None:
                rows = [
                    {
                        "seq": seq,
                        "v": event["v"],
                        "type": kind,
                        "session": session,
                        "data": event["data"],
                        "ts": event["ts"],
                    }
                    for seq, kind, session, event in built
                ]
                append_events = getattr(self._store, "append_events", None)
                if callable(append_events):
                    write = asyncio.ensure_future(append_events(rows))
                else:

                    async def _sequential() -> None:
                        assert self._store is not None
                        for row in rows:
                            await self._store.append_event(**row)

                    write = asyncio.ensure_future(_sequential())
                try:
                    await asyncio.shield(write)
                except asyncio.CancelledError:
                    while not write.done():
                        try:
                            await asyncio.shield(write)
                        except asyncio.CancelledError:
                            continue
                    if not write.cancelled() and write.exception() is None:
                        for seq, _, _, event in built:
                            self._announce(seq, event)
                    elif write.cancelled():
                        answered, count = await self._probe_store(
                            self._store.count_since(base, base + len(built))
                        )
                        if answered and int(count or 0) == len(built):
                            for seq, _, _, event in built:
                                self._announce(seq, event)
                        else:
                            log.warning(
                                "event batch seq %d..%d: cancelled write could not be read back",
                                base + 1,
                                base + len(built),
                            )
                    raise
                for seq, _, _, event in built:
                    self._announce(seq, event)
            else:
                for _, _, _, event in built:
                    self._ring.append(event)
                for seq, _, _, event in built:
                    self._announce(seq, event)
            return [seq for seq, _, _, _ in built]

    def _announce(self, seq: int, event: WireEvent) -> None:
        """Advance `_seq` and offer *event* to every subscriber — in one sync block.

        The settlement point for a durable event: called on the normal path *and*
        on the cancelled path of `publish`, because the row, not the caller's
        intent, decides whether the event may be announced (the rule
        :func:`nini_core._settle.settle_conditionally` codifies for conditional
        writes). Deliberately contains no ``await``: cancellation can only be
        delivered at an await point, so counter and fan-out cannot be split apart
        — which is the whole bug: a `CancelledError` between them persisted the
        row and told nobody.
        """
        self._seq = max(self._seq, seq)
        _trace(
            {
                "stage": "announce",
                "seq": seq,
                "type": event.get("type") if isinstance(event, dict) else None,
                "subs": len(self._subs),
            }
        )
        for sub in list(self._subs):
            sub.offer(event)

    async def _probe_store(self, awaitable: Any) -> tuple[bool, Any]:
        """Await one read-back probe, surviving re-delivered cancellation.

        Returns ``(answered, value)``. A cancelled or failed probe is
        ``(False, None)`` — the caller must not read that as "no row".
        """
        probe = asyncio.ensure_future(awaitable)
        while not probe.done():
            try:
                await asyncio.shield(probe)
            except asyncio.CancelledError:
                continue  # re-delivery must not turn "unknown" into "not there"
            except Exception:  # noqa: BLE001 - the probe's failure is inspected below
                pass
        if probe.cancelled():
            return False, None
        error = probe.exception()
        if error is not None:
            log.warning("event seq read-back failed", exc_info=error)
            return False, None
        return True, probe.result()

    async def _write_landed(self, seq: int) -> bool:
        """Is row *seq* in the store, even though the write task was cancelled?

        ``write.cancelled()`` is a fact about the *task*, not about the
        statement. `SqliteStore.append_event` hands the ``INSERT`` to
        aiosqlite's worker thread and then awaits the result: in autocommit
        (``isolation_level=None``) the row is durable the moment the thread runs
        it, so a cancel delivered between the two leaves "task cancelled, row
        committed" — the case `publish` used to conflate with "no row".

        The shielded write task can only be cancelled by a cancel wave covering
        *every* task: event-loop shutdown (``asyncio.run()`` →
        ``_cancel_all_tasks()``). That wave does not end the loop — it keeps
        running until the cancelled tasks settle — so a shutdown path that
        suppresses ``CancelledError`` and keeps working (``runtime._watch``,
        ``PtyBridge.close_all``) can publish again and would then reuse
        ``_seq + 1`` against a row nobody counted: the ``DuplicateEvent`` T1019
        reproduced.

        The read-back is the ``_settle.py`` rule applied to an unconditional
        write: ask the store, do not infer from the caller. ``False`` here means
        "the probe answered: no such row", or "the probes could not answer" —
        and an unreadable store is not a licence to advance either, because a
        phantom frame is unrepairable while a skipped seq is at least visible.

        T1042: when ``count_since`` cannot answer (its own probe was cancelled
        or raised), retry with the store's exact primary-key probe
        :meth:`Store.has_seq` — one b-tree lookup, not a range query. If that
        also cannot answer, the row state stays UNKNOWN; the warning is logged
        and the next `start()` seeds ``_seq`` from ``store.max_seq()``, which
        repairs the alignment on restart.

        A write that *failed* (raised) is never read back this way: a row with
        our ``seq`` that we did not write belongs to another bus on the same
        database, and announcing our payload over it would be a lie.
        """
        store = self._store
        if store is None:  # pragma: no cover - guarded by the caller
            return False
        answered, count = await self._probe_store(store.count_since(max(seq - 1, 0), seq))
        if answered:
            return bool(count)
        has_seq = getattr(store, "has_seq", None)
        if callable(has_seq):
            answered, present = await self._probe_store(has_seq(seq))
            if answered:
                return bool(present)
        log.warning("event seq %d: cancelled write could not be read back", seq)
        return False

    # -- subscription ------------------------------------------------------
    def subscribe(self) -> Subscription:
        sub = _Subscriber(self.queue_size)
        sub.last_seq = self._seq
        self._subs.add(sub)
        return Subscription(self, sub)

    def _unregister(self, sub: _Subscriber) -> None:
        self._subs.discard(sub)

    # -- replay ------------------------------------------------------------
    async def open_stream(self, since: int, limit: int | None = None) -> tuple[list[Any], Any]:
        """Replay **and** subscribe, without holding the publish lock over the replay.

        Replaying a reconnecting client can read thousands of rows. Doing that
        under `_lock` stalled every `publish()` — and therefore every live
        ``part.delta`` — for the whole read. The opener now runs in three phases:

        1. **watermark under the lock** — one read of `_seq`, no I/O;
        2. **replay outside the lock** — every event with
           ``since < seq <= watermark`` (a single ``resync.required`` instead
           when that backlog exceeds ``limit``);
        3. **tail + register under the lock** — the events published while the
           replay ran (``watermark < seq <= _seq``) are read *and* the subscriber
           joins the fan-out in the same critical section.

        `publish()` writes, advances `_seq` and fans out while holding `_lock`,
        so no event can land between the tail read and the registration: replay ∪
        queue covers every `seq` after `since` exactly once. The tail only spans
        the replay's own duration, never the whole backlog, which is what removes
        the stall.
        """
        since = max(int(since or 0), 0)
        async with self._lock:
            watermark = self._seq
        events = await self._replay_until(since, limit, watermark)

        # A resync tells the client to re-fetch the world: none of the backlog is
        # streamed, so the subscription only has to carry what comes next.
        resync = len(events) == 1 and events[0]["type"] == "resync.required"

        async with self._lock:
            sub = _Subscriber(self.queue_size)
            if resync:
                sub.last_seq = self._seq
            else:
                # The replay already delivered up to the watermark; queue the
                # tail (watermark, _seq] so the subscriber starts exactly where
                # the replay stopped. An overflowing tail goes through the normal
                # resync path (`_Subscriber.offer`).
                sub.last_seq = watermark
                tail = await self._replay_until(watermark, self.replay_limit, self._seq)
                for event in tail:
                    sub.offer(event)
            self._subs.add(sub)
        return events, Subscription(self, sub)

    async def replay(self, since: int, limit: int | None = None) -> list[Any]:
        """Return the events with ``seq > since`` (ascending).

        If the backlog is larger than ``limit`` — or older events were pruned —
        a single ``resync.required`` event is returned instead of a partial gap.
        """
        return await self._replay_until(since, limit, None)

    async def _replay_until(self, since: int, limit: int | None, until: int | None) -> list[Any]:
        """Events with ``since < seq <= until`` (ascending), or one ``resync``.

        `until` bounds the read to a watermark taken under the lock, so the
        caller can replay outside the lock without picking up an event a
        concurrent `publish()` makes durable mid-read — that one is caught up by
        the tail under the lock instead. ``until=None`` means "no upper bound",
        which is what the public `replay()` needs: another writer sharing the
        database may have appended rows past this bus's own `_seq`.

        Rows are read and converted :data:`_REPLAY_PAGE` at a time, yielding to
        the loop between pages: a 6000-row backlog materialised in one go froze
        the loop for ~15 ms (json decode + envelope per row), which stalls live
        publishing just as surely as the old lock did.
        """
        limit = self.replay_limit if limit is None else int(limit)
        since = max(int(since or 0), 0)
        limit = max(limit, 1)
        latest = self._seq if until is None else max(int(until), 0)

        if self._store is not None:
            if until is None:
                latest = max(latest, await self._store.max_seq())
            if await self._store.count_since(since, until) > limit:
                return [self._resync_event(since, latest)]
            return await self._replay_pages(since, limit, latest)

        rows = [dict(e) for e in self._ring if since < e["seq"] <= latest]
        pruned = bool(self._ring) and since + 1 < self._ring[0]["seq"] and since < latest
        if len(rows) > limit or pruned:
            return [self._resync_event(since, latest)]
        return await self._materialise(rows)

    async def _replay_pages(self, since: int, limit: int, latest: int) -> list[Any]:
        """Page through ``since < seq <= latest`` so the loop keeps running.

        `events_since` has no upper bound, so each page is capped at `latest`
        here: an event that becomes durable mid-read must not appear in the
        replay *and* again in the tail (a duplicate `seq` on one connection).
        """
        events: list[Any] = []
        cursor = since
        store = self._store
        if store is None:  # pragma: no cover - only reachable when a store exists
            return events
        while len(events) < limit and cursor < latest:
            size = min(_REPLAY_PAGE, limit - len(events))
            page = await store.events_since(cursor, size)
            if not page:
                break
            for row in page:
                if row["seq"] > latest:
                    return events
                events.append(self._wire(row))
            cursor = int(page[-1]["seq"])
            if len(page) < size or cursor >= latest:
                break
            await asyncio.sleep(0)
        return events

    async def _materialise(self, rows: list[dict[str, Any]]) -> list[Any]:
        """Convert ring rows to envelopes, yielding every :data:`_REPLAY_PAGE`."""
        events: list[Any] = []
        for start in range(0, len(rows), _REPLAY_PAGE):
            events.extend(self._wire(row) for row in rows[start : start + _REPLAY_PAGE])
            if start + _REPLAY_PAGE < len(rows):
                await asyncio.sleep(0)
        return events

    def _wire(self, row: dict[str, Any]) -> WireEvent:
        return make_event(
            seq=row["seq"],
            type=row["type"],
            session=row.get("session"),
            data=row.get("data") or {},
            ts=to_iso(row.get("ts")),
            v=row.get("v", self.version),
        )

    def _resync_event(self, since: int, latest: int) -> WireEvent:
        return make_event(
            seq=latest,
            type="resync.required",
            session=None,
            data={"since": since, "latest": latest},
            v=self.version,
        )
