"""sqlite schema/migrations + parity with the in-memory store."""

from __future__ import annotations

import pytest
from nini_core.store import SCHEMA_VERSION, MemoryStore, SqliteStore

pytestmark = pytest.mark.asyncio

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


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_schema_version_tables_and_indexes(cls, tmp_path):
    store = await make_store(cls, tmp_path)
    if cls is SqliteStore:
        assert await store.schema_version() == SCHEMA_VERSION == 7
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
