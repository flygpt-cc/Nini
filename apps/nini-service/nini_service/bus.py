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
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import aiosqlite

from nini_service.models import envelope, iso

REPLAY_LIMIT = 5000
SUBSCRIBER_QUEUE = 512

#: Bounded retention defaults (workstation design §5.7): keep at most 100,000
#: rows / 7 days of the high-volume UI + streaming events, whichever comes first.
RETENTION_MAX_ROWS = 100_000
RETENTION_MAX_AGE_DAYS = 7
#: Opportunistic prune cadence: one prune every N persisted publishes, so the
#: write path never pays a table scan per event.
RETENTION_PRUNE_EVERY = 1000

#: Audit / task-class events are never pruned, whatever their age or count.
PROTECTED_TYPE_PREFIXES = (
    "task.",
    "verification.",
    "worktree.",
    "role.",
    "permission.",
    "artifact.",
)

_PROTECTED_SQL = "(" + " OR ".join(f"type LIKE '{p}%'" for p in PROTECTED_TYPE_PREFIXES) + ")"

_DELETE_BY_AGE_SQL = f"DELETE FROM events WHERE ts < ? AND NOT {_PROTECTED_SQL}"
_DELETE_BY_ROWS_SQL = (
    f"DELETE FROM events WHERE NOT {_PROTECTED_SQL} AND seq NOT IN ("
    f"SELECT seq FROM events WHERE NOT {_PROTECTED_SQL} ORDER BY seq DESC LIMIT ?)"
)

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
CREATE INDEX IF NOT EXISTS events_ts_idx ON events (ts);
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
    """The daemon's event log with bounded retention (design §5.7).

    Retention is bounded in two dimensions, whichever is hit first:

    - ``retention_max_rows`` (default 100,000): cap on the number of *prunable*
      (non-audit) rows kept; the newest N stay, older ones are deleted. Audit /
      task-class rows are not counted against, and are never removed by, this
      cap.
    - ``retention_max_age_days`` (default 7): rows older than this many days
      (by the envelope ``ts``) are deleted.

    A value ``<= 0`` disables that dimension. Regardless of the two settings,
    events whose type starts with one of ``PROTECTED_TYPE_PREFIXES``
    (``task.``, ``verification.``, ``worktree.``, ``role.``, ``permission.``,
    ``artifact.``) are never pruned state. Pruning only drops old rows from the
    sqlite table: `seq` stays monotonic (never reset or reused), live
    subscribers are untouched, and `replay()` simply returns what is still
    stored.

    Pruning runs once on `start()` (so a restart converges an oversized log)
    and opportunistically every ``retention_prune_every`` persisted publishes
    (default 1000; ``<= 0`` disables the automatic trigger). `prune()` can
    always be awaited explicitly.
    """

    def __init__(
        self,
        db_path: str | Path,
        *,
        replay_limit: int = REPLAY_LIMIT,
        retention_max_rows: int = RETENTION_MAX_ROWS,
        retention_max_age_days: int = RETENTION_MAX_AGE_DAYS,
        retention_prune_every: int = RETENTION_PRUNE_EVERY,
    ) -> None:
        self.db_path = Path(db_path)
        self.replay_limit = replay_limit
        self.retention_max_rows = int(retention_max_rows)
        self.retention_max_age_days = int(retention_max_age_days)
        self.retention_prune_every = int(retention_prune_every)
        self._conn: aiosqlite.Connection | None = None
        self._seq = 0
        self._lock = asyncio.Lock()
        self._subs: set[Subscription] = set()
        # O(1) counter: how many persisted publishes since the last prune.
        self._publishes_since_prune = 0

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
        # Converge an oversized log left behind by a previous run. Explicit
        # settings still win: `prune()` is a no-op when both dimensions are off.
        await self.prune()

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
                self._publishes_since_prune += 1
            else:
                event = envelope(
                    self._seq, type_, session=session, data=data, ephemeral=True, agent=agent
                )
        for sub in list(self._subs):
            sub.push(event)
        if persist:
            await self.maybe_prune()
        return event

    async def maybe_prune(self, *, now: datetime | None = None) -> dict[str, int] | None:
        """Run `prune()` only when the publish counter reached its threshold.

        Returns the prune report, or ``None`` when the call was throttled. A
        housekeeping failure never breaks a publish: the counter stays above the
        threshold, so the next publish retries.
        """
        if self.retention_prune_every <= 0:
            return None
        if self._publishes_since_prune < self.retention_prune_every:
            return None
        try:
            return await self.prune(now=now)
        except Exception:
            return None

    async def prune(self, *, now: datetime | None = None) -> dict[str, int]:
        """Drop prunable rows to fit the retention bounds (design §5.7).

        Order: first by age (``ts`` older than ``retention_max_age_days``),
        then by row count (keep the newest ``retention_max_rows`` prunable
        rows). Protected audit/task rows are excluded from both rules. Each
        dimension is one DELETE statement in a single transaction under the bus
        lock; `_seq`, subscribers and replay ordering are unaffected.

        Returns ``{"deleted": total, "deleted_by_age": n, "deleted_by_rows": m}``.
        """
        if self._conn is None:
            raise RuntimeError("event bus is not started")
        reference = now if now is not None else datetime.now(UTC)
        if reference.tzinfo is None:
            reference = reference.replace(tzinfo=UTC)
        age_on = self.retention_max_age_days > 0
        rows_on = self.retention_max_rows > 0
        if not age_on and not rows_on:
            self._publishes_since_prune = 0
            return {"deleted": 0, "deleted_by_age": 0, "deleted_by_rows": 0}
        cutoff = iso(reference - timedelta(days=max(self.retention_max_age_days, 0)))
        deleted_by_age = 0
        deleted_by_rows = 0
        async with self._lock:
            conn = self._conn
            if conn is None:  # pragma: no cover - stop() raced us
                raise RuntimeError("event bus is not started")
            try:
                if age_on:
                    cur = await conn.execute(_DELETE_BY_AGE_SQL, (cutoff,))
                    deleted_by_age = max(cur.rowcount, 0)
                if rows_on:
                    # Keep the newest N prunable rows by `seq`; delete the rest.
                    cur = await conn.execute(_DELETE_BY_ROWS_SQL, (self.retention_max_rows,))
                    deleted_by_rows = max(cur.rowcount, 0)
                await conn.commit()
            except BaseException:
                with contextlib.suppress(Exception):
                    await conn.rollback()
                raise
            self._publishes_since_prune = 0
        return {
            "deleted": deleted_by_age + deleted_by_rows,
            "deleted_by_age": deleted_by_age,
            "deleted_by_rows": deleted_by_rows,
        }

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
