"""Retention and archival for the core ``events`` table (T1392).

``events`` is the biggest table in ``nini.db``: on the 2026-12-24 snapshot it
was ~49% of the 3.5 GB file, 6.17M rows, and 95% of those rows were
``part.delta`` (one per streamed token). Nothing trimmed it, so it grew with
every turn. This module is the bounded, auditable trimmer:

* **Scoped by type.** Only the event types a caller names are candidates
  (defaults: ``part.delta`` after 7 days, ``part.updated`` after 30 days).
  Every other type — ``turn.finished``, ``loop.auto_approved``, ``tool.*``,
  ``permission.*``, ``message.*``, ``session.*`` — is never selected, so the
  audit reads in ``runtime._last_turn_reason`` and ``loop.audit`` keep working.
* **Protected replay window.** The newest ``protect_seq`` sequence numbers
  (default 100 000, never below :data:`MIN_PROTECT_SEQ` = 5 000, the size of
  ``EventBus``'s replay window) are never touched, and the watermark is
  computed once from the initial ``max_seq``: only ``seq <= watermark`` can
  ever be deleted. ``max_seq`` can therefore never move backwards and a
  reconnect replay inside the window never sees a hole.
* **Archive before delete, verify before delete.** Each candidate batch is
  written to ``<archive_dir>/events-archive.db`` (same ``events`` table
  schema, ``INSERT OR IGNORE``, WAL, busy timeout, 0600 file mode) in one
  transaction, then read back and compared row-by-row (count, every column,
  and a sha256 over the ordered canonical ``seq|type|session|data|ts`` lines).
  Any archive or verification failure stops the run and deletes nothing from
  that batch.
* **Bounded deletes.** Verified seqs are deleted through
  :meth:`SqliteStore.delete_events`, which runs small single-statement chunks
  through the store's busy-retried write path with the rule type and
  watermark re-applied in SQL as a second guard.
* **No full VACUUM.** Deleted pages are freed for reuse inside SQLite; file
  shrinkage stays an explicit offline maintenance step (see the ops doc).
* **Idempotent.** A second run finds no candidates, deletes 0 and creates no
  archive file (and no archive rows). Re-running after a crash between
  archive and delete re-verifies the already archived rows and deletes them.

``MemoryStore`` (and any non-sqlite fake) is skipped with a report whose
``stop_reason`` is ``unsupported_store``. ``service-events.db`` (the service
stub's own log) has a different schema and is out of scope.
"""

from __future__ import annotations

import contextlib
import hashlib
import logging
import os
import time
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import aiosqlite

from .store import BUSY_TIMEOUT_MS, SqliteStore

log = logging.getLogger("nini_core.event_retention")

#: Default number of newest sequence numbers that are never deleted (mirrored
#: in ``nini_service.config``; the daemon must read its config without
#: importing nini-core). Comfortably above ``EventBus.REPLAY_LIMIT`` (5 000).
DEFAULT_PROTECT_SEQ = 100_000
#: Floor for ``protect_seq``: the replay window must stay contiguous.
MIN_PROTECT_SEQ = 5_000
#: Default candidate rows per archive/verify/delete batch.
DEFAULT_PRUNE_BATCH = 50_000
MIN_PRUNE_BATCH = 100
MAX_PRUNE_BATCH = 200_000
#: File name of the cold archive inside the archive directory.
ARCHIVE_DB_NAME = "events-archive.db"
#: Placeholders per verification ``IN (...)`` query (portable under the
#: 999-variable limit of older SQLite builds).
VERIFY_CHUNK = 500

