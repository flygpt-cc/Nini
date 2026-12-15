"""sqlite schema/migrations + parity with the in-memory store."""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest
from nini_core.store import MIGRATIONS, SCHEMA_VERSION, MemoryStore, SqliteStore

pytestmark = pytest.mark.asyncio


def _shape(conn: sqlite3.Connection) -> tuple[dict[str, list[tuple]], set[tuple[str, str]]]:
    """Every table's columns and every index a database actually carries."""
    tables: dict[str, list[tuple]] = {}
    for (name,) in conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
    ):
        tables[name] = [
            (column[1], column[2], column[3], column[4], column[5])
            for column in conn.execute(f"PRAGMA table_info({name})")
        ]
    indexes = {
        (name, sql)
        for name, sql in conn.execute(
            "SELECT name, sql FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'"
        )
    }
    return tables, indexes


def _build_real_v7(path) -> None:
    """Create a v7 store from the shipped migrations — never a hand-written DDL."""
    conn = sqlite3.connect(path)
    try:
        for version in range(1, 8):
            for statement in MIGRATIONS[version]:
                conn.execute(statement)
        conn.execute("PRAGMA user_version=7")
        conn.commit()
    finally:
        conn.close()


def _real_v7_shape() -> tuple[dict[str, list[tuple]], set[tuple[str, str]]]:
    """The shape a real v7 file has, built in memory from the same migrations."""
    conn = sqlite3.connect(":memory:")
    try:
        for version in range(1, 8):
            for statement in MIGRATIONS[version]:
                conn.execute(statement)
        return _shape(conn)
    finally:
        conn.close()


SESSION = {
    "id": "ses_1",
    "title": "demo",
    "cwd": "/tmp/ws",
    "model": "echo",
    "status": "idle",
    "created_at": "2026-12-02T00:00:00+00:00",
    "updated_at": "2026-12-02T00:00:00+00:00",
}


async def make_store(cls, tmp_path):
    store = cls(tmp_path / "store.db") if cls is SqliteStore else cls()
    await store.open()
    return store


async def test_schema_version_matches_the_migration_chain():
    """T1112: the version stamp and `MIGRATIONS` cannot drift apart.

    Every `== SCHEMA_VERSION` assertion below stays green if the constant grows
    without a matching migration (or the chain has a gap): `open()` just stops
    one step short. Pin the constant to the chain itself — keys are exactly
    ``1..SCHEMA_VERSION``, each version has at least one statement, and the
    whole chain runs on a fresh database without raising.
    """
    assert sorted(MIGRATIONS) == list(range(1, SCHEMA_VERSION + 1))
    assert all(MIGRATIONS[version] for version in range(1, SCHEMA_VERSION + 1))
    conn = sqlite3.connect(":memory:")
    try:
        for version in range(1, SCHEMA_VERSION + 1):
            for statement in MIGRATIONS[version]:
                conn.execute(statement)
    finally:
        conn.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_schema_version_tables_and_indexes(cls, tmp_path):
    store = await make_store(cls, tmp_path)
    if cls is SqliteStore:
        assert await store.schema_version() == SCHEMA_VERSION
        cursor = await store.db.execute("SELECT name, type FROM sqlite_master")
        objects = {(row["name"], row["type"]) for row in await cursor.fetchall()}
        tables = {name for name, kind in objects if kind == "table"}
        # `prompt_keys` arrived in schema v2 (prompt idempotency); v3 adds the
        # import cursor table.
        assert {
            "sessions",
            "messages",
            "parts",
            "events",
            "permissions",
            "prompt_keys",
            "import_state",
            "projects",
            "questions",
        } <= tables
        indexes = {name for name, kind in objects if kind == "index"}
        assert {
            "idx_sessions_updated",
            "idx_messages_session",
            "idx_parts_message",
            "idx_parts_session_type",
            "idx_events_session",
            "idx_permissions_pending",
            "idx_prompt_keys_expires",
            "ux_sessions_source",
            "ux_messages_source",
            "ux_parts_source",
            "idx_sessions_pinned",
            "idx_sessions_project_updated",
            "idx_projects_path",
        } <= indexes
    await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_session_message_part_roundtrip_and_cascade(cls, tmp_path):
    store = await make_store(cls, tmp_path)
    await store.insert_session(SESSION)
    await store.insert_message(
        {
            "id": "msg_1",
            "session": "ses_1",
            "role": "user",
            "content": "hello",
            "data": {"attachments": []},
            "created_at": "2026-12-02T00:00:01+00:00",
        }
    )
    await store.insert_message(
        {
            "id": "msg_2",
            "session": "ses_1",
            "role": "assistant",
            "content": "hi",
            "created_at": "2026-12-02T00:00:02+00:00",
        }
    )
    await store.upsert_part(
        {
            "id": "part_1",
            "message_id": "msg_2",
            "session": "ses_1",
            "idx": 0,
            "type": "text",
            "text": "hi",
            "created_at": "2026-12-02T00:00:02+00:00",
        }
    )
    await store.upsert_part(
        {
            "id": "part_2",
            "message_id": "msg_2",
            "session": "ses_1",
            "idx": 1,
            "type": "tool",
            "tool": {"name": "write", "input": {"path": "a"}, "call_id": "c1"},
            "state": {"status": "completed", "output": "ok"},
            "created_at": "2026-12-02T00:00:03+00:00",
        }
    )

    assert (await store.get_session("ses_1"))["title"] == "demo"
    messages = await store.list_messages("ses_1")
    assert [m["id"] for m in messages] == ["msg_1", "msg_2"]
    assert messages[0]["content"] == "hello"
    assert messages[0]["data"] == {"attachments": []}

    parts = await store.list_parts("msg_2")
    assert [p["id"] for p in parts] == ["part_1", "part_2"]
    assert parts[1]["tool"]["name"] == "write"
    assert parts[1]["state"]["status"] == "completed"

    await store.update_session("ses_1", status="running")
    assert (await store.get_session("ses_1"))["status"] == "running"
    await store.update_message("msg_2", content="updated")
    assert (await store.get_message("msg_2"))["content"] == "updated"

    await store.delete_session("ses_1")
    assert await store.get_session("ses_1") is None
    assert await store.list_messages("ses_1") == []
    assert await store.list_parts("msg_2") == []
    await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_permission_resolution_is_idempotent(cls, tmp_path):
    store = await make_store(cls, tmp_path)
    await store.insert_session(SESSION)
    await store.insert_permission(
        {
            "id": "perm_1",
            "session": "ses_1",
            "message_id": "msg_1",
            "tool": "write",
            "title": "write: a.txt",
            "payload": {"path": "a.txt"},
            "status": "pending",
            "created_at": "2026-12-02T00:00:01+00:00",
        }
    )
    assert await store.resolve_permission("perm_1", "allow", "cli", "2026-12-02T00:00:02+00:00")
    assert not await store.resolve_permission("perm_1", "deny", "web", "2026-12-02T00:00:03+00:00")
    row = await store.get_permission("perm_1")
    assert row["status"] == "resolved"
    assert row["decision"] == "allow"
    assert row["by"] == "cli"
    assert await store.list_permissions(status="pending") == []
    await store.close()


