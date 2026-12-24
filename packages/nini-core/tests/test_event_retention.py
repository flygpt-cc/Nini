"""T1392: archival + retention of the core `events` table.

Pinned here: old `part.delta` / `part.updated` rows are archived (with exact
content + checksum) and only then deleted; recent rows and the protected seq
window are never touched; non-`part.*` events stay; failures in archive or
verification delete nothing; multi-batch and idempotent rerun; `max_seq`
never moves; MemoryStore is skipped safely.
"""

from __future__ import annotations

import json
import os
import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio
from nini_core.event_retention import (
    ARCHIVE_DB_NAME,
    DEFAULT_EVENT_RETENTION_RULES,
    MIN_PROTECT_SEQ,
    RetentionRule,
    batch_checksum,
    run_event_retention,
    supports_event_retention,
)
from nini_core.store import MemoryStore, SqliteStore

pytestmark = pytest.mark.asyncio

NOW = datetime(2026, 12, 24, 12, 0, 0, tzinfo=UTC)
RECENT_TS = (NOW - timedelta(days=1)).isoformat()

#: Every store a test opened, so a failing assertion cannot leave an aiosqlite
#: thread behind (the interpreter then hangs in `wait_for_thread_shutdown`).
_OPEN: list[SqliteStore] = []


@pytest_asyncio.fixture(autouse=True)
async def _close_open_stores():
    yield
    while _OPEN:
        await _OPEN.pop().close()


async def _store(tmp_path: Path) -> SqliteStore:
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    _OPEN.append(store)
    return store


async def _seed(
    store: SqliteStore,
    rows: list[dict[str, Any]],
    *,
    max_seq: int,
    filler_ts: str = RECENT_TS,
    filler_type: str = "turn.finished",
) -> None:
    """Insert *rows* at their seqs and fill every gap up to *max_seq* with fresh
    non-part events (so `max_seq` and therefore the watermark are known)."""
    by_seq = {int(row["seq"]): row for row in rows}
    values: list[tuple[Any, ...]] = []
    for seq in range(1, max_seq + 1):
        row = by_seq.get(seq)
        if row is None:
            row = {
                "seq": seq,
                "v": 1,
                "type": filler_type,
                "session": "ses_fill",
                "data": {},
                "ts": filler_ts,
            }
        values.append(
            (
                int(row["seq"]),
                int(row.get("v", 1)),
                row["type"],
                row.get("session"),
                json.dumps(row.get("data") or {}, ensure_ascii=False),
                row["ts"],
            )
        )
    await store.db.execute("BEGIN IMMEDIATE")
    try:
        await store.db.executemany(
            "INSERT INTO events(seq, v, type, session, data, ts) VALUES(?,?,?,?,?,?)",
            values,
        )
        await store.db.execute("COMMIT")
    except BaseException:
        await store.db.execute("ROLLBACK")
        raise


def _event(seq: int, type_: str, *, days_old: float, session: str = "ses_1", **data: Any) -> dict:
    return {
        "seq": seq,
        "v": 1,
        "type": type_,
        "session": session,
        "data": data or {"n": seq},
        "ts": (NOW - timedelta(days=days_old)).isoformat(),
    }


async def _live_seqs(store: SqliteStore) -> list[int]:
    cursor = await store.db.execute("SELECT seq FROM events ORDER BY seq ASC")
    return [int(row[0]) for row in await cursor.fetchall()]


async def _live_rows(store: SqliteStore, seqs: list[int]) -> dict[int, tuple[Any, ...]]:
    placeholders = ",".join("?" for _ in seqs)
    cursor = await store.db.execute(
        f"SELECT seq, v, type, session, data, ts FROM events WHERE seq IN ({placeholders})"
        " ORDER BY seq ASC",
        seqs,
    )
    return {int(row[0]): tuple(row) for row in await cursor.fetchall()}


def _archive_rows(path: Path, seqs: list[int]) -> dict[int, tuple[Any, ...]]:
    placeholders = ",".join("?" for _ in seqs)
    conn = sqlite3.connect(path)
    try:
        rows = conn.execute(
            f"SELECT seq, v, type, session, data, ts FROM events WHERE seq IN ({placeholders})"
            " ORDER BY seq ASC",
            seqs,
        ).fetchall()
    finally:
        conn.close()
    return {int(row[0]): tuple(row) for row in rows}


