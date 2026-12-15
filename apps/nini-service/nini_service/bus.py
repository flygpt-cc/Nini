"""The daemon's event log: monotonic `seq`, sqlite persistence, live fan-out.

Contract §1 requires one monotonic sequence, persisted across restarts, that
clients reconnect to with `?since=`. The bus owns that sequence: runtime events,
filesystem events and PTY events all pass through `publish()` so a single stream
is guaranteed. Subscribers get a bounded queue; a client that cannot keep up is
dropped instead of slowing the publisher down.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import aiosqlite

from nini_service.models import envelope

REPLAY_LIMIT = 5000
SUBSCRIBER_QUEUE = 512

_SCHEMA = """
CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY,
    ts TEXT NOT NULL,
    type TEXT NOT NULL,
    session TEXT,
    agent TEXT,
    data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_type_idx ON events (type);
"""


class _Dropped:
    """Sentinel pushed to a subscriber that fell behind."""


DROPPED = _Dropped()


class Subscription:
    def __init__(self, queue: asyncio.Queue[Any]) -> None:
        self.queue = queue
        self.dropped = False

    def push(self, event: dict[str, Any]) -> None:
        try:
            self.queue.put_nowait(event)
        except asyncio.QueueFull:
            # Free one slot for the sentinel, then tell the consumer to hang up.
            self.dropped = True
            try:
                self.queue.get_nowait()
            except asyncio.QueueEmpty:  # pragma: no cover - race, harmless
                pass
            self.queue.put_nowait(DROPPED)

    async def get(self) -> dict[str, Any]:
        item = await self.queue.get()
        if item is DROPPED:
            raise SlowSubscriber
        return item


class SlowSubscriber(Exception):
    """Raised when a subscriber was dropped for falling behind."""


class EventBus:
    def __init__(self, db_path: str | Path, *, replay_limit: int = REPLAY_LIMIT) -> None:
        self.db_path = Path(db_path)
        self.replay_limit = replay_limit
        self._conn: aiosqlite.Connection | None = None
        self._seq = 0
        self._lock = asyncio.Lock()
        self._subs: set[Subscription] = set()

    async def start(self) -> None:
        self.db_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._conn = await aiosqlite.connect(self.db_path)
        await self._conn.executescript(_SCHEMA)
        # ADR-0006: a database written before the `agent` column existed gains it
        # in place (the event log is additive, so no row is rewritten).
        async with self._conn.execute("PRAGMA table_info(events)") as cur:
            columns = {str(row[1]) for row in await cur.fetchall()}
        if "agent" not in columns:
            await self._conn.execute("ALTER TABLE events ADD COLUMN agent TEXT")
        await self._conn.execute("PRAGMA journal_mode=WAL")
        await self._conn.commit()
        async with self._conn.execute("SELECT COALESCE(MAX(seq), 0) FROM events") as cur:
            row = await cur.fetchone()
        self._seq = int(row[0]) if row else 0

    async def stop(self) -> None:
        for sub in list(self._subs):
            self._subs.discard(sub)
        if self._conn is not None:
            await self._conn.close()
            self._conn = None

    @property
    def seq(self) -> int:
        return self._seq

    async def publish(
        self,
        type_: str,
        session: str | None = None,
        data: dict[str, Any] | None = None,
        *,
        persist: bool = True,
        agent: str | None = None,
    ) -> dict[str, Any]:
        if self._conn is None:
            raise RuntimeError("event bus is not started")
        async with self._lock:
            if persist:
                # T935: assign `seq` but only advance `_seq` after the durable
                # write succeeds — a failed INSERT must not leave a gap that a
                # `?since=` client would wait for forever (same order as
                # `nini_core.bus.EventBus.publish`).
                seq = self._seq + 1
                event = envelope(seq, type_, session=session, data=data, agent=agent)
                try:
                    await self._conn.execute(
                        "INSERT INTO events (seq, ts, type, session, agent, data)"
                        " VALUES (?, ?, ?, ?, ?, ?)",
                        (
                            event["seq"],
                            event["ts"],
                            event["type"],
                            event["session"],
                            event.get("agent"),
                            json.dumps(event["data"], separators=(",", ":")),
                        ),
                    )
                    await self._conn.commit()
                except BaseException:
                    with contextlib.suppress(Exception):
                        await self._conn.rollback()
                    raise
                self._seq = seq
            else:
                event = envelope(
                    self._seq, type_, session=session, data=data, ephemeral=True, agent=agent
                )
        for sub in list(self._subs):
            sub.push(event)
        return event

    async def latest(self) -> int:
        return self._seq

    async def replay(self, since: int, limit: int | None = None) -> list[dict[str, Any]]:
        return await self._replay(since, limit)

    async def open_stream(
        self, since: int, limit: int | None = None
    ) -> tuple[list[dict[str, Any]], Subscription]:
        """Replay + subscribe in one critical section.

        `publish()` assigns `_seq`, inserts and commits while holding `_lock`,
        so no write can land between the replay read and the registration:
        every event after `since` reaches this subscriber exactly once.
        """
        async with self._lock:
            events = await self._replay(since, limit)
            sub = Subscription(asyncio.Queue(maxsize=SUBSCRIBER_QUEUE))
            self._subs.add(sub)
            return events, sub

    async def _replay(self, since: int, limit: int | None) -> list[dict[str, Any]]:
        if self._conn is None:
            raise RuntimeError("event bus is not started")
        since = max(int(since or 0), 0)
        cap = self.replay_limit if limit is None else max(int(limit), 1)
        if self._seq - since > cap:
            return [
                envelope(
                    self._seq,
                    "resync.required",
                    data={"since": since, "latest": self._seq},
                    ephemeral=True,
                )
            ]
        query = (
            "SELECT seq, ts, type, session, agent, data FROM events WHERE seq > ?"
            " ORDER BY seq ASC LIMIT ?"
        )
        async with self._conn.execute(query, (since, cap)) as cur:
            rows = await cur.fetchall()
        events = []
        for row in rows:
            event = {
                "v": 1,
                "seq": row[0],
                "ts": row[1],
                "type": row[2],
                "session": row[3],
                "data": json.loads(row[5]),
            }
            if row[4]:
                event["agent"] = row[4]
            events.append(event)
        return events

    def subscribe(self) -> Subscription:
        sub = Subscription(asyncio.Queue(maxsize=SUBSCRIBER_QUEUE))
        self._subs.add(sub)
        return sub

    def unsubscribe(self, sub: Subscription) -> None:
        self._subs.discard(sub)

    async def stream(self) -> AsyncIterator[dict[str, Any]]:
        sub = self.subscribe()
        try:
            while True:
                yield await sub.get()
        finally:
            self.unsubscribe(sub)
