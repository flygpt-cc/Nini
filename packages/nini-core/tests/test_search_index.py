"""FTS5 transcript index: creation, trigger sync, back-fill and the LIKE path.

The daemon's `GET /api/search` is only as good as this index, so the invariants
are pinned here rather than through HTTP:

* a `text` part is indexed on insert, re-indexed on the streaming upsert
  (`ON CONFLICT(id) DO UPDATE`) and removed on delete — no code path that writes
  a part has to remember the index;
* `reasoning`/`tool` text is *not* indexed (a chain-of-thought is not
  conversation text);
* an existing database without the index (the upgrade path) is back-filled on
  the next open, and a dropped index is rebuilt;
* a SQLite build without fts5 keeps working and answers from a LIKE scan.
"""

from __future__ import annotations

import pytest
from nini_core.store import (
    SEARCH_LIMIT_MAX,
    SEARCH_MESSAGES_LIKE_SQL,
    SEARCH_MESSAGES_SQL,
    MemoryStore,
    SqliteStore,
    _merge_search_hits,
    _search_like_pattern,
    _search_phrase,
)

pytestmark = pytest.mark.asyncio

SESSION = {
    "id": "ses_1",
    "title": "demo",
    "created_at": "2026-12-02T00:00:00+00:00",
    "updated_at": "2026-12-02T00:00:00+00:00",
}


def part(part_id: str, text: str, *, kind: str = "text", message_id: str = "msg_1") -> dict:
    return {
        "id": part_id,
        "message_id": message_id,
        "session": "ses_1",
        "idx": 0,
        "type": kind,
        "text": text,
        "created_at": "2026-12-02T00:00:00+00:00",
    }


async def make_store(tmp_path) -> SqliteStore:
    store = SqliteStore(tmp_path / "store.db")
    await store.open()
    await store.insert_session(SESSION)
    await store.insert_message(
        {
            "id": "msg_1",
            "session": "ses_1",
            "role": "user",
            "content": "",
            "created_at": "2026-12-02T00:00:00+00:00",
        }
    )
    return store


async def test_index_is_created_on_open(tmp_path) -> None:
    store = await make_store(tmp_path)
    assert store.search_mode == "fts5"
    assert await store.search_messages("anything") == {
        "items": [],
        "has_more": False,
        "degraded": False,
    }
    await store.close()


async def test_insert_upsert_and_delete_keep_the_index_in_sync(tmp_path) -> None:
    store = await make_store(tmp_path)
    await store.upsert_part(part("p1", "第一次写入的正文 deploy"))
    hits = await store.search_messages("第一次写入", 10)
    assert [(hit["message_id"], hit["session"]) for hit in hits["items"]] == [("msg_1", "ses_1")]

    # The streaming path rewrites the same part id as the text grows.
    await store.upsert_part(part("p1", "改过之后的正文 rollback"))
    assert (await store.search_messages("第一次写入", 10))["items"] == []
    assert len((await store.search_messages("改过之后", 10))["items"]) == 1

    # Deleting the part (session purge) removes the hit; the trigger owns it.
    await store.db.execute("DELETE FROM parts WHERE id='p1'")
    assert (await store.search_messages("改过之后", 10))["items"] == []
    await store.close()


async def test_reasoning_text_is_not_indexed(tmp_path) -> None:
    store = await make_store(tmp_path)
    await store.upsert_part(part("p1", "这是推理过程", kind="reasoning"))
    await store.upsert_part(part("p2", "这是最终答复", kind="text"))
    assert (await store.search_messages("推理过程", 10))["items"] == []
    assert len((await store.search_messages("最终答复", 10))["items"]) == 1
    await store.close()


async def test_reopen_backfills_a_database_that_had_no_index(tmp_path) -> None:
    """The upgrade path: rows written before the index existed are found after."""
    store = await make_store(tmp_path)
    await store.upsert_part(part("p1", "升级前写入的旧消息 archive"))
    # Simulate a database from a build without the index: drop the index, its
    # bookkeeping and the triggers, then re-open (what happens on first start
    # after the upgrade).
    for name in ("search_parts_fts", "search_index_meta"):
        await store.db.execute(f"DROP TABLE IF EXISTS {name}")
    for trigger in ("parts_search_insert", "parts_search_update", "parts_search_delete"):
        await store.db.execute(f"DROP TRIGGER IF EXISTS {trigger}")
    await store.close()

    reopened = SqliteStore(tmp_path / "store.db")
    await reopened.open()
    assert reopened.search_mode == "fts5"
    hits = await reopened.search_messages("升级前写入", 10)
    assert [hit["message_id"] for hit in hits["items"]] == ["msg_1"]
    await reopened.close()