# --------------------------------------------------------------- main pass
async def test_old_part_events_archived_then_deleted_and_everything_else_kept(tmp_path):
    store = await _store(tmp_path)
    await store.insert_session(
        {
            "id": "ses_1",
            "title": "keep me",
            "created_at": NOW.isoformat(),
            "updated_at": NOW.isoformat(),
        }
    )
    await store.insert_message(
        {
            "id": "msg_1",
            "session": "ses_1",
            "role": "assistant",
            "content": "hello",
            "data": {},
            "created_at": NOW.isoformat(),
        }
    )
    targets = [
        _event(1, "part.delta", days_old=30, text="old-delta-1"),
        _event(2, "part.delta", days_old=8, text="old-delta-2"),
        _event(4, "part.updated", days_old=40, text="old-updated"),
    ]
    rows = [
        *targets,
        _event(3, "part.delta", days_old=1, text="recent-delta"),
        _event(5, "part.updated", days_old=20, text="recent-updated"),
        _event(6, "turn.finished", days_old=200, reason="done"),
        _event(7, "loop.auto_approved", days_old=200, round=1),
        _event(8, "part.delta", days_old=3, text="recent-delta-2"),
    ]
    # max_seq = 5010, protect_seq = 5000 -> watermark = 10 (so seq 8 is eligible,
    # seq 3 is not old enough, seq 5 not old enough, seq 6/7 not part.*).
    await _seed(store, rows, max_seq=5010)
    max_before = await store.max_seq()
    assert max_before == 5010
    expected_archive = await _live_rows(store, [1, 2, 4])

    archive_dir = tmp_path / "home" / "archive"
    report = await run_event_retention(
        store,
        rules=DEFAULT_EVENT_RETENTION_RULES,
        protect_seq=5000,
        batch_size=100,
        archive_dir=archive_dir,
        now=NOW,
    )

    assert report.stop_reason == "done", report.error
    assert report.skipped is False
    assert report.scanned == 3
    assert report.archived == 3
    assert report.deleted == 3
    # One batch per rule: part.delta (seq 1,2) then part.updated (seq 4).
    assert report.batches == 2
    assert report.max_seq == 5010
    assert report.watermark == 10
    assert report.bytes == sum(
        len(str(row[4]).encode("utf-8")) for row in expected_archive.values()
    )
    assert report.archive_created is True
    assert Path(report.archive_path) == archive_dir / ARCHIVE_DB_NAME

    # Only the three targets are gone; recent, non-part and protected stay.
    live = set(await _live_seqs(store))
    assert not ({1, 2, 4} & live)
    assert {3, 5, 6, 7, 8, 5010} <= live
    assert await store.max_seq() == max_before == 5010
    # Non-events tables untouched.
    assert await store.get_session("ses_1") is not None
    cursor = await store.db.execute("SELECT COUNT(*) FROM messages")
    assert int((await cursor.fetchone())[0]) == 1

    # Archive holds exactly the archived rows, byte for byte.
    archive_path = archive_dir / ARCHIVE_DB_NAME
    assert archive_path.exists()
    assert _archive_rows(archive_path, [1, 2, 4]) == expected_archive
    conn = sqlite3.connect(archive_path)
    try:
        assert conn.execute("SELECT COUNT(*) FROM events").fetchone()[0] == 3
        manifest = conn.execute(
            "SELECT type, min_seq, max_seq, row_count, sha256 FROM archive_batches"
        ).fetchall()
    finally:
        conn.close()
    assert manifest == [
        (
            "part.delta",
            1,
            2,
            2,
            batch_checksum(
                [
                    {
                        "seq": row[0],
                        "type": row[2],
                        "session": row[3],
                        "data": row[4],
                        "ts": row[5],
                    }
                    for row in (expected_archive[1], expected_archive[2])
                ]
            ),
        ),
        (
            "part.updated",
            4,
            4,
            1,
            batch_checksum(
                [
                    {
                        "seq": expected_archive[4][0],
                        "type": expected_archive[4][2],
                        "session": expected_archive[4][3],
                        "data": expected_archive[4][4],
                        "ts": expected_archive[4][5],
                    }
                ]
            ),
        ),
    ]
    if os.name == "posix":
        assert oct(archive_path.stat().st_mode & 0o777) == "0o600"


async def test_rerun_is_idempotent(tmp_path):
    store = await _store(tmp_path)
    await _seed(store, [_event(1, "part.delta", days_old=30)], max_seq=5010)
    archive_dir = tmp_path / "archive"
    kwargs = {
        "rules": DEFAULT_EVENT_RETENTION_RULES,
        "protect_seq": 5000,
        "batch_size": 100,
        "archive_dir": archive_dir,
        "now": NOW,
    }
    first = await run_event_retention(store, **kwargs)
    assert (first.archived, first.deleted, first.batches) == (1, 1, 1)

    second = await run_event_retention(store, **kwargs)
    assert second.stop_reason == "done"
    assert (second.scanned, second.archived, second.deleted, second.batches) == (0, 0, 0, 0)
    assert second.archive_created is False
    assert await store.max_seq() == 5010

    conn = sqlite3.connect(archive_dir / ARCHIVE_DB_NAME)
    try:
        assert conn.execute("SELECT COUNT(*) FROM events").fetchone()[0] == 1
    finally:
        conn.close()


