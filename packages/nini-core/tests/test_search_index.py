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
    SEARCH_FLAVOR_REASONING,
    SEARCH_FLAVOR_TEXT,
    SEARCH_LIMIT_MAX,
    SEARCH_MESSAGES_LIKE_SQL,
    SEARCH_MESSAGES_SQL,
    MemoryStore,
    SqliteStore,
    _merge_search_hits,
    _search_like_pattern,
    _search_phrase,
    search_index_reasoning,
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
    empty = await store.search_messages("anything")
    # The wire-level page fields (T669) are additive; the three the store has
    # always answered with keep their meaning, and a miss is not a degradation.
    assert (empty["items"], empty["has_more"], empty["degraded"]) == ([], False, False)
    assert empty["degraded_reason"] is None
    assert empty["cursor"] is None and empty["restarted"] is False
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
        "nini_core.store._search_ddl",
        lambda reasoning: ("CREATE VIRTUAL TABLE search_parts_fts USING not_a_module(body)",),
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


async def test_paged_reads_are_exact_over_bm25_ties(tmp_path) -> None:
    """`(rank, rowid)` is the keyset: tied scores must not shift between pages.

    The bodies are identical, so every row scores the same bm25 — the case a
    `rank`-only cursor gets wrong by dropping/duplicating the tie group.
    """
    store = await make_store(tmp_path)
    for index in range(12):
        await store.db.execute(
            "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
            " VALUES(?, ?, 'ses_1', 0, 'text', '同样的正文 部署验收', '{}', 'x')",
            (f"px{index}", f"msg_x{index}"),
        )
    await store.db.commit()

    whole = await store.search_messages("同样", 50)
    assert len(whole["items"]) == 12 and whole["has_more"] is False

    seen: list[str] = []
    cursor = None
    while True:
        page = await store.search_messages("同样", 5, cursor=cursor)
        assert page["restarted"] is False
        seen.extend(item["message_id"] for item in page["items"])
        if not page["has_more"]:
            assert page["cursor"] is None
            break
        assert page["cursor"] is not None
        cursor = page["cursor"]

    assert seen == [item["message_id"] for item in whole["items"]], "order must match"
    assert len(seen) == len(set(seen)) == 12
    await store.close()


async def test_a_part_written_mid_paging_restarts_the_cursor(tmp_path) -> None:
    """`MAX(parts.rowid)` is part of the epoch: triggers index writes silently."""
    store = await make_store(tmp_path)
    for index in range(6):
        await store.db.execute(
            "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
            " VALUES(?, ?, 'ses_1', 0, 'text', '翻页正文 部署验收', '{}', 'x')",
            (f"py{index}", f"msg_y{index}"),
        )
    await store.db.commit()

    first = await store.search_messages("翻页正文", 2)
    assert first["has_more"] is True and first["cursor"]

    await store.upsert_part(part("pz", "翻页正文 新增的一条", message_id="msg_z"))

    stale = await store.search_messages("翻页正文", 2, cursor=first["cursor"])
    assert stale["restarted"] is True
    assert stale["restart_reason"] == "index_changed"
    # The build mark in `search_index_meta` did **not** move (the trigger wrote
    # the index), which is exactly why the epoch also carries MAX(rowid).
    cursor = await store.db.execute("SELECT built_upto FROM search_index_meta WHERE source='parts'")
    built = (await cursor.fetchone())[0]
    assert built == 0, "a trigger-written row must not touch the back-fill high-water mark"
    await store.close()


async def test_duplicate_or_foreign_cursors_are_reported(tmp_path) -> None:
    store = await make_store(tmp_path)
    for index in range(4):
        await store.db.execute(
            "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
            " VALUES(?, ?, 'ses_1', 0, 'text', '游标正文 部署验收', '{}', 'x')",
            (f"pw{index}", f"msg_w{index}"),
        )
    await store.db.commit()

    first = await store.search_messages("游标正文", 2)
    key = first["cursor"]

    # Same query, but the index high-water mark moved (a rebuild/grow): the
    # bm25 numbers in the cursor are no longer comparable.
    stale_epoch = await store.search_messages("游标正文", 2, cursor={**key, "epoch": "0:0"})
    assert (stale_epoch["restarted"], stale_epoch["restart_reason"]) == (True, "index_changed")

    # A cursor from the other answering path is not a page of this one either.
    other_mode = await store.search_messages("游标正文", 2, cursor={**key, "mode": "like"})
    assert (other_mode["restarted"], other_mode["restart_reason"]) == (True, "index_changed")

    # Another query is its own restart reason: the cursor is simply not about it.
    wrong_query = await store.search_messages("游标正文 部署", 2, cursor=key)
    assert (wrong_query["restarted"], wrong_query["restart_reason"]) == (
        True,
        "query_changed",
    )

    unknown = await store.search_messages("游标正文", 2, cursor={"query": "游标正文"})
    assert (unknown["restarted"], unknown["restart_reason"]) == (True, "cursor_unreadable")

    # An empty cursor is a normal first page, never a restart.
    plain = await store.search_messages("游标正文", 2, cursor=None)
    assert plain["restarted"] is False and plain["restart_reason"] is None
    await store.close()