async def test_a_dropped_index_is_rebuilt_on_the_next_open(tmp_path) -> None:
    store = await make_store(tmp_path)
    await store.upsert_part(part("p1", "索引被删掉之后仍然能搜到 rebuild"))
    await store.db.execute("DROP TABLE search_parts_fts")
    await store.close()

    reopened = SqliteStore(tmp_path / "store.db")
    await reopened.open()
    hits = await reopened.search_messages("仍然能搜到", 10)
    assert [hit["message_id"] for hit in hits["items"]] == ["msg_1"]
    await reopened.close()


async def test_without_fts5_the_store_degrades_to_like(tmp_path, monkeypatch) -> None:
    store = await make_store(tmp_path)
    await store.close()
    monkeypatch.setattr(
        "nini_core.store._SEARCH_DDL",
        ("CREATE VIRTUAL TABLE search_parts_fts USING not_a_module(body)",),
    )
    degraded = SqliteStore(tmp_path / "store.db")
    await degraded.open()
    assert degraded.search_mode == "like"
    await degraded.upsert_part(part("p1", "没有 fts5 时的正文 fallback"))
    hits = await degraded.search_messages("没有 fts5", 10)
    assert [hit["message_id"] for hit in hits["items"]] == ["msg_1"]
    assert hits["degraded"] is True
    await degraded.close()


async def test_hits_are_deduped_per_message_and_capped(tmp_path) -> None:
    store = await make_store(tmp_path)
    # One message, two matching text parts (a notice appended mid-turn).
    await store.upsert_part(part("p1", "部署完成 deploy"))
    await store.db.execute(
        "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
        " VALUES('p2', 'msg_1', 'ses_1', 1, 'text', '部署完成，再次 deploy', '{}',"
        " '2026-12-02T00:00:01+00:00')"
    )
    hits = await store.search_messages("部署完成", 10)
    assert len(hits["items"]) == 1 and hits["has_more"] is False
    # The parts share a rowid-space with the source table, so both are indexed;
    # the answer still describes the *message*, once.
    cursor = await store.db.execute("SELECT COUNT(*) FROM search_parts_fts")
    assert (await cursor.fetchone())[0] == 2
    await store.close()


async def test_plan_is_an_index_lookup_not_a_table_scan(tmp_path) -> None:
    store = await make_store(tmp_path)
    await store.upsert_part(part("p1", "plan check"))
    cursor = await store.db.execute("EXPLAIN QUERY PLAN " + SEARCH_MESSAGES_SQL, ('"plan"', 5))
    plan = [str(row[3]) for row in await cursor.fetchall()]
    assert "search_parts_fts" in " | ".join(plan)
    assert not any(line.startswith("SCAN parts") for line in plan), plan
    cursor = await store.db.execute("EXPLAIN QUERY PLAN " + SEARCH_MESSAGES_LIKE_SQL, ("%p%", 5))
    assert "SCAN parts" in " | ".join(str(row[3]) for row in await cursor.fetchall())
    await store.close()


async def test_helpers_quote_fts_syntax_and_like_wildcards() -> None:
    assert _search_phrase('a "quoted" OR *') == '"a ""quoted"" OR *"'
    assert _search_like_pattern("50%_off") == "%50\\%\\_off%"


async def test_memory_store_matches_the_sqlite_answers(tmp_path) -> None:
    memory = MemoryStore()
    await memory.open()
    await memory.insert_session(SESSION)
    await memory.insert_message(
        {"id": "msg_1", "session": "ses_1", "role": "user", "content": "", "created_at": "x"}
    )
    await memory.upsert_part(part("p1", "内存版本 也能搜到 needle"))
    hits = await memory.search_messages("也能搜到", 10)
    assert [(hit["session"], hit["message_id"]) for hit in hits["items"]] == [("ses_1", "msg_1")]
    assert hits["degraded"] is False
    assert memory.search_mode == "memory"
    await memory.close()


async def test_merge_keeps_best_row_per_message_and_reports_has_more() -> None:
    rows = [
        {"session": "s", "message_id": "m1", "body": "a", "rank": -1.0},
        {"session": "s", "message_id": "m1", "body": "a2", "rank": -0.5},
        {"session": "s", "message_id": "m2", "body": "b", "rank": -0.2},
        {"session": "s", "message_id": None, "body": "orphan", "rank": -9.0},
    ]
    items, has_more = _merge_search_hits(rows, 1)
    assert [item["message_id"] for item in items] == ["m1"]
    assert items[0]["score"] == 1.0
    assert has_more is True


async def test_limit_bounds_are_stable() -> None:
    store = MemoryStore()
    await store.open()
    assert (await store.search_messages("x", 1000))["items"] == []
    assert SEARCH_LIMIT_MAX == 50
    await store.close()