async def test_zero_candidates_creates_no_archive(tmp_path):
    store = await _store(tmp_path)
    # Only fresh rows: nothing is old enough.
    await _seed(store, [], max_seq=5010)
    archive_dir = tmp_path / "archive"
    report = await run_event_retention(
        store,
        rules=DEFAULT_EVENT_RETENTION_RULES,
        protect_seq=5000,
        batch_size=100,
        archive_dir=archive_dir,
        now=NOW,
    )
    assert report.stop_reason == "done"
    assert (report.scanned, report.archived, report.deleted, report.batches) == (0, 0, 0, 0)
    assert report.archive_created is False
    assert not (archive_dir / ARCHIVE_DB_NAME).exists()
    assert await store.max_seq() == 5010


async def test_protected_seq_window_is_never_deleted(tmp_path):
    store = await _store(tmp_path)
    rows = [
        _event(1, "part.delta", days_old=30),
        _event(2, "part.delta", days_old=30),
        _event(3, "part.delta", days_old=30),
        _event(5, "part.delta", days_old=30),
        _event(6, "part.delta", days_old=30),
        _event(7, "part.delta", days_old=30),
    ]
    # max_seq = 5006, protect_seq = 5000 -> watermark = 6: old rows at seq <= 6
    # are deleted, the old row at seq 7 (inside the protected window) stays.
    await _seed(store, rows, max_seq=5006)
    assert await store.max_seq() == 5006
    report = await run_event_retention(
        store,
        rules=DEFAULT_EVENT_RETENTION_RULES,
        protect_seq=5000,
        batch_size=100,
        archive_dir=tmp_path / "archive",
        now=NOW,
    )
    assert report.watermark == 6
    assert report.deleted == 5
    live = set(await _live_seqs(store))
    assert not ({1, 2, 3, 5, 6} & live)
    assert {7} <= live
    assert await store.max_seq() == 5006


async def test_protect_seq_is_clamped_to_replay_window_floor(tmp_path):
    store = await _store(tmp_path)
    store_rows = [_event(seq, "part.delta", days_old=30) for seq in range(1, 12)]
    await _seed(store, store_rows, max_seq=5011)
    report = await run_event_retention(
        store,
        rules=DEFAULT_EVENT_RETENTION_RULES,
        protect_seq=10,  # below MIN_PROTECT_SEQ -> clamped to 5000
        batch_size=1,  # below MIN_PRUNE_BATCH -> clamped to 100
        archive_dir=tmp_path / "archive",
        now=NOW,
    )
    assert report.watermark == 5011 - MIN_PROTECT_SEQ
    assert report.deleted == 11
    assert report.stop_reason == "done"
    # batch_size clamped to MIN_PRUNE_BATCH: 11 candidates fit in one batch.
    assert report.batches == 1


async def test_disabled_rule_deletes_nothing(tmp_path):
    store = await _store(tmp_path)
    await _seed(store, [_event(1, "part.delta", days_old=400)], max_seq=5010)
    report = await run_event_retention(
        store,
        rules=(
            RetentionRule(type="part.delta", retention_days=0),
            RetentionRule(type="part.updated", retention_days=0),
        ),
        protect_seq=5000,
        batch_size=100,
        archive_dir=tmp_path / "archive",
        now=NOW,
    )
    assert (report.scanned, report.archived, report.deleted) == (0, 0, 0)
    assert report.stop_reason == "done"
    assert 1 in set(await _live_seqs(store))


async def test_archive_verify_failure_deletes_nothing(tmp_path):
    store = await _store(tmp_path)
    await _seed(store, [_event(1, "part.delta", days_old=30, text="live")], max_seq=5010)
    archive_dir = tmp_path / "archive"
    archive_path = archive_dir / ARCHIVE_DB_NAME
    archive_dir.mkdir(parents=True)
    # Pre-seed the archive with a tampered row for seq 1: INSERT OR IGNORE
    # keeps the old content and verification must catch the mismatch.
    conn = sqlite3.connect(archive_path)
    try:
        conn.execute(
            "CREATE TABLE events (seq INTEGER PRIMARY KEY, v INTEGER NOT NULL DEFAULT 1,"
            " type TEXT NOT NULL, session TEXT, data TEXT NOT NULL DEFAULT '{}',"
            " ts TEXT NOT NULL)"
        )
        conn.execute(
            "INSERT INTO events(seq, v, type, session, data, ts) VALUES(1, 1, 'part.delta',"
            " 'ses_1', '{\"tampered\": true}', ?)",
            ("2020-01-01T00:00:00+00:00",),
        )
        conn.commit()
    finally:
        conn.close()

    report = await run_event_retention(
        store,
        rules=DEFAULT_EVENT_RETENTION_RULES,
        protect_seq=5000,
        batch_size=100,
        archive_dir=archive_dir,
        now=NOW,
    )
    assert report.stop_reason == "archive_verify_failed"
    assert report.error and "mismatch" in report.error
    assert (report.archived, report.deleted, report.batches) == (0, 0, 0)
    # Nothing deleted: the live row is still there.
    assert 1 in set(await _live_seqs(store))