async def test_memory_store_pages_without_repeating_a_message(tmp_path) -> None:
    """The double pages like the SQL: one row per message, keyset on rowid.

    The trap (and why this test exists): the message with the *newest* matching
    part also owns an older one. De-duplicating per page would list it again
    after the page break, so the representative has to be chosen over the whole
    match set.
    """
    memory = MemoryStore()
    await memory.open()
    await memory.insert_session(SESSION)
    for index in range(7):
        message_id = f"mm{index}"
        await memory.insert_message(
            {
                "id": message_id,
                "session": "ses_1",
                "role": "user",
                "content": "",
                "created_at": "2026-12-02T00:00:00+00:00",
            }
        )
        await memory.upsert_part(
            part(f"mp{index}", f"内存翻页 needle {index}", message_id=message_id)
        )
    await memory.upsert_part(part("mp0b", "内存翻页 needle 追记", message_id="mm0"))

    whole = await memory.search_messages("内存翻页", 50)
    assert whole["has_more"] is False and whole["cursor"] is None
    expected = [item["message_id"] for item in whole["items"]]
    assert len(expected) == 7

    seen: list[str] = []
    cursor = None
    while True:
        page = await memory.search_messages("内存翻页", 3, cursor=cursor)
        assert page["restarted"] is False
        seen.extend(item["message_id"] for item in page["items"])
        if not page["has_more"]:
            break
        cursor = page["cursor"]

    assert seen == expected, "paging must reproduce the single-page answer"
    assert len(seen) == len(set(seen))
    await memory.close()


async def test_plan_is_an_index_lookup_not_a_table_scan(tmp_path) -> None:
    store = await make_store(tmp_path)
    await store.upsert_part(part("p1", "plan check"))
    # `(phrase, tier pattern, after_tier, after_rank, after_rowid, limit)` — a
    # first page anchors nothing (T682: the title tier leads, so the anchor is
    # three keys). The ROW_NUMBER() CTE and the keyset condition must not
    # degrade the hit's metadata lookup into a second table walk.
    cursor = await store.db.execute(
        "EXPLAIN QUERY PLAN " + SEARCH_MESSAGES_SQL, ('"plan"', "%plan%", None, None, None, 5)
    )
    plan = [str(row[3]) for row in await cursor.fetchall()]
    assert "search_parts_fts" in " | ".join(plan)
    assert "SEARCH p USING INTEGER PRIMARY KEY" in " | ".join(plan), plan
    assert not any(line.startswith("SCAN parts") for line in plan), plan
    cursor = await store.db.execute(
        "EXPLAIN QUERY PLAN " + SEARCH_MESSAGES_LIKE_SQL, ("%p%", None, None, 5)
    )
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


# ------------------------------------------------- T672: reasoning in the index
async def test_reasoning_joins_the_index_only_when_asked(tmp_path) -> None:
    """The switch's two sides: default corpus = `text`, opt-in adds `reasoning`."""
    default = await make_store(tmp_path / "off")
    await default.upsert_part(part("p1", "这是推理过程 chain", kind="reasoning"))
    await default.upsert_part(part("p2", "这是最终答复 answer", kind="text"))
    assert default.index_reasoning is False
    assert (await default.search_messages("推理过程", 10))["items"] == []
    assert len((await default.search_messages("最终答复", 10))["items"]) == 1
    rows = await default.db.execute(
        "SELECT COUNT(*) FROM search_parts_fts WHERE body LIKE '%推理过程%'"
    )
    assert (await rows.fetchone())[0] == 0, "no reasoning row in the FTS table"
    await default.close()

    opt_in = SqliteStore(tmp_path / "on" / "store.db", index_reasoning=True)
    await opt_in.open()
    await opt_in.insert_session(SESSION)
    await opt_in.insert_message(
        {
            "id": "msg_1",
            "session": "ses_1",
            "role": "user",
            "content": "",
            "created_at": "2026-12-02T00:00:00+00:00",
        }
    )
    await opt_in.upsert_part(part("p1", "这是推理过程 chain", kind="reasoning"))
    await opt_in.upsert_part(part("p2", "这是最终答复 answer", kind="text"))
    assert opt_in.index_reasoning is True
    assert len((await opt_in.search_messages("推理过程", 10))["items"]) == 1
    assert len((await opt_in.search_messages("最终答复", 10))["items"]) == 1
    rows = await opt_in.db.execute(
        "SELECT COUNT(*) FROM search_parts_fts WHERE body LIKE '%推理过程%'"
    )
    assert (await rows.fetchone())[0] == 1, "the reasoning part is indexed when on"
    # The LIKE (short-query) path must answer from the same corpus, or a 2-char
    # query would silently disagree with the indexed one.
    short = await opt_in.search_messages("推理", 10)
    assert short["degraded"] is True and short["degraded_reason"] == "short_query"
    assert len(short["items"]) == 1
    await opt_in.close()


