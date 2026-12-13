"""`console_calls` v10 telemetry columns — migration, guard, read-back (T691).

Schema v10 adds three nullable columns to the `/consolelog` history table:
``first_token_ms`` (first streaming delta, relative to `started`, monotonic
clock), ``duration_ms`` (the same monotonic total) and ``provider`` (provider
id). These tests pin the three properties the model-flow board depends on:

1. the upgrade is additive and idempotent — a v9 database keeps every row and
   a second open adds nothing;
2. the `ADD COLUMN` guard is keyed by ``(table, column)``, so a database that
   already carries the columns but is still stamped v9 opens instead of dying
   on ``duplicate column name`` (the bug the old sessions-only guard would have
   had);
3. the three values round-trip through the store and the memory double exposes
   the same field set.
"""

from __future__ import annotations

import sqlite3

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, MemoryRuntime, SqliteRuntime, text_turn
from nini_core.store import MIGRATIONS, SCHEMA_VERSION, SqliteStore, statements_for

pytestmark = pytest.mark.asyncio


def _v9_database(path, *, with_v10_columns: bool = False) -> None:
    """A hand-built v9 database: the v1 tables plus `console_calls`.

    `MIGRATIONS[1]` is replayed too because a *real* v9 file has always carried
    the v1 tables, and v13 (`sessions.owner_code_id`, T803) alters `sessions` —
    a synthetic file without it is not a database any daemon ever wrote.
    """
    conn = sqlite3.connect(path)
    try:
        for statement in MIGRATIONS[1]:
            conn.execute(statement)
        for statement in MIGRATIONS[9]:
            conn.execute(statement)
        if with_v10_columns:
            conn.execute("ALTER TABLE console_calls ADD COLUMN first_token_ms INTEGER")
            conn.execute("ALTER TABLE console_calls ADD COLUMN duration_ms INTEGER")
            conn.execute("ALTER TABLE console_calls ADD COLUMN provider TEXT")
        conn.execute(
            "INSERT INTO console_calls (call_id, session, turn, model, started_at, finished_at,"
            " request_json, prefix_json, usage_json, response_json, error)"
            " VALUES ('call_old','ses_old','turn_old','echo','2026-12-08T10:00:00+00:00',"
            " '2026-12-08T10:00:01+00:00','{}','{}','{\"input\": 10, \"output\": 5}','{}',NULL)"
        )
        conn.execute(f"PRAGMA user_version={9}")
        conn.commit()
    finally:
        conn.close()


async def _console_columns(path) -> dict[str, str]:
    with sqlite3.connect(path) as conn:
        rows = conn.execute("PRAGMA table_info(console_calls)").fetchall()
    return {row[1]: row[2] for row in rows}


async def test_v9_upgrades_to_v10_additively_and_a_second_open_adds_nothing(tmp_path):
    path = tmp_path / "nini.db"
    _v9_database(path)

    store = SqliteStore(path)
    await store.open()
    try:
        assert await store.schema_version() == SCHEMA_VERSION
        columns = await _console_columns(path)
        # Type names matter: the board reads integers/`NULL`, not text.
        assert columns["first_token_ms"] == "INTEGER"
        assert columns["duration_ms"] == "INTEGER"
        assert columns["provider"] == "TEXT"
        # The v9 row is untouched; the new columns read back as NULL.
        cursor = await store.db.execute("SELECT * FROM console_calls WHERE call_id='call_old'")
        row = await cursor.fetchone()
        assert row["model"] == "echo"
        assert row["first_token_ms"] is None
        assert row["duration_ms"] is None
        assert row["provider"] is None
        # And the public row keeps its pre-v10 shape (no fake 0 / empty label).
        page, _, _ = await store.list_console_calls("ses_old")
        assert "first_token_ms" not in page[0]
        assert "provider" not in page[0]
        assert page[0]["duration_ms"] == 1000  # wall-clock fallback
    finally:
        await store.close()

    again = SqliteStore(path)
    await again.open()
    try:
        assert await again.schema_version() == SCHEMA_VERSION
        # The guard, not a caught exception, is what makes this a no-op.
        assert statements_for(10, await again._migration_columns()) == []
    finally:
        await again.close()