async def test_archive_open_failure_deletes_nothing(tmp_path):
    store = await _store(tmp_path)
    await _seed(store, [_event(1, "part.delta", days_old=30)], max_seq=5010)
    # A regular file where the archive directory should be: mkdir fails.
    blocker = tmp_path / "blocker"
    blocker.write_text("not a directory", encoding="utf-8")
    report = await run_event_retention(
        store,
        rules=DEFAULT_EVENT_RETENTION_RULES,
        protect_seq=5000,
        batch_size=100,
        archive_dir=blocker / "archive",
        now=NOW,
    )
    assert report.stop_reason == "archive_failed"
    assert report.error
    assert report.deleted == 0
    assert report.archive_created is False
    assert 1 in set(await _live_seqs(store))


async def test_multi_batch_archives_and_deletes_every_candidate(tmp_path):
    store = await _store(tmp_path)
    count = 250
    rows = [_event(seq, "part.delta", days_old=30) for seq in range(1, count + 1)]
    await _seed(store, rows, max_seq=5000 + count)
    archive_dir = tmp_path / "archive"
    report = await run_event_retention(
        store,
        rules=DEFAULT_EVENT_RETENTION_RULES,
        protect_seq=5000,
        batch_size=100,
        archive_dir=archive_dir,
        now=NOW,
    )
    assert report.stop_reason == "done", report.error
    assert report.watermark == count
    assert (report.scanned, report.archived, report.deleted) == (count, count, count)
    assert report.batches == 3  # 100 + 100 + 50
    live = set(await _live_seqs(store))
    assert not (set(range(1, count + 1)) & live)
    conn = sqlite3.connect(archive_dir / ARCHIVE_DB_NAME)
    try:
        assert conn.execute("SELECT COUNT(*) FROM events").fetchone()[0] == count
        assert conn.execute("SELECT COUNT(*) FROM archive_batches").fetchone()[0] == 3
    finally:
        conn.close()
    assert await store.max_seq() == 5000 + count


async def test_memory_store_is_skipped_safely(tmp_path):
    store = MemoryStore()
    assert supports_event_retention(store) is False
    report = await run_event_retention(store, archive_dir=tmp_path / "archive", now=NOW)
    assert report.skipped is True
    assert report.stop_reason == "unsupported_store"
    assert report.error and "MemoryStore" in report.error
    assert (report.scanned, report.archived, report.deleted) == (0, 0, 0)
    assert not (tmp_path / "archive" / ARCHIVE_DB_NAME).exists()


# ------------------------------------------------- store delete_events guard
async def test_delete_events_guard_rejects_wrong_type_and_protected_seq(tmp_path):
    store = await _store(tmp_path)
    await _seed(
        store,
        [
            _event(1, "part.delta", days_old=30),
            _event(2, "turn.finished", days_old=30),
            _event(3, "part.delta", days_old=30),
        ],
        max_seq=5010,
    )
    # Right type but above the guard -> 0 rows.
    assert await store.delete_events([3], type="part.delta", max_seq_guard=2) == 0
    # Wrong type even below the guard -> 0 rows.
    assert await store.delete_events([2], type="part.delta", max_seq_guard=10) == 0
    assert 2 in set(await _live_seqs(store))
    assert 3 in set(await _live_seqs(store))
    # Correct type + guard deletes exactly the named row.
    assert await store.delete_events([1], type="part.delta", max_seq_guard=2) == 1
    assert 1 not in set(await _live_seqs(store))
    assert await store.delete_events([]) == 0


async def test_delete_events_chunks_in_bounded_statements(tmp_path):
    store = await _store(tmp_path)
    await _seed(
        store, [_event(seq, "part.delta", days_old=30) for seq in range(1, 8)], max_seq=5010
    )
    deleted = await store.delete_events(
        [1, 2, 3, 4, 5, 6, 7], type="part.delta", max_seq_guard=10, chunk=2
    )
    assert deleted == 7
    live = set(await _live_seqs(store))
    assert not ({1, 2, 3, 4, 5, 6, 7} & live)
    assert await store.max_seq() == 5010
