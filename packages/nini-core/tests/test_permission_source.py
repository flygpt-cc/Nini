"""T815 — a resolved permission records **how** it was approved.

`permissions.by` names the client channel (cli / web / mobile); it cannot tell
"the human clicked allow" from "`--yes` allowed everything" or "there was no
prompt channel at all". The CLI now sends an optional `source` (`user` | `auto`
| `yes`), the service persists `resolved_by_source`, and the
`permission.resolved` event carries the same value. Internal/policy closures
(timeout, restart, policy auto-allow) pass no source: their event payload stays
byte-identical to the pre-T815 shape and the column stays NULL.
"""

from __future__ import annotations

import pytest
from nini_core import SqliteRuntime
from nini_core._compat import iso_now
from nini_core.store import MIGRATIONS, SCHEMA_VERSION, MemoryStore, SqliteStore

pytestmark = pytest.mark.asyncio


async def test_schema_v18_adds_resolved_by_source_and_both_stores_roundtrip(tmp_path):
    assert SCHEMA_VERSION >= 18
    assert set(MIGRATIONS) >= set(range(1, SCHEMA_VERSION + 1))
    assert any(
        "permissions" in statement and "resolved_by_source" in statement
        for statement in MIGRATIONS[18]
    )

    sqlite = SqliteStore(tmp_path / "nini.db")
    await sqlite.open()
    try:
        await sqlite.insert_permission(
            {
                "id": "perm_yes",
                "session": "ses_1",
                "tool": "write",
                "title": "write: a.txt",
                "status": "pending",
                "created_at": iso_now(),
            }
        )
        assert await sqlite.resolve_permission("perm_yes", "allow", "cli", iso_now(), source="yes")
        row = await sqlite.get_permission("perm_yes")
        assert row is not None
        assert row["resolved_by_source"] == "yes"
    finally:
        await sqlite.close()

    memory = MemoryStore()
    await memory.insert_permission(
        {
            "id": "perm_auto",
            "session": "ses_1",
            "tool": "write",
            "title": "write: a.txt",
            "status": "pending",
            "created_at": iso_now(),
        }
    )
    assert await memory.resolve_permission("perm_auto", "deny", "cli", iso_now(), source="auto")
    row = await memory.get_permission("perm_auto")
    assert row is not None
    assert row["resolved_by_source"] == "auto"


async def test_runtime_records_source_on_row_and_event(tmp_path):
    runtime = SqliteRuntime(db_path=tmp_path / "core.db", workspace=tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session("source")
        await runtime.store.insert_permission(
            {
                "id": "perm_source",
                "session": session.id,
                "tool": "write",
                "title": "write: a.txt",
                "status": "pending",
                "created_at": iso_now(),
            }
        )

        row = await runtime.resolve_permission(
            "perm_source", "allow", by="cli", scope="once", source="yes"
        )
        assert row["resolved_by_source"] == "yes"
        resolved = [
            item["data"]
            for item in await runtime.replay(0)
            if item.get("type") == "permission.resolved"
        ]
        assert resolved and resolved[-1]["source"] == "yes"

        await runtime.store.insert_permission(
            {
                "id": "perm_system",
                "session": session.id,
                "tool": "write",
                "title": "write: b.txt",
                "status": "pending",
                "created_at": iso_now(),
            }
        )
        row = await runtime.resolve_permission("perm_system", "deny", by="system")
        assert row["resolved_by_source"] is None
        resolved = [
            item["data"]
            for item in await runtime.replay(0)
            if item.get("type") == "permission.resolved"
        ]
        assert "source" not in resolved[-1]
    finally:
        await runtime.stop()
