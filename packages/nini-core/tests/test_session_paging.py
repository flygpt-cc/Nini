"""Keyset paging of the session list at the store/runtime seam.

`GET /api/sessions` is only as correct as the SQL under it: the service encodes
a cursor, the store has to resume from it exactly, and `has_more` has to be
right on the last page. Both implementations (`SqliteStore`, `MemoryStore`) are
pinned here so the two cannot drift, and the runtime test proves the cursor it
hands the service is the *stored* timestamp (not the millisecond-truncated one).
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from nini_core.store import MemoryStore, SqliteStore

BASE = datetime(2026, 3, 1, 8, 0, 0, tzinfo=UTC)


def row(session_id: str, at: datetime) -> dict[str, Any]:
    stamp = at.isoformat()
    return {
        "id": session_id,
        "title": session_id,
        "cwd": "/tmp/ws",
        "model": "m",
        "status": "idle",
        "created_at": stamp,
        "updated_at": stamp,
    }


async def collect(store: Any, limit: int) -> list[str]:
    """Walk every page with `list_sessions_page`, resuming from the last row."""
    seen: list[str] = []
    before: tuple[str, str] | None = None
    for _ in range(200):
        rows, has_more = await store.list_sessions_page(limit, before)
        seen.extend(item["id"] for item in rows)
        if not has_more:
            return seen
        last = rows[-1]
        before = (last["updated_at"], last["id"])
    raise AssertionError("paging never terminated")


async def _sqlite_rows(store: SqliteStore, specs: list[tuple[str, datetime]]) -> None:
    for session_id, at in specs:
        await store.insert_session(row(session_id, at))


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_pages_cover_every_session_in_total_order(kind: str, tmp_path: Path) -> None:
    specs = [(f"ses_{index:02d}", BASE + timedelta(seconds=index)) for index in range(23)]
    expected = [session_id for session_id, _ in reversed(specs)]

    async def scenario() -> None:
        store: Any
        if kind == "sqlite":
            store = SqliteStore(tmp_path / "s.db")
            await store.open()
            await _sqlite_rows(store, specs)
        else:
            store = MemoryStore()
            await store.open()
            await _sqlite_rows(store, specs)  # type: ignore[arg-type]
        try:
            assert await collect(store, 5) == expected
            # A full read via the legacy method must agree with the paged walk.
            assert [r["id"] for r in await store.list_sessions(100)] == expected
        finally:
            await store.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_ties_on_updated_at_are_ordered_by_id_and_never_lost(kind: str, tmp_path: Path) -> None:
    specs: list[tuple[str, datetime]] = []
    for tier in range(4):
        for slot in range(5):
            specs.append((f"ses_{tier}_{slot}", BASE + timedelta(seconds=tier)))
    expected = [
        session_id
        for session_id, _ in sorted(specs, key=lambda item: (item[1], item[0]), reverse=True)
    ]

    async def scenario() -> None:
        store: Any = SqliteStore(tmp_path / "s.db") if kind == "sqlite" else MemoryStore()
        await store.open()
        try:
            await _sqlite_rows(store, specs)
            assert await collect(store, 3) == expected
        finally:
            await store.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_has_more_is_exact_on_the_boundary(kind: str, tmp_path: Path) -> None:
    """20 rows / limit 10: page 1 and 2 both say `has_more`... only page 1 does.

    A `LIMIT n` implementation that infers `has_more` from `len(rows) == n` gets
    the second page wrong (it reports more work that never arrives, so clients
    fire an extra request and then a third).
    """

    async def scenario() -> None:
        store: Any = SqliteStore(tmp_path / "s.db") if kind == "sqlite" else MemoryStore()
        await store.open()
        try:
            await _sqlite_rows(
                store,
                [(f"ses_{index:02d}", BASE + timedelta(seconds=index)) for index in range(20)],
            )
            first, more_one = await store.list_sessions_page(10)
            assert len(first) == 10 and more_one is True
            cursor_one = (first[-1]["updated_at"], first[-1]["id"])
            second, more_two = await store.list_sessions_page(10, cursor_one)
            assert len(second) == 10 and more_two is False
            cursor_two = (second[-1]["updated_at"], second[-1]["id"])
            third, more_three = await store.list_sessions_page(10, cursor_two)
            assert third == [] and more_three is False
        finally:
            await store.close()

    asyncio.run(scenario())


def test_runtime_cursor_is_the_stored_timestamp(tmp_path: Path) -> None:
    """The cursor must resume against the column, not the wire (ms) timestamp.

    The wire payload truncates `updated_at` to milliseconds; reusing it as a
    cursor would compare `...14.732Z` against stored `...14.732233+00:00` and
    skip/repeat rows. So the runtime hands back the raw row values.
    """
    core_api = pytest.importorskip("nini_core.api")

    async def scenario() -> None:
        runtime = core_api.SqliteRuntime(db_path=tmp_path / "core.db", workspace=tmp_path)
        await runtime.start()
        try:
            for index in range(4):
                await runtime.store.insert_session(
                    row(f"ses_{index}", BASE + timedelta(microseconds=index))
                )
            sessions, has_more, cursor = await runtime.page_sessions(2)
            assert [s.id for s in sessions] == ["ses_3", "ses_2"]
            assert has_more is True
            # The cursor is the *stored* string of the last returned row, with
            # microsecond precision — not the millisecond-truncated wire value.
            assert cursor == ("2026-03-01T08:00:00.000002+00:00", "ses_2")
            # The wire model truncates to milliseconds, so its timestamp is NOT a
            # usable resume key — rebuilding a cursor from it must stay lossy/broken
            # (the reason `next_before` is opaque rather than `item.updated_at`).
            wire = sessions[-1].updated_at.isoformat()
            assert wire == "2026-03-01T08:00:00+00:00"
            assert wire != cursor[0]
            rest, has_more_second, _ = await runtime.page_sessions(2, cursor)
            assert [s.id for s in rest] == ["ses_1", "ses_0"]
            assert has_more_second is False
        finally:
            await runtime.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_legacy_instant_boundary_is_strictly_older(kind: str, tmp_path: Path) -> None:
    """`before=<updated_at>` (pre-cursor clients) resumes after that instant.

    The boundary has no id, so every row at or after the instant is excluded —
    including the row the client used as its cursor.
    """

    async def scenario() -> None:
        store: Any = SqliteStore(tmp_path / "s.db") if kind == "sqlite" else MemoryStore()
        await store.open()
        try:
            await _sqlite_rows(
                store,
                [(f"ses_{index:02d}", BASE + timedelta(seconds=index)) for index in range(12)],
            )
            # Rows older than 12:00:08 → 07..00, newest first, has_more precise.
            rows, has_more = await store.list_sessions_page(5, BASE + timedelta(seconds=8))
            assert [r["id"] for r in rows] == [f"ses_{n:02d}" for n in range(7, 2, -1)]
            assert has_more is True
            rest, more = await store.list_sessions_page(10, BASE + timedelta(seconds=3))
            assert [r["id"] for r in rest] == [f"ses_{n:02d}" for n in range(2, -1, -1)]
            assert more is False
        finally:
            await store.close()

    asyncio.run(scenario())


def test_memory_store_legacy_boundary_parses_z_timestamps(tmp_path: Path) -> None:
    """A row stored as `...Z` compares correctly against a legacy instant.

    `MemoryStore` may hold rows written by different layers (the core writes
    `+00:00`, other writers used `Z`); the legacy path parses instead of
    comparing strings, so both dialects land in the right order.
    """

    async def scenario() -> None:
        store = MemoryStore()
        await store.open()
        try:
            for index in range(3):
                at = BASE + timedelta(seconds=index)
                row_doc = row(f"ses_{index}", at)
                row_doc["updated_at"] = at.isoformat().replace("+00:00", "Z")
                await store.insert_session(row_doc)
            rows, has_more = await store.list_sessions_page(10, BASE + timedelta(seconds=2))
            assert [r["id"] for r in rows] == ["ses_1", "ses_0"]
            assert has_more is False
        finally:
            await store.close()

    asyncio.run(scenario())
