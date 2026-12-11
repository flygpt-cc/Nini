"""Schema v3 (import provenance) and idempotent import upserts.

These tests pin the three promises ``docs/IMPORT_OPENCODE.md`` §3 makes to the
importer:

* an old database opens in place and is migrated without touching a row;
* local rows (``source IS NULL``) are untouched by the import unique indexes;
* re-running the same batch creates nothing and only updates.
"""

from __future__ import annotations

import sqlite3

import pytest
from nini_core.store import (
    IMPORT_SOURCE_OPENCODE,
    MIGRATIONS,
    SCHEMA_VERSION,
    MemoryStore,
    SqliteStore,
)

pytestmark = pytest.mark.asyncio

SOURCE = IMPORT_SOURCE_OPENCODE


def session_row(**overrides):
    row = {
        "id": "oc_ses_1",
        "source_id": "ses_1",
        "title": "demo",
        "cwd": "/tmp/ws",
        "model": "p/m",
        "status": "idle",
        "created_at": "2026-12-01T00:00:00+00:00",
        "updated_at": "2026-12-01T00:00:00+00:00",
    }
    row.update(overrides)
    return row


def message_row(**overrides):
    row = {
        "id": "oc_msg_1",
        "source_id": "msg_1",
        "session": "oc_ses_1",
        "role": "user",
        "content": "hello",
        "data": {"seq": 1},
        "created_at": "2026-12-01T00:00:01+00:00",
    }
    row.update(overrides)
    return row


def part_row(**overrides):
    row = {
        "id": "oc_msg_1:0",
        "source_id": "msg_1:0",
        "message_id": "oc_msg_1",
        "session": "oc_ses_1",
        "idx": 0,
        "type": "text",
        "text": "hello",
        "created_at": "2026-12-01T00:00:01+00:00",
    }
    row.update(overrides)
    return row


def state_row(**overrides):
    row = {
        "session_id": "ses_1",
        "last_message_seq": 3,
        "updated_at": "2026-12-01T00:00:02+00:00",
    }
    row.update(overrides)
    return row


async def make_store(cls, tmp_path):
    store = SqliteStore(tmp_path / "store.db") if cls is SqliteStore else MemoryStore()
    await store.open()
    return store


async def test_v2_database_migrates_to_v3_without_losing_rows(tmp_path):
    path = tmp_path / "old.db"
    raw = sqlite3.connect(path)
    raw.execute("PRAGMA journal_mode=WAL")
    for version in (1, 2):
        for statement in MIGRATIONS[version]:
            raw.execute(statement)
        raw.execute(f"PRAGMA user_version={version}")
    raw.execute(
        "INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at)"
        " VALUES('ses_local','mine','/tmp','echo','idle','a','b')"
    )
    raw.commit()
    assert raw.execute("PRAGMA user_version").fetchone()[0] == 2
    raw.close()

    store = SqliteStore(path)
    await store.open()
    try:
        assert await store.schema_version() == SCHEMA_VERSION == 10
        row = await store.get_session("ses_local")
        assert row is not None and row["title"] == "mine" and row["source"] is None
        columns = {
            item[1]
            for item in await (await store.db.execute("PRAGMA table_info(sessions)")).fetchall()
        }
        assert {"source", "source_id"} <= columns
        assert "pinned_at" in columns  # v4
        indexes = {
            item[0]
            for item in await (
                await store.db.execute("SELECT name FROM sqlite_master WHERE type='index'")
            ).fetchall()
        }
        assert {"ux_sessions_source", "ux_messages_source", "ux_parts_source"} <= indexes
    finally:
        await store.close()