async def test_columns_present_while_stamped_v9_still_open(tmp_path):
    """The exact duck-tape state: columns added by hand, user_version still 9.

    The sessions-only guard this replaces would replay all three `ALTER`s and
    abort on `duplicate column name`, leaving the database unopenable.
    """
    path = tmp_path / "nini.db"
    _v9_database(path, with_v10_columns=True)

    store = SqliteStore(path)
    await store.open()
    try:
        assert await store.schema_version() == SCHEMA_VERSION
        cursor = await store.db.execute(
            "SELECT first_token_ms, duration_ms, provider FROM console_calls"
            " WHERE call_id='call_old'"
        )
        assert tuple(await cursor.fetchone()) == (None, None, None)
        # The still-present v9 row survives the guard's skip path.
        assert (await store.list_console_calls("ses_old"))[0]
    finally:
        await store.close()


async def test_the_guard_is_keyed_by_table_and_column():
    """A `(table, column)` miss must keep the statement; a hit must drop it."""
    everything = {
        "sessions": {"pinned_at", "project_id", "path"},
        "console_calls": {"first_token_ms", "duration_ms", "provider"},
    }
    assert statements_for(10, everything) == []
    # Only `provider` missing → only that one `ALTER` is replayed.
    partial = {"sessions": set(), "console_calls": {"first_token_ms", "duration_ms"}}
    remaining = statements_for(10, partial)
    assert len(remaining) == 1
    assert remaining[0].endswith("ADD COLUMN provider TEXT")
    # An unknown table in the mapping simply matches nothing: the v4 statements
    # still lose their `ALTER` (the column exists) and keep only the index.
    remaining = statements_for(4, {"sessions": {"pinned_at"}, "console_calls": set()})
    assert remaining == [
        "CREATE INDEX IF NOT EXISTS idx_sessions_pinned"
        " ON sessions(pinned_at DESC) WHERE pinned_at IS NOT NULL"
    ]


async def test_the_three_columns_round_trip_through_both_stores(tmp_path):
    for kind in ("sqlite", "memory"):
        if kind == "sqlite":
            runtime = SqliteRuntime(
                db_path=tmp_path / f"{kind}.db",
                workspace=tmp_path / f"{kind}-ws",
                provider=EchoProvider(delay=0),
            )
        else:
            runtime = MemoryRuntime(
                workspace=tmp_path / f"{kind}-ws", provider=EchoProvider(delay=0)
            )
        await runtime.start()
        try:
            session = await runtime.create_session(f"round-trip-{kind}")
            call = {
                "id": f"call_{kind}",
                "session": session.id,
                "turn": "turn_1",
                "model": "echo",
                "started_at": "2026-12-11T10:00:00+00:00",
                "finished_at": "2026-12-11T10:00:02+00:00",
                "request": {},
                "prefix": {},
                "usage": {"input": 100, "output": 400},
                "response": {},
                "first_token_ms": 350,
                "duration_ms": 2000,
                "provider": "deepseek-mainland",
            }
            await runtime.store.save_console_call(call)
            page, _, _ = await runtime.store.list_console_calls(session.id)
            row = page[0]
            assert row["first_token_ms"] == 350
            assert row["duration_ms"] == 2000, "the column wins over the wall clock"
            assert row["provider"] == "deepseek-mainland"
            assert row["source"] == ("db" if kind == "sqlite" else "memory")
        finally:
            await runtime.stop()


async def test_a_call_without_telemetry_persists_null_not_zero(tmp_path):
    runtime = SqliteRuntime(
        db_path=tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider([text_turn("hi")]),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("nulls")
        await runtime.store.save_console_call(
            {
                "id": "call_null",
                "session": session.id,
                "started_at": "2026-12-11T10:00:00+00:00",
                "finished_at": "2026-12-11T10:00:01+00:00",
                "request": {},
                "prefix": {},
                "usage": {},
                "response": {},
            }
        )
        cursor = await runtime.store.db.execute(
            "SELECT first_token_ms, duration_ms, provider FROM console_calls"
            " WHERE call_id='call_null'"
        )
        assert tuple(await cursor.fetchone()) == (None, None, None)
    finally:
        await runtime.stop()


async def test_a_live_turn_writes_all_three_columns(tmp_path):
    """The end-to-end wiring: a real turn through `SqliteRuntime` fills them."""
    runtime = SqliteRuntime(
        db_path=tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider([text_turn("z" * 200)]),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("live")
        await runtime.prompt(session.id, "hello")
        await wait_until(lambda: not runtime.agent.is_running(session.id))
        cursor = await runtime.store.db.execute(
            "SELECT first_token_ms, duration_ms, provider FROM console_calls WHERE session=?",
            (session.id,),
        )
        first_token_ms, duration_ms, provider = await cursor.fetchone()
        assert first_token_ms is not None and first_token_ms >= 0
        assert duration_ms is not None and duration_ms >= first_token_ms
        assert provider == "echo"
    finally:
        await runtime.stop()