async def test_events_are_ordered_and_queryable(tmp_path):
    store = SqliteStore(tmp_path / "events.db")
    await store.open()
    for seq in (1, 2, 3):
        await store.append_event(
            seq=seq, v=1, type="x", session="ses_1", data={"seq": seq}, ts="2026-12-02T00:00:00Z"
        )
    assert await store.max_seq() == 3
    assert await store.count_since(1) == 2
    rows = await store.events_since(1, 10)
    assert [row["seq"] for row in rows] == [2, 3]
    assert rows[0]["data"] == {"seq": 2}
    await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_session_agent_roundtrips_and_defaults_to_null(cls, tmp_path):
    """ADR-0006: the agent column is additive — present, nullable, never guessed."""
    store = await make_store(cls, tmp_path)
    await store.insert_session(SESSION)
    legal = await store.list_sessions()
    # A plain single-agent row keeps no agent (the wire shape is unchanged) but
    # both stores agree that the column exists and reads back as `None`.
    assert legal[0].get("agent") is None

    await store.insert_session({**SESSION, "id": "ses_beta", "agent": "beta"})
    assert (await store.get_session("ses_beta"))["agent"] == "beta"
    assert (await store.get_session("ses_1"))["agent"] is None
    agents = {row["id"]: row.get("agent") for row in await store.list_sessions()}
    assert agents == {"ses_1": None, "ses_beta": "beta"}

    # `update_session` accepts `agent` like every other session field.
    await store.update_session("ses_1", agent="alpha")
    assert (await store.get_session("ses_1"))["agent"] == "alpha"
    await store.close()


async def test_a_pre_v8_database_gains_the_agent_column_in_place(tmp_path):
    """A v7 store (no `agent` column) opens, migrates to v8 and keeps its rows."""
    path = tmp_path / "legacy-v7.db"
    # T1112: build the fixture from the shipped migrations instead of
    # hand-writing v7. The hand-written fixture carried only `sessions` and
    # `permissions`; a real v7 file has 8 tables, 16 session columns and 18
    # indexes. v16's `ALTER TABLE permissions` was the first migration that
    # noticed (T1028) — luck, not coverage. The shape assertion below makes a
    # partial fixture fail loudly for *any* table, not just the ones a later
    # migration happens to touch.
    _build_real_v7(path)
    conn = sqlite3.connect(path)
    try:
        assert _shape(conn) == _real_v7_shape()
        conn.execute(
            "INSERT INTO sessions(id, title, created_at, updated_at) VALUES(?,?,?,?)",
            ("ses_old", "kept", "2026-12-01T00:00:00+00:00", "2026-12-01T00:00:00+00:00"),
        )
        conn.commit()
    finally:
        conn.close()

    store = SqliteStore(path)
    await store.open()
    assert await store.schema_version() == SCHEMA_VERSION
    kept = await store.get_session("ses_old")
    assert kept is not None and kept["title"] == "kept" and kept["agent"] is None
    await store.update_session("ses_old", agent="doubao")
    assert (await store.get_session("ses_old"))["agent"] == "doubao"
    await store.close()


async def test_store_migration_comment_pins_the_schema_version_by_reference_not_a_number() -> None:
    """T1139: the migration-contract comment must not hard-code a stale v<N>."""
    import re

    from nini_core import store

    source = Path(store.__file__).read_text(encoding="utf-8")
    marker = "Migrations are additive only:"
    start = source.index(marker)
    end = source.index("SCHEMA_VERSION =", start)
    block = source[start:end]
    assert "SCHEMA_VERSION" in block
    assert not re.search(r"stamped v\d+", block)
    assert store.SCHEMA_VERSION >= 19