async def test_local_rows_without_source_never_collide(tmp_path):
    store = await make_store(SqliteStore, tmp_path)
    try:
        for identifier in ("local_1", "local_2"):
            await store.insert_session(
                {
                    "id": identifier,
                    "title": identifier,
                    "cwd": "/tmp",
                    "model": None,
                    "status": "idle",
                    "created_at": "a",
                    "updated_at": "b",
                }
            )
        assert len(await store.list_sessions()) == 2
    finally:
        await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_import_upsert_is_idempotent(cls, tmp_path):
    store = await make_store(cls, tmp_path)
    try:
        first = await store.import_upsert(
            source=SOURCE,
            sessions=[session_row()],
            messages=[message_row()],
            parts=[part_row()],
            states=[state_row()],
        )
        assert first == {
            "sessions_created": 1,
            "sessions_updated": 0,
            "messages_created": 1,
            "messages_updated": 0,
            "parts_created": 1,
            "parts_updated": 0,
        }
        second = await store.import_upsert(
            source=SOURCE,
            sessions=[session_row(title="renamed", updated_at="2026-12-02T00:00:00+00:00")],
            messages=[message_row(content="hello again")],
            parts=[part_row(text="hello again")],
            states=[state_row(last_message_seq=9)],
        )
        assert second["sessions_created"] == 0
        assert second["sessions_updated"] == 1
        assert second["messages_created"] == 0
        assert second["messages_updated"] == 1
        assert second["parts_created"] == 0
        assert second["parts_updated"] == 1

        sessions = await store.list_sessions()
        assert len(sessions) == 1 and sessions[0]["title"] == "renamed"
        messages = await store.list_messages("oc_ses_1")
        assert [m["id"] for m in messages] == ["oc_msg_1"]
        assert messages[0]["content"] == "hello again"
        parts = await store.list_parts("oc_msg_1")
        assert [p["text"] for p in parts] == ["hello again"]
        state = await store.import_state(SOURCE, "ses_1")
        assert state["last_message_seq"] == 9
    finally:
        await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_import_state_cursor_and_counts(cls, tmp_path):
    store = await make_store(cls, tmp_path)
    try:
        await store.import_upsert(
            source=SOURCE,
            sessions=[session_row(), session_row(id="oc_ses_2", source_id="ses_2")],
            messages=[message_row(), message_row(id="oc_msg_2", source_id="msg_2")],
            states=[
                state_row(),
                state_row(session_id="ses_2", updated_at="2026-12-03T00:00:00+00:00"),
            ],
        )
        assert await store.imported_session_ids(SOURCE) == {"ses_1", "ses_2"}
        assert await store.imported_counts(SOURCE) == {"sessions": 2, "messages": 2}
        cursor = await store.import_cursor(SOURCE)
        assert cursor["cursor"] == "ses_2"
        assert cursor["last_run_at"] == "2026-12-03T00:00:00+00:00"
        # A lower seq must never move the cursor backwards.
        await store.import_upsert(source=SOURCE, states=[state_row(last_message_seq=1)])
        assert (await store.import_state(SOURCE, "ses_1"))["last_message_seq"] == 3
    finally:
        await store.close()


async def test_failed_batch_rolls_back_rows_and_cursor(tmp_path):
    store = await make_store(SqliteStore, tmp_path)
    try:
        bad = [
            message_row(id="oc_msg_dup", source_id="msg_a"),
            message_row(id="oc_msg_dup", source_id="msg_b"),  # PK collision
        ]
        with pytest.raises(sqlite3.IntegrityError):
            await store.import_upsert(source=SOURCE, messages=bad, states=[state_row()])
        assert await store.list_messages("oc_ses_1") == []
        assert await store.import_state(SOURCE, "ses_1") is None
    finally:
        await store.close()


async def test_delete_session_clears_import_index():
    """Deleting an imported session must free its (source, source_id) slot."""
    store = MemoryStore()
    await store.open()
    await store.import_upsert(
        source=SOURCE,
        sessions=[session_row()],
        messages=[message_row()],
        parts=[part_row()],
        states=[state_row()],
    )
    await store.delete_session("oc_ses_1")
    assert await store.imported_session_ids(SOURCE) == set()
    assert await store.imported_counts(SOURCE) == {"sessions": 0, "messages": 0}
    assert await store.import_state(SOURCE, "ses_1") is None


async def test_import_upsert_lists_tolerate_repeated_source_ids(tmp_path):
    """The source id is unique per source, but a local id is not touched."""
    store = SqliteStore(tmp_path / "store.db")
    await store.open()
    try:
        await store.import_upsert(source=SOURCE, sessions=[session_row()])
        await store.import_upsert(
            source="ccswitch", sessions=[session_row(id="cc_ses_1", title="other")]
        )
        assert (await store.get_session("oc_ses_1"))["title"] == "demo"
        assert (await store.get_session("cc_ses_1"))["title"] == "other"
    finally:
        await store.close()


async def test_delete_imported_session_frees_the_cursor_for_reimport(tmp_path):
    """Deleting an imported session must reset its cursor, or re-import is empty."""
    store = SqliteStore(tmp_path / "store.db")
    await store.open()
    try:
        await store.import_upsert(
            source=SOURCE,
            sessions=[session_row()],
            messages=[message_row()],
            parts=[part_row()],
            states=[state_row()],
        )
        await store.delete_session("oc_ses_1")
        assert await store.import_state(SOURCE, "ses_1") is None
        again = await store.import_upsert(
            source=SOURCE,
            sessions=[session_row()],
            messages=[message_row()],
            parts=[part_row()],
        )
        assert again["sessions_created"] == 1
        assert again["messages_created"] == 1
        assert again["parts_created"] == 1
    finally:
        await store.close()