async def test_flipping_the_switch_rebuilds_and_moves_the_epoch(tmp_path) -> None:
    """A cursor from the other corpus must not be resumed (T669 × T672)."""
    path = tmp_path / "store.db"
    off = SqliteStore(path)
    await off.open()
    await off.insert_session(SESSION)
    for index in range(4):
        await off.insert_message(
            {
                "id": f"msg_{index}",
                "session": "ses_1",
                "role": "user",
                "content": "",
                "created_at": "2026-12-02T00:00:00+00:00",
            }
        )
        await off.upsert_part(
            part(f"pt{index}", f"共同正文 部署验收 {index}", message_id=f"msg_{index}")
        )
        await off.upsert_part(
            part(
                f"pr{index}",
                f"思考过程 needle {index}",
                kind="reasoning",
                message_id=f"msg_{index}",
            )
        )
    first = await off.search_messages("共同正文", 2)
    assert first["has_more"] is True and first["cursor"] is not None
    epoch_off = await off._search_epoch()
    assert epoch_off.startswith(f"{SEARCH_FLAVOR_TEXT}:")
    # The default corpus cannot see the reasoning rows.
    assert (await off.search_messages("思考过程", 10))["items"] == []
    await off.close()

    on = SqliteStore(path, index_reasoning=True)
    await on.open()
    epoch_on = await on._search_epoch()
    assert epoch_on != epoch_off, "the corpus tag is part of the epoch"
    assert epoch_on.startswith(f"{SEARCH_FLAVOR_REASONING}:")
    # The rebuild covered the previously-excluded rows...
    hits = await on.search_messages("思考过程", 10)
    assert len(hits["items"]) == 4
    # ...and the cursor issued over the text-only corpus is not a page of this one.
    stale = await on.search_messages("共同正文", 2, cursor=first["cursor"])
    assert (stale["restarted"], stale["restart_reason"]) == (True, "index_changed")
    meta = await on.db.execute("SELECT flavor FROM search_index_meta WHERE source='parts'")
    assert (await meta.fetchone())[0] == SEARCH_FLAVOR_REASONING
    await on.close()

    # Flipping back must not keep the reasoning rows: the rebuild is symmetric.
    back = SqliteStore(path)
    await back.open()
    epoch_back = await back._search_epoch()
    assert epoch_back.startswith(f"{SEARCH_FLAVOR_TEXT}:") and epoch_back != epoch_on
    assert (await back.search_messages("思考过程", 10))["items"] == []
    assert len((await back.search_messages("共同正文", 10))["items"]) == 4
    await back.close()


async def test_the_switch_is_read_from_the_documented_environment_variable(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.delenv("NINI_SEARCH_INDEX_REASONING", raising=False)
    assert search_index_reasoning() is False
    assert SqliteStore(tmp_path / "a.db").index_reasoning is False
    for value in ("1", "true", "YES", " on "):
        monkeypatch.setenv("NINI_SEARCH_INDEX_REASONING", value)
        assert search_index_reasoning() is True
        assert SqliteStore(tmp_path / "b.db").index_reasoning is True
    for value in ("", "0", "off", "no", "reasoning"):
        monkeypatch.setenv("NINI_SEARCH_INDEX_REASONING", value)
        assert search_index_reasoning() is False


async def test_memory_store_honours_the_same_switch_and_epoch(tmp_path) -> None:
    off = MemoryStore()
    await off.open()
    await off.insert_session(SESSION)
    await off.insert_message(
        {"id": "msg_1", "session": "ses_1", "role": "user", "content": "", "created_at": "x"}
    )
    await off.upsert_part(part("p1", "内存推理过程", kind="reasoning"))
    assert (await off.search_messages("内存推理", 10))["items"] == []
    await off.close()

    on = MemoryStore(index_reasoning=True)
    await on.open()
    await on.insert_session(SESSION)
    await on.insert_message(
        {"id": "msg_1", "session": "ses_1", "role": "user", "content": "", "created_at": "x"}
    )
    await on.upsert_part(part("p1", "内存推理过程", kind="reasoning"))
    assert len((await on.search_messages("内存推理", 10))["items"]) == 1
    await on.close()
