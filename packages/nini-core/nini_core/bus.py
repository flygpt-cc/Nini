"""Monotonic, persisted, fan-out event bus.

Guarantees
----------
* **No gaps, no duplicates**: `seq` starts at 1 and is assigned under one lock;
  the row is written to the store *before* the counter advances and before any
  subscriber sees the event. A failed write therefore leaves `seq` untouched.
* **Restart continues the sequence**: `start()` seeds the counter from
  `store.max_seq()`.
* **Slow subscribers never block publishing**: each subscriber gets a bounded
  queue. When it overflows, the oldest frames are dropped, a ``resync.required``
  event is synthesised for that subscriber, and publishing continues.
* **Replay is gap-aware**: `replay(since, limit)` returns the events with
  ``seq > since``. If the backlog exceeds ``limit`` (contract: 5000), it returns
  a single ``resync.required`` event instead, which the service forwards as-is.
"""

from __future__ import annotations

import asyncio
from collections import deque
from typing import Any

from ._compat import WireEvent, iso_now, make_event, to_iso
from .store import Store

_RESYNC = object()
_CLOSED = object()


class _Subscriber:
    __slots__ = ("queue", "last_seq", "dropped", "overflow")

    def __init__(self, maxsize: int) -> None:
        self.queue: asyncio.Queue[Any] = asyncio.Queue(maxsize=maxsize)
        self.last_seq = 0
        self.dropped = 0
        self.overflow = False

    def offer(self, event: WireEvent) -> None:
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
        """Persist + broadcast one event. Returns the assigned ``seq``."""
        if self._closed:
            raise RuntimeError("EventBus has been stopped")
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
                    # Keep waiting even if cancellation is re-delivered; a
                    # `write` that was itself cancelled is a failed write (no row).
                    while not write.done():
                        try:
                            await asyncio.shield(write)
                        except asyncio.CancelledError:
                            continue
                    if not write.cancelled() and write.exception() is None:
                        self._seq = max(self._seq, seq)
                    raise
            else:
                self._ring.append(event)
            # Only advance after the durable write succeeded: no gaps on failure.
            self._seq = seq
            for sub in list(self._subs):
                sub.offer(event)
            return seq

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
        """Replay **and** subscribe in one critical section.

        `publish()` writes the row, advances `_seq` and only then fans out, all
        while holding `_lock`. A caller that replays and *then* subscribes can
        therefore register mid-publish: `_seq` still reads N while the row for
        N+1 is already durable, so the replay *and* the fan-out both deliver
        N+1 — a duplicate `seq` on one connection (seen as a flaky
        `test_core_runtime_serves_rest_and_ws`). Taking the same lock makes the
        replay watermark and the subscription baseline agree: every event after
        `since` is delivered exactly once.
        """
        async with self._lock:
            events = await self.replay(since, limit)
            sub = _Subscriber(self.queue_size)
            sub.last_seq = self._seq
            self._subs.add(sub)
            return events, Subscription(self, sub)

    async def replay(self, since: int, limit: int | None = None) -> list[Any]:
        """Return the events with ``seq > since`` (ascending).

        If the backlog is larger than ``limit`` — or older events were pruned —
        a single ``resync.required`` event is returned instead of a partial gap.
        """
        limit = self.replay_limit if limit is None else int(limit)
        since = max(int(since or 0), 0)
        limit = max(limit, 1)
        latest = self._seq

        if self._store is not None:
            latest = max(latest, await self._store.max_seq())
            backlog = await self._store.count_since(since)
            if backlog > limit:
                return [self._resync_event(since, latest)]
            rows = await self._store.events_since(since, limit)
        else:
            rows = [dict(e) for e in self._ring if e["seq"] > since]
            pruned = bool(self._ring) and since + 1 < self._ring[0]["seq"] and since < latest
            if len(rows) > limit or pruned:
                return [self._resync_event(since, latest)]

        return [
            make_event(
                seq=row["seq"],
                type=row["type"],
                session=row.get("session"),
                data=row.get("data") or {},
                ts=to_iso(row.get("ts")),
                v=row.get("v", self.version),
            )
            for row in rows
        ]

    def _resync_event(self, since: int, latest: int) -> WireEvent:
        return make_event(
            seq=latest,
            type="resync.required",
            session=None,
            data={"since": since, "latest": latest},
            v=self.version,
        )