#: Archive DDL — the same ``events`` shape as ``store.MIGRATIONS[1]`` plus both
#: indexes, and an append-only manifest of archived batches.
_ARCHIVE_DDL: tuple[str, ...] = (
    """
    CREATE TABLE IF NOT EXISTS events (
        seq     INTEGER PRIMARY KEY,
        v       INTEGER NOT NULL DEFAULT 1,
        type    TEXT NOT NULL,
        session TEXT,
        data    TEXT NOT NULL DEFAULT '{}',
        ts      TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_events_session ON events(session, seq)",
    "CREATE INDEX IF NOT EXISTS idx_events_type ON events(type)",
    """
    CREATE TABLE IF NOT EXISTS archive_batches (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        archived_at TEXT NOT NULL,
        type        TEXT NOT NULL,
        min_seq     INTEGER NOT NULL,
        max_seq     INTEGER NOT NULL,
        row_count   INTEGER NOT NULL,
        sha256      TEXT NOT NULL
    )
    """,
)


@dataclass(frozen=True, slots=True)
class RetentionRule:
    """One event type and how many days of it to keep (``<= 0`` disables)."""

    type: str
    retention_days: float


#: The default rules: streaming deltas are small, numerous and cheap to lose
#: (the final text lives in ``parts``); ``part.updated`` is kept longer.
DEFAULT_EVENT_RETENTION_RULES: tuple[RetentionRule, ...] = (
    RetentionRule(type="part.delta", retention_days=7),
    RetentionRule(type="part.updated", retention_days=30),
)


@dataclass(slots=True)
class RetentionReport:
    """The structured outcome of one retention pass (also the CLI JSON)."""

    #: Candidate rows matched by the active rules (selected for archive).
    scanned: int = 0
    #: Rows confirmed present (and checksum-verified) in the archive.
    archived: int = 0
    #: Rows actually deleted from the live ``events`` table.
    deleted: int = 0
    #: Batches that completed archive + verify (+ delete when reached).
    batches: int = 0
    #: UTF-8 bytes of the archived ``data`` payloads.
    bytes: int = 0
    #: ``MAX(seq)`` at the start of the pass (never moved by it).
    max_seq: int = 0
    #: Highest ``seq`` eligible for deletion (``max(0, max_seq - protect_seq)``).
    watermark: int = 0
    #: Target archive database path (whether or not it was created this pass).
    archive_path: str = ""
    #: True when this pass opened/created the archive database.
    archive_created: bool = False
    #: ``done`` / ``unsupported_store`` / ``archive_failed`` /
    #: ``archive_verify_failed`` / ``delete_failed``.
    stop_reason: str = "done"
    #: Human-readable detail when ``stop_reason`` is not ``done``.
    error: str | None = None
    #: Wall time of the pass.
    duration_ms: int = 0
    #: True when the store had no sqlite events capability and was skipped.
    skipped: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def supports_event_retention(store: object) -> bool:
    """Does *store* expose the sqlite `events` archival/delete capability?"""
    return isinstance(store, SqliteStore)


def _clamp_protect_seq(value: int) -> int:
    return max(MIN_PROTECT_SEQ, int(value))


def _clamp_batch_size(value: int) -> int:
    return min(MAX_PRUNE_BATCH, max(MIN_PRUNE_BATCH, int(value)))


def batch_checksum(rows: Sequence[Mapping[str, Any]]) -> str:
    """Sha256 over the ordered canonical ``seq|type|session|data|ts`` lines."""
    digest = hashlib.sha256()
    for row in rows:
        line = "|".join(
            (
                str(int(row["seq"])),
                str(row["type"] or ""),
                str(row["session"] or ""),
                str(row["data"] or ""),
                str(row["ts"] or ""),
            )
        )
        digest.update(line.encode("utf-8"))
        digest.update(b"\n")
    return digest.hexdigest()


class _Archive:
    """The cold archive database: opened lazily, closed once per pass."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._conn: aiosqlite.Connection | None = None

    @property
    def conn(self) -> aiosqlite.Connection:
        if self._conn is None:
            raise RuntimeError("archive is not open")
        return self._conn

    async def open(self) -> None:
        if self._conn is not None:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        conn = await aiosqlite.connect(str(self.path), isolation_level=None)
        conn.row_factory = aiosqlite.Row
        try:
            await conn.execute("PRAGMA journal_mode=WAL")
            await conn.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
            for statement in _ARCHIVE_DDL:
                await conn.execute(statement)
        except BaseException:
            await conn.close()
            raise
        self._conn = conn
        self._restrict_mode()

    def _restrict_mode(self) -> None:
        for suffix in ("", "-wal", "-shm"):
            target = Path(f"{self.path}{suffix}")
            with contextlib.suppress(OSError):
                if target.exists():
                    os.chmod(target, 0o600)

    async def close(self) -> None:
        conn, self._conn = self._conn, None
        if conn is None:
            return
        with contextlib.suppress(Exception):
            await conn.close()
        self._restrict_mode()

    async def append_batch(
        self,
        rows: Sequence[Mapping[str, Any]],
        *,
        checksum: str,
        archived_at: str,
    ) -> int:
        """Insert one batch + manifest row atomically; returns rows inserted."""
        conn = self.conn
        values = [
            (
                int(row["seq"]),
                int(row["v"]),
                str(row["type"]),
                row["session"],
                row["data"],
                row["ts"],
            )
            for row in rows
        ]
        await conn.execute("BEGIN IMMEDIATE")
        try:
            cursor = await conn.executemany(
                "INSERT OR IGNORE INTO events(seq, v, type, session, data, ts) VALUES(?,?,?,?,?,?)",
                values,
            )
            inserted = max(cursor.rowcount, 0)
            await conn.execute(
                "INSERT INTO archive_batches(archived_at, type, min_seq, max_seq,"
                " row_count, sha256) VALUES(?,?,?,?,?,?)",
                (
                    archived_at,
                    str(rows[0]["type"]),
                    int(rows[0]["seq"]),
                    int(rows[-1]["seq"]),
                    len(values),
                    checksum,
                ),
            )
            await conn.execute("COMMIT")
        except BaseException:
            with contextlib.suppress(Exception):
                await conn.execute("ROLLBACK")
            raise
        return inserted

    async def verify_batch(
        self,
        rows: Sequence[Mapping[str, Any]],
        *,
        checksum: str,
    ) -> tuple[bool, str]:
        """Read the batch back and compare it to *rows* exactly."""
        seqs = [int(row["seq"]) for row in rows]
        found: list[tuple[Any, ...]] = []
        for start in range(0, len(seqs), VERIFY_CHUNK):
            chunk = seqs[start : start + VERIFY_CHUNK]
            placeholders = ",".join("?" for _ in chunk)
            cursor = await self.conn.execute(
                "SELECT seq, v, type, session, data, ts FROM events"
                f" WHERE seq IN ({placeholders}) ORDER BY seq ASC",
                chunk,
            )
            found.extend(tuple(row) for row in await cursor.fetchall())
            await cursor.close()
        found.sort(key=lambda row: int(row[0]))
        if len(found) != len(rows):
            return (
                False,
                f"archive row count {len(found)} != expected {len(rows)}",
            )
        archived_rows: list[dict[str, Any]] = []
        for expected, got in zip(rows, found, strict=True):
            expected_tuple = (
                int(expected["seq"]),
                int(expected["v"]),
                str(expected["type"]),
                expected["session"],
                str(expected["data"]),
                str(expected["ts"]),
            )
            got_tuple = (
                int(got[0]),
                int(got[1]),
                str(got[2]),
                got[3],
                str(got[4]),
                str(got[5]),
            )
            if expected_tuple != got_tuple:
                return (
                    False,
                    f"archive content mismatch at seq {expected_tuple[0]}",
                )
            archived_rows.append(
                {
                    "seq": got[0],
                    "type": got[2],
                    "session": got[3],
                    "data": got[4],
                    "ts": got[5],
                }
            )
        actual = batch_checksum(archived_rows)
        if actual != checksum:
            return (
                False,
                f"archive checksum mismatch: {actual} != {checksum}",
            )
        return True, ""


async def run_event_retention(
    store: object,
    *,
    rules: Sequence[RetentionRule] = DEFAULT_EVENT_RETENTION_RULES,
    protect_seq: int = DEFAULT_PROTECT_SEQ,
    batch_size: int = DEFAULT_PRUNE_BATCH,
    archive_dir: str | Path | None = None,
    archive_name: str = ARCHIVE_DB_NAME,
    now: datetime | None = None,
) -> RetentionReport:
    """Archive and trim old events from *store* according to *rules*.

    Safe to call while the service runs: candidate selection reads on the
    store's shared connection, the archive is its own file/connection, and
    deletes are small busy-retried statements. Never raises for archive /
    verify / delete failures — they come back as ``stop_reason`` + ``error``
    in the report, after deleting nothing from the failing batch.
    """
    started = time.monotonic()
    report = RetentionReport()
    if not supports_event_retention(store):
        report.skipped = True
        report.stop_reason = "unsupported_store"
        report.error = f"{type(store).__name__} has no sqlite events support"
        report.duration_ms = int((time.monotonic() - started) * 1000)
        return report
    assert isinstance(store, SqliteStore)  # narrowed by supports_event_retention

    sqlite_store = store
    protect = _clamp_protect_seq(protect_seq)
    batch = _clamp_batch_size(batch_size)
    base_dir = (
        Path(archive_dir).expanduser()
        if archive_dir is not None
        else Path(sqlite_store.path).expanduser().parent / "archive"
    )
    archive_path = base_dir / archive_name
    report.archive_path = str(archive_path)

    active_rules = [rule for rule in rules if rule.type and rule.retention_days > 0]
    max_seq = await sqlite_store.max_seq()
    watermark = max(0, max_seq - protect)
    report.max_seq = max_seq
    report.watermark = watermark
    if not active_rules or watermark <= 0:
        report.duration_ms = int((time.monotonic() - started) * 1000)
        return report

    reference = now if now is not None else datetime.now(UTC)
    if reference.tzinfo is None:
        reference = reference.replace(tzinfo=UTC)
    reference = reference.astimezone(UTC)

    archive = _Archive(archive_path)
    stopped = False
    try:
        for rule in active_rules:
            if stopped:
                break
            cutoff = (reference - timedelta(days=rule.retention_days)).isoformat()
            cursor_seq = 0
            while True:
                cursor = await sqlite_store.db.execute(
                    "SELECT seq, v, type, session, data, ts FROM events"
                    " WHERE type = ? AND seq > ? AND seq <= ? AND ts < ?"
                    " ORDER BY seq ASC LIMIT ?",
                    (rule.type, cursor_seq, watermark, cutoff, batch),
                )
                rows = [dict(row) for row in await cursor.fetchall()]
                await cursor.close()
                if not rows:
                    break
                report.scanned += len(rows)
                checksum = batch_checksum(rows)
                archived_at = datetime.now(UTC).isoformat()
                try:
                    if not report.archive_created:
                        await archive.open()
                        report.archive_created = True
                    await archive.append_batch(
                        rows,
                        checksum=checksum,
                        archived_at=archived_at,
                    )
                except Exception as exc:  # noqa: BLE001 - reported, never raised
                    report.stop_reason = "archive_failed"
                    report.error = f"{type(exc).__name__}: {exc}"
                    log.warning(
                        "events retention archive failed on %s acc.%s: %s",
                        rule.type,
                        rows[-1]["seq"],
                        exc,
                    )
                    stopped = True
                    break
                try:
                    ok, detail = await archive.verify_batch(rows, checksum=checksum)
                except Exception as exc:  # noqa: BLE001
                    ok, detail = False, f"{type(exc).__name__}: {exc}"
                if not ok:
                    report.stop_reason = "archive_verify_failed"
                    report.error = detail
                    log.warning(
                        "events retention archive verification failed on %s (%s);"
                        " nothing deleted from this batch",
                        rule.type,
                        detail,
                    )
                    stopped = True
                    break
                report.archived += len(rows)
                report.bytes += sum(len(str(row["data"] or "").encode("utf-8")) for row in rows)
                seqs = [int(row["seq"]) for row in rows]
                try:
                    deleted = await sqlite_store.delete_events(
                        seqs,
                        type=rule.type,
                        max_seq_guard=watermark,
                    )
                except Exception as exc:  # noqa: BLE001
                    report.stop_reason = "delete_failed"
                    report.error = f"{type(exc).__name__}: {exc}"
                    log.warning(
                        "events retention delete failed on %s after archive: %s",
                        rule.type,
                        exc,
                    )
                    stopped = True
                    break
                report.deleted += deleted
                report.batches += 1
                cursor_seq = int(rows[-1]["seq"])
                if len(rows) < batch:
                    break
    finally:
        await archive.close()
    report.duration_ms = int((time.monotonic() - started) * 1000)
    return report
