"""T1233 — `client_request_id` is persisted on the message row (schema v19).

Before the fix the key was only in the 24 h `prompt_keys` ledger: once the
claim expired (or, for the stub, the process restarted) old messages read back
with no `client_request_id`. The column is nullable and backfilled from the
ledger by the v19 migration; the ledger stays the idempotency authority.
"""

from __future__ import annotations

import sqlite3

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime
from nini_core.store import SCHEMA_VERSION, MemoryStore, SqliteStore, statements_for

pytestmark = pytest.mark.asyncio


async def test_key_lives_on_the_message_row_after_the_ledger_is_gone(tmp_path):
    db = tmp_path / "persist.db"
    runtime = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider())
    await runtime.start()
    session = await runtime.create_session("persist")
    first = await runtime.prompt(session.id, "hello keyed", client_request_id="k-persist")
    await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)
    await runtime.stop()

    # Simulate the 24 h sweep / stub restart: the ledger row is gone.
    conn = sqlite3.connect(db)
    conn.execute("DELETE FROM prompt_keys")
    conn.commit()
    row = conn.execute("SELECT client_request_id FROM messages WHERE id=?", (first,)).fetchone()
    conn.close()
    assert row is not None and row[0] == "k-persist", "the key must be on the row itself"

    again = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider())
    await again.start()
    snapshot = await again.snapshot(session.id)
    messages = {message.id: message for message in snapshot["messages"]}
    assert messages[first].client_request_id == "k-persist"
    # An assistant row has no key and stays absent on the wire.
    for message in snapshot["messages"]:
        if message.id != first:
            assert message.client_request_id is None
    await again.stop()


async def test_v19_migration_backfills_from_the_ledger(tmp_path):
    db = tmp_path / "legacy.db"
    conn = sqlite3.connect(db)
    for version in range(1, 19):
        for statement in statements_for(version, {}):
            conn.execute(statement)
    conn.execute("PRAGMA user_version=18")
    created = "2026-01-01T00:00:00+00:00"
    conn.execute(
        "INSERT INTO messages(id, session, role, content, data, created_at)"
        " VALUES('msg_1','ses_1','user','hi','{}',?)",
        (created,),
    )
    conn.execute(
        "INSERT INTO messages(id, session, role, content, data, created_at)"
        " VALUES('msg_2','ses_1','assistant','yo','{}',?)",
        (created,),
    )
    conn.execute(
        "INSERT INTO prompt_keys(session, key, message_id, body_hash, created_at, expires_at)"
        " VALUES('ses_1','k-old','msg_1','',?, '2099-01-01T00:00:00+00:00')",
        (created,),
    )
    conn.commit()
    conn.close()

    store = SqliteStore(db)
    await store.open()
    try:
        assert await store.schema_version() == SCHEMA_VERSION
        assert await store.prompt_keys_for_messages("ses_1", ["msg_1", "msg_2"]) == {
            "msg_1": "k-old"
        }
        row = await store.get_message("msg_1")
        assert row is not None and row["client_request_id"] == "k-old"
    finally:
        await store.close()


async def test_memory_store_keeps_the_key_without_the_ledger(tmp_path):
    store = MemoryStore()
    await store.open()
    await store.insert_message(
        {
            "id": "msg_1",
            "session": "ses_1",
            "role": "user",
            "content": "hi",
            "data": {},
            "created_at": "2026-01-01T00:00:00+00:00",
            "client_request_id": "k-mem",
        }
    )
    # No ledger claim at all: the key comes from the row.
    assert await store.prompt_keys_for_messages("ses_1", ["msg_1"]) == {"msg_1": "k-mem"}
    await store.close()
