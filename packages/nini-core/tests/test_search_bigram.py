"""CJK 2-char bigram index: generation, the outbox/worker, reconcile and paging.

`GET /api/search` answers a 2-character CJK query today by scanning every
`parts` row with `LIKE` (170–200 ms on the real database). T683 adds a derived
FTS5 table whose body is the text's adjacent CJK-CJK pairs, so the same query is
one token in an index and the page is `bm25`-ranked in milliseconds.

The invariants pinned here, in the order the design (v3) states them:

* **the hit set is the LIKE hit set, exactly** — for every 2-char CJK query.
  This is a difference test, not a statistical one: one extra or missing
  `message_id` is a bug in the generator or in the query predicate, not noise;
* **the write path only enqueues** — a `parts` write must not pay for the index
  (the 8 KB part that used to hold the write lock for 191 ms);
* **a batch is one short transaction** — ≤ 200 rows / ≤ 4 000 chars, one
  `BEGIN IMMEDIATE`, and `applied_seq` moves exactly once per batch that really
  changed an index row;
* **unbuilt means slow, never short** — a non-empty queue answers 2-char queries
  from LIKE (`degraded: true`, `short_query`), and the page that switches over
  reports `restarted` instead of stitching two orderings;
* **3+ characters are untouched** — the trigram table, its triggers and its
  statement do not move (`docs/API.md` §25).
"""

from __future__ import annotations

import sqlite3

import pytest
import pytest_asyncio
from nini_core.store import (
    SEARCH_BIGRAM_MAP_TABLE,
    SEARCH_BIGRAM_MIN_CHARS,
    SEARCH_BIGRAM_MODE,
    SEARCH_BIGRAM_QUEUE_TABLE,
    SEARCH_BIGRAM_SOURCE,
    SEARCH_MESSAGES_BIGRAM_SQL,
    SEARCH_MIN_CHARS,
    SqliteStore,
    _bigram_body,
    _is_cjk_char,
    _is_cjk_pair,
    _search_like_pattern,
    _search_phrase,
    search_bigram_sql,
    search_like_sql,
)

pytestmark = pytest.mark.asyncio

#: Every store a test opened, so a failing assertion cannot leave an aiosqlite
#: thread behind (the interpreter then hangs in `wait_for_thread_shutdown`).
_OPEN: list[SqliteStore] = []


@pytest_asyncio.fixture(autouse=True)
async def _close_open_stores():
    yield
    while _OPEN:
        await _OPEN.pop().close()


SESSION = {
    "id": "ses_1",
    "title": "demo",
    "created_at": "2026-12-02T00:00:00+00:00",
    "updated_at": "2026-12-02T00:00:00+00:00",
}

#: Bodies that between them exercise every character class the CJK predicate
#: has to include (Ext A, kana, hangul) and the classes it must leave on the
#: LIKE path (ASCII, CJK punctuation, mixed).
CORPUS = {
    "msg_cn": "今天我们来检索短查询，顺便看看排序",
    "msg_world": "你好世界 hello world",
    "msg_mixed": "中英混排 mixed 检索 与 检索密度",
    "msg_kana": "アニメの検索 を しました",  # noqa: RUF001 - kana on purpose
    "msg_hangul": "한국어 검색 테스트",
    "msg_exta": "㐀㐁㐂 与 检索",
    "msg_punct": "。。，，？ 标点",
    "msg_ascii": "abcdef deploy rollback",
    "msg_dup_a": "同样的正文 部署验收 检索",
    "msg_dup_b": "同样的正文 部署验收 检索",
}

#: 2-char CJK queries (all route to the bigram index) + the 2-char queries that
#: are *not* CJK pairs and must stay on LIKE.
CJK_QUERIES = ["检索", "短查", "查询", "世界", "中英", "アニ", "한국", "㐀㐁", "部署", "正文"]
NON_CJK_QUERIES = ["，，", "ab", "检a", "。。"]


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


async def make_store(tmp_path, **kwargs) -> SqliteStore:
    store = SqliteStore(tmp_path / "store.db", **kwargs)
    _OPEN.append(store)
    await store.open()
    await store.insert_session(SESSION)
    return store


async def reopen(tmp_path, **kwargs) -> SqliteStore:
    store = SqliteStore(tmp_path / "store.db", **kwargs)
    _OPEN.append(store)
    await store.open()
    return store


async def add_message(
    store: SqliteStore, message_id: str, text: str, *, kind: str = "text"
) -> None:
    await store.insert_message(
        {
            "id": message_id,
            "session": "ses_1",
            "role": "user",
            "content": "",
            "created_at": "2026-12-02T00:00:00+00:00",
        }
    )
    await store.upsert_part(part(f"pt_{message_id}", text, kind=kind, message_id=message_id))


async def seed(store: SqliteStore) -> None:
    for message_id, text in CORPUS.items():
        await add_message(store, message_id, text)
    await store.drain_bigram()


async def page_ids(store: SqliteStore, sql: str, params: tuple, limit: int = 500) -> list[str]:
    rows = await store._search_rows(sql, params)
    return [row["message_id"] for row in rows[:limit]]


async def bigram_ids(store: SqliteStore, needle: str, limit: int = 500) -> list[str]:
    return await page_ids(
        store,
        search_bigram_sql(False),
        (_search_phrase(needle), None, None, limit + 1, _search_like_pattern(needle)),
        limit,
    )


async def like_ids(store: SqliteStore, needle: str, limit: int = 500) -> list[str]:
    return await page_ids(
        store,
        search_like_sql(False),
        (_search_like_pattern(needle), None, None, limit + 1),
        limit,
    )


# --------------------------------------------------------------- generation
async def test_the_bigram_body_is_every_adjacent_cjk_pair() -> None:
    assert _bigram_body("今天我们来检索短查询") == ("今天 天我 我们 们来 来检 检索 索短 短查 查询")
    # ASCII, spaces and punctuation break the run: no pair straddles them.
    assert _bigram_body("检索 abc 短查询") == "检索 短查 查询"
    assert _bigram_body("abcdef") == ""
    assert _bigram_body("") == ""


async def test_the_cjk_criterion_covers_extension_a_kana_and_hangul() -> None:
    """The four character blocks a hand-written range list forgets.

    A missed block does not raise: those 2-char queries would silently return
    zero rows on the bigram path, which is worse than being slow.
    """
    for char in ("检", "\u3400", "ア", "カ", "한", "ᄀ", "\U00020000"):
        assert _is_cjk_char(char), char
    for char in ("a", "，", "。", " ", "1", "\uff01"):
        assert not _is_cjk_char(char), char
    assert _is_cjk_pair("检索")
    assert _is_cjk_pair("アニ")
    assert _is_cjk_pair("한국")
    assert _is_cjk_pair("\u3400\u3401")
    # Mixed and punctuated pairs stay on LIKE: the index only speaks CJK-CJK.
    for needle in ("检a", "a检", "，，", "检 ", "检"):
        assert not _is_cjk_pair(needle), needle


async def test_generation_and_routing_read_one_criterion() -> None:
    """No second copy of the ranges: `_bigram_body` and `_is_cjk_pair` agree.

    The generator is a regex built from `SEARCH_CJK_RANGES`, the router is a
    codepoint test over the same tuple. If somebody edits one and not the other,
    this is the test that turns red (rather than a corpus silently losing hits).
    """
    from nini_core.store import SEARCH_CJK_RANGES

    for low, high in SEARCH_CJK_RANGES:
        for codepoint in (low, (low + high) // 2, high):
            char = chr(codepoint)
            assert _is_cjk_char(char), hex(codepoint)
            assert _bigram_body(char * 2) == char * 2, hex(codepoint)
        # One step outside the block: neither side may claim it.
        for codepoint in (low - 1, high + 1):
            if codepoint == 0x10FFFF:
                continue
            char = chr(codepoint)
            if any(lo <= codepoint <= hi for lo, hi in SEARCH_CJK_RANGES):
                continue
            assert not _is_cjk_char(char), hex(codepoint)
            assert _bigram_body(char * 2) == "", hex(codepoint)


# ------------------------------------------------------------- diff hard gate
async def test_bigram_hits_equal_like_hits_for_every_cjk_pair(tmp_path) -> None:
    """The hard gate (§6.2 #1): `set(message_id)` must be *equal*, not close."""
    store = await make_store(tmp_path)
    await seed(store)
    for needle in CJK_QUERIES:
        assert _is_cjk_pair(needle)
        from_index = await bigram_ids(store, needle)
        from_scan = await like_ids(store, needle)
        assert set(from_index) == set(from_scan), needle
        assert from_scan, f"the fixture should match {needle}"
    await store.close()


async def test_a_non_cjk_pair_keeps_the_like_answer(tmp_path) -> None:
    """The coverage boundary, stated as a test: punctuation/ASCII pairs are LIKE.

    Those queries are not the short-query regression T683 fixes (the sample is
    57 Chinese queries), and paying FTS volume for them buys nothing — so the
    honest statement is "bigram covers CJK-CJK pairs", checked end to end.
    """
    store = await make_store(tmp_path)
    await seed(store)
    for needle in NON_CJK_QUERIES:
        assert not _is_cjk_pair(needle)
        page = await store.search_messages(needle, 50)
        assert page["degraded"] is True
        assert page["degraded_reason"] == "short_query"
        assert [item["message_id"] for item in page["items"]] == await like_ids(store, needle)
    await store.close()


async def test_newest_first_pages_are_unaffected(tmp_path) -> None:
    """`search_recent` is out of scope: its 2-char pages stay `short_query`."""
    store = await make_store(tmp_path)
    await seed(store)
    page = await store.search_recent("检索", 10)
    assert page["degraded"] is True and page["degraded_reason"] == "short_query"
    await store.close()


# --------------------------------------------------------------- the write path
async def test_a_part_write_only_enqueues(tmp_path) -> None:
    """One row in the queue, no index work: this is the 21.5 µs path."""
    store = await make_store(tmp_path)
    await add_message(store, "msg_1", "落库只入队 检索")
    assert await store.bigram_queue_size() == 1
    cursor = await store.db.execute(f"SELECT COUNT(*) FROM {SEARCH_BIGRAM_MAP_TABLE}")
    assert (await cursor.fetchone())[0] == 0, "the write must not build the index"
    await store.close()


async def test_same_value_update_neither_enqueues_nor_moves_applied_seq(tmp_path) -> None:
    """`AFTER UPDATE … WHEN old.text IS NOT new.text` (the P2-1 debounce).

    The streaming upsert rewrites the same part id on every token; without the
    `WHEN` clause each rewrite would enqueue a no-op batch and restart cursors.
    """
    store = await make_store(tmp_path)
    await add_message(store, "msg_1", "流式写入的正文 检索")
    await store.drain_bigram()
    seq = await store._bigram_applied_seq()

    await store.upsert_part(part("pt_msg_1", "流式写入的正文 检索"))
    assert await store.bigram_queue_size() == 0, "an unchanged text is not a change"
    await store.drain_bigram()
    assert await store._bigram_applied_seq() == seq

    await store.upsert_part(part("pt_msg_1", "流式写入的正文 检索过"))
    assert await store.bigram_queue_size() == 1
    await store.drain_bigram()
    assert await store._bigram_applied_seq() == seq + 1
    await store.close()


async def test_the_worker_writes_what_it_queued(tmp_path) -> None:
    store = await make_store(tmp_path)
    await add_message(store, "msg_1", "今天我们来检索短查询")
    assert (await store.search_messages("检索", 5))["degraded_reason"] == "short_query"
    await store.drain_bigram()
    page = await store.search_messages("检索", 5)
    assert page["degraded"] is False and page["degraded_reason"] is None
    assert [item["message_id"] for item in page["items"]] == ["msg_1"]
    assert page["items"][0]["score"] != 0.0, "the bigram page carries a real bm25 score"
    await store.close()


async def test_a_batch_stays_inside_the_row_and_character_budget(tmp_path) -> None:
    """≤ 200 rows and ≤ 4 000 chars per `BEGIN IMMEDIATE` (§3.4).

    Both limits are asserted from the queue's own state: one batch at a time,
    so whatever is left over is what the budget refused.
    """
    store = await make_store(tmp_path)
    for index in range(250):
        await store.db.execute(
            "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
            " VALUES(?, ?, 'ses_1', 0, 'text', '批量写入的正文 检索', '{}', 'x')",
            (f"bulk{index}", f"msg_bulk{index}"),
        )
    await store.db.commit()
    assert await store.bigram_queue_size() == 250

    consumed = await store.drain_bigram(max_batches=1)
    assert consumed == 200, "the row cap is the batch size"
    assert await store.bigram_queue_size() == 50
    await store.drain_bigram()
    assert await store.bigram_queue_size() == 0
    await store.close()


async def test_a_batch_spends_its_character_budget_before_its_row_budget(tmp_path) -> None:
    store = await make_store(tmp_path)
    for index in range(3):
        await store.db.execute(
            "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
            " VALUES(?, ?, 'ses_1', 0, 'text', ?, '{}', 'x')",
            (f"long{index}", f"msg_long{index}", "检索" * 1500),
        )
    await store.db.commit()
    assert await store.bigram_queue_size() == 3
    # 3 000 chars each: the second would cross 4 000, so one row per batch.
    assert await store.drain_bigram(max_batches=1) == 1
    assert await store.bigram_queue_size() == 2
    await store.close()


async def test_applied_seq_moves_once_per_batch_not_once_per_row(tmp_path) -> None:
    store = await make_store(tmp_path)
    for index in range(5):
        await store.db.execute(
            "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
            " VALUES(?, ?, 'ses_1', 0, 'text', '批次计数 检索', '{}', 'x')",
            (f"seq{index}", f"msg_seq{index}"),
        )
    await store.db.commit()
    seq = await store._bigram_applied_seq()
    await store.drain_bigram(max_batches=1)
    assert await store._bigram_applied_seq() == seq + 1
    await store.close()


async def test_deleting_a_part_removes_its_index_row_in_the_same_write(tmp_path) -> None:
    """Deletes are O(1), so they stay in the writer's transaction (§3.4)."""
    store = await make_store(tmp_path)
    await add_message(store, "msg_1", "删除立即生效 检索")
    await store.drain_bigram()
    cursor = await store.db.execute(f"SELECT COUNT(*) FROM {SEARCH_BIGRAM_MAP_TABLE}")
    assert (await cursor.fetchone())[0] == 1

    await store.db.execute("DELETE FROM parts WHERE id='pt_msg_1'")
    cursor = await store.db.execute("SELECT COUNT(*) FROM search_bigram_fts")
    assert (await cursor.fetchone())[0] == 0, "no dead index row survives the delete"
    cursor = await store.db.execute(f"SELECT COUNT(*) FROM {SEARCH_BIGRAM_MAP_TABLE}")
    assert (await cursor.fetchone())[0] == 0
    assert await store.bigram_queue_size() == 0
    await store.close()


async def test_a_part_that_stops_qualifying_leaves_no_index_row(tmp_path) -> None:
    """`type` changed to `tool`: the update trigger enqueues, the worker deletes."""
    store = await make_store(tmp_path)
    await add_message(store, "msg_1", "检索 然后被改类型")
    await store.drain_bigram()
    await store.upsert_part(part("pt_msg_1", "检索 然后被改类型", kind="tool"))
    await store.drain_bigram()
    cursor = await store.db.execute("SELECT COUNT(*) FROM search_bigram_fts")
    assert (await cursor.fetchone())[0] == 0
    assert (await store.search_messages("检索", 5))["items"] == []
    await store.close()


# ------------------------------------------------------------------- paging
async def test_paging_over_bm25_ties_is_exact(tmp_path) -> None:
    """`(rank, rowid)` is the keyset: identical bodies must still page cleanly.

    Equal text ⇒ exactly equal bm25 ⇒ the tie group is only ordered by rowid.
    This is the case a `rank`-only cursor gets wrong (drops or repeats the group).
    """
    store = await make_store(tmp_path)
    for index in range(24):
        await store.db.execute(
            "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
            " VALUES(?, ?, 'ses_1', 0, 'text', '同样的正文 部署验收 检索', '{}', 'x')",
            (f"tie{index}", f"msg_tie{index}"),
        )
    await store.db.commit()
    await store.drain_bigram()

    whole = await store.search_messages("检索", 50)
    assert len(whole["items"]) == 24 and whole["has_more"] is False
    expected = [item["message_id"] for item in whole["items"]]

    for limit in (1, 2, 5):
        seen: list[str] = []
        cursor = None
        restart_seen = False
        while True:
            page = await store.search_messages("检索", limit, cursor=cursor)
            restart_seen = restart_seen or page["restarted"]
            seen.extend(item["message_id"] for item in page["items"])
            if not page["has_more"]:
                assert page["cursor"] is None
                break
            cursor = page["cursor"]
        assert seen == expected, f"limit={limit} must reproduce the single page, in order"
        assert len(seen) == len(set(seen)) == 24
        assert restart_seen is False, "no writes: paging must not restart"
    await store.close()


async def test_one_message_with_two_matching_parts_is_listed_once(tmp_path) -> None:
    store = await make_store(tmp_path)
    await add_message(store, "msg_1", "检索 第一次")
    await store.upsert_part(part("pt_msg_1_late", "检索 追记的一条", message_id="msg_1"))
    await store.drain_bigram()
    page = await store.search_messages("检索", 10)
    assert [item["message_id"] for item in page["items"]] == ["msg_1"]
    await store.close()


# ----------------------------------------------------------- cursor / epoch
async def test_a_bigram_cursor_is_bound_to_its_mode(tmp_path) -> None:
    store = await make_store(tmp_path)
    await seed(store)
    first = await store.search_messages("检索", 1)
    assert first["has_more"] is True and first["cursor"]["mode"] == SEARCH_BIGRAM_MODE

    # Fed to a 3-char query: another mode, so page 1 of *that* query.
    other = await store.search_messages("检索短", 1, cursor=first["cursor"])
    assert (other["restarted"], other["restart_reason"]) == (True, "query_changed")

    # Fed to the same query answered from a LIKE page (queue non-empty).
    await add_message(store, "msg_pending", "检索 新写入的一行")
    pending = await store.search_messages("检索", 1, cursor=first["cursor"])
    assert (pending["restarted"], pending["restart_reason"]) == (True, "index_changed")
    assert pending["degraded"] is True and pending["degraded_reason"] == "short_query"
    # ... and the LIKE page's own cursor is not usable by the bigram page either.
    await store.drain_bigram()
    back = await store.search_messages("检索", 1, cursor=pending["cursor"])
    assert (back["restarted"], back["restart_reason"]) == (True, "index_changed")
    assert back["degraded"] is False
    await store.close()


async def test_applied_seq_moves_the_epoch_and_restarts_the_cursor(tmp_path) -> None:
    """A batch that changed the index must `restart`, never silently continue."""
    store = await make_store(tmp_path)
    await seed(store)
    first = await store.search_messages("检索", 2)
    assert first["has_more"] is True
    seq = await store._bigram_applied_seq()

    # A normal history page turn: nothing written, nothing restarted.
    second = await store.search_messages("检索", 2, cursor=first["cursor"])
    assert second["restarted"] is False

    # A new matching part lands and the worker applies it: bm25's denominators
    # moved, so the anchor in `first["cursor"]` describes a different index.
    await add_message(store, "msg_more", "检索 新的一条")
    await store.drain_bigram()
    assert await store._bigram_applied_seq() == seq + 1
    stale = await store.search_messages("检索", 2, cursor=first["cursor"])
    assert (stale["restarted"], stale["restart_reason"]) == (True, "index_changed")
    await store.close()


async def test_a_rebuild_moves_the_epoch(tmp_path, monkeypatch) -> None:
    store = await make_store(tmp_path)
    await seed(store)
    first = await store.search_messages("检索", 2)
    assert first["has_more"] is True
    await store.close()

    # A criterion change (here: another alphabet tag) is a code change plus a
    # flavor bump; the same parts then mean different tokens, so the index is
    # wiped, re-enqueued and every `bigram` cursor must restart.
    import nini_core.store as store_module

    monkeypatch.setattr(store_module, "SEARCH_BIGRAM_FLAVOR", "cjk-bigram-v2")
    reopened = await reopen(tmp_path)
    assert await reopened.search_min_chars() == SEARCH_MIN_CHARS
    page = await reopened.search_messages("检索", 2)
    assert page["degraded"] is True and page["degraded_reason"] == "short_query"
    await reopened.drain_bigram()
    assert await reopened.search_min_chars() == SEARCH_BIGRAM_MIN_CHARS
    rebuilt = await reopened.search_messages("检索", 2, cursor=first["cursor"])
    assert rebuilt["restarted"] is True and rebuilt["restart_reason"] == "index_changed"
    assert rebuilt["items"]
    # The rebuilt index carries the new flavor in its own bookkeeping row.
    cursor = await reopened.db.execute(
        "SELECT flavor FROM search_index_meta WHERE source=?", (SEARCH_BIGRAM_SOURCE,)
    )
    assert (await cursor.fetchone())[0] == "cjk-bigram-v2"
    await reopened.close()


async def test_a_upgraded_database_is_enqueued_once_and_survives_a_reopen(tmp_path) -> None:
    """The upgrade story: one 141 ms enqueue at open, LIKE until the worker runs."""
    store = await make_store(tmp_path)
    await seed(store)
    await store.close()

    # Drop everything T683 built: this is what an older daemon left behind.
    connection = sqlite3.connect(tmp_path / "store.db")
    connection.execute("DROP TABLE search_bigram_fts")
    connection.execute(f"DROP TABLE {SEARCH_BIGRAM_MAP_TABLE}")
    connection.execute(f"DROP TABLE {SEARCH_BIGRAM_QUEUE_TABLE}")
    connection.execute("DELETE FROM search_index_meta WHERE source=?", (SEARCH_BIGRAM_SOURCE,))
    connection.commit()
    connection.close()

    reopened = await reopen(tmp_path)
    assert await reopened.bigram_queue_size() == len(CORPUS)
    assert await reopened.search_min_chars() == SEARCH_MIN_CHARS
    page = await reopened.search_messages("检索", 5)
    assert page["degraded"] is True and page["degraded_reason"] == "short_query"

    await reopened.drain_bigram()
    assert await reopened.search_min_chars() == SEARCH_BIGRAM_MIN_CHARS
    assert (await reopened.search_messages("检索", 5))["degraded"] is False

    # A second open neither re-enqueues nor wipes what the worker built.
    await reopened.close()
    again = await reopen(tmp_path)
    assert await again.bigram_queue_size() == 0
    assert await again.search_min_chars() == SEARCH_BIGRAM_MIN_CHARS
    assert (await again.search_messages("检索", 5))["items"]
    await again.close()


# ------------------------------------------------------------------ the gate
async def test_the_ready_gate_falls_back_to_like_while_the_queue_is_dirty(tmp_path) -> None:
    store = await make_store(tmp_path)
    await seed(store)
    assert await store.search_min_chars() == SEARCH_BIGRAM_MIN_CHARS

    await add_message(store, "msg_late", "检索 刚写入的一条")
    assert await store.search_min_chars() == SEARCH_MIN_CHARS
    page = await store.search_messages("检索", 50)
    assert page["degraded"] is True and page["degraded_reason"] == "short_query"
    # Slow, but not short: the new row is in the page (LIKE sees it immediately).
    assert "msg_late" in [item["message_id"] for item in page["items"]]

    await store.drain_bigram()
    fast = await store.search_messages("检索", 50)
    assert fast["degraded"] is False
    assert "msg_late" in [item["message_id"] for item in fast["items"]]
    assert set(item["message_id"] for item in fast["items"]) == set(
        item["message_id"] for item in page["items"]
    )
    await store.close()


async def test_a_broken_index_falls_back_instead_of_failing_the_query(tmp_path) -> None:
    """A dropped derived table costs speed, not the answer — and says which.

    Two different reasons on two consecutive queries, on purpose: the first one
    tried the index and raised (`like_fallback`), and the failure permanently
    stops trusting it for this process, so the next one never tries
    (`short_query`, exactly what a build without the table would report).
    """
    store = await make_store(tmp_path)
    await seed(store)
    await store.db.execute("DROP TABLE search_bigram_fts")
    await store.db.commit()
    page = await store.search_messages("检索", 10)
    assert page["degraded"] is True
    assert page["degraded_reason"] == "like_fallback"
    assert page["items"], "a broken derived table must not empty the page"
    # ... and the next query is answered from LIKE without touching it again.
    again = await store.search_messages("检索", 10)
    assert (again["degraded"], again["degraded_reason"]) == (True, "short_query")
    assert [item["message_id"] for item in again["items"]] == [
        item["message_id"] for item in page["items"]
    ]
    # `search_min_chars` follows it down: no index, no 2-character promise.
    assert await store.search_min_chars() == SEARCH_MIN_CHARS
    await store.close()


async def test_min_chars_is_the_live_number_not_the_trigram_floor(tmp_path) -> None:
    store = await make_store(tmp_path)
    # A brand-new database has nothing queued: the bigram index is ready.
    assert await store.search_min_chars() == SEARCH_BIGRAM_MIN_CHARS
    assert SEARCH_BIGRAM_MIN_CHARS == 2
    await store.close()


# --------------------------------------------------------------- reconcile
async def test_repair_restores_a_missing_map_row_by_set_difference(tmp_path) -> None:
    """§3.4: forward ANTI JOIN — the row exists but neither map nor queue has it."""
    store = await make_store(tmp_path)
    await seed(store)
    cursor = await store.db.execute("SELECT rowid FROM parts WHERE id='pt_msg_cn'")
    rowid = (await cursor.fetchone())[0]
    await store.db.execute(f"DELETE FROM {SEARCH_BIGRAM_MAP_TABLE} WHERE part_rowid=?", (rowid,))
    await store.db.commit()

    report = await store.repair_bigram()
    assert report["enqueued"] == 1
    await store.drain_bigram()
    cursor = await store.db.execute(
        f"SELECT 1 FROM {SEARCH_BIGRAM_MAP_TABLE} WHERE part_rowid=?", (rowid,)
    )
    assert await cursor.fetchone() is not None
    await store.close()


async def test_repair_fixes_a_set_difference_that_keeps_the_row_count(tmp_path) -> None:
    """Row counts lie: one missing + one orphan is a `count`-equal, wrong set."""
    store = await make_store(tmp_path)
    await seed(store)
    cursor = await store.db.execute("SELECT rowid FROM parts WHERE id='pt_msg_cn'")
    real = (await cursor.fetchone())[0]
    await store.db.execute(f"DELETE FROM {SEARCH_BIGRAM_MAP_TABLE} WHERE part_rowid=?", (real,))
    await store.db.execute(f"INSERT INTO {SEARCH_BIGRAM_MAP_TABLE}(part_rowid) VALUES(999999)")
    await store.db.commit()
    before = await store._search_rows(f"SELECT COUNT(*) AS n FROM {SEARCH_BIGRAM_MAP_TABLE}", ())

    report = await store.repair_bigram()
    assert report["enqueued"] == 1 and report["orphans"] == 1
    await store.drain_bigram()
    rows = await store._search_rows(
        f"SELECT part_rowid FROM {SEARCH_BIGRAM_MAP_TABLE} ORDER BY part_rowid", ()
    )
    ids = [int(row["part_rowid"]) for row in rows]
    assert 999999 not in ids and real in ids
    assert len(ids) == before[0]["n"], "the count is unchanged on purpose"
    await store.close()


async def test_repair_drops_an_orphan_and_its_index_row(tmp_path) -> None:
    store = await make_store(tmp_path)
    await add_message(store, "msg_1", "孤儿行 检索")
    await store.drain_bigram()
    # A part that stops being indexed behind the worker's back (external write,
    # restored backup): the map row is real, the corpus row is not.
    await store.db.execute("UPDATE parts SET type='tool' WHERE id='pt_msg_1'")
    await store.db.execute(f"DELETE FROM {SEARCH_BIGRAM_QUEUE_TABLE}")
    await store.db.commit()
    seq = await store._bigram_applied_seq()

    report = await store.repair_bigram()
    assert report["orphans"] == 1
    cursor = await store.db.execute("SELECT COUNT(*) FROM search_bigram_fts")
    assert (await cursor.fetchone())[0] == 0
    assert await store._bigram_applied_seq() == seq + 1, "removing a row moves the epoch"
    await store.close()


# -------------------------------------------------------------------- plan
async def test_the_bigram_page_is_an_index_lookup_not_a_table_scan(tmp_path) -> None:
    store = await make_store(tmp_path)
    await add_message(store, "msg_1", "plan check 检索")
    await store.drain_bigram()
    cursor = await store.db.execute(
        "EXPLAIN QUERY PLAN " + SEARCH_MESSAGES_BIGRAM_SQL,
        ('"检索"', None, None, 5, "%检索%"),
    )
    plan = [str(row[3]) for row in await cursor.fetchall()]
    assert "search_bigram_fts" in " | ".join(plan)
    assert "SEARCH p USING INTEGER PRIMARY KEY" in " | ".join(plan), plan
    assert not any(line.startswith("SCAN parts") for line in plan), plan
    await store.close()


# ------------------------------------------------------- 3+ chars untouched
async def test_the_trigram_path_does_not_move(tmp_path) -> None:
    """3+ characters keep the trigram statement, contents and mode (§6.2 #4)."""
    store = await make_store(tmp_path)
    await seed(store)
    cursor = await store.db.execute("SELECT rowid, body FROM search_parts_fts ORDER BY rowid")
    trigram_before = [tuple(row) for row in await cursor.fetchall()]
    cursor = await store.db.execute("SELECT COALESCE(MAX(rowid), 0) FROM search_parts_fts")
    bigram_top_before = (await cursor.fetchone())[0]

    page = await store.search_messages("检索短", 10)
    assert page["degraded"] is False and page["degraded_reason"] is None
    assert page["cursor"] is None or page["cursor"]["mode"] == "fts5"

    cursor = await store.db.execute("SELECT rowid, body FROM search_parts_fts ORDER BY rowid")
    assert [tuple(row) for row in await cursor.fetchall()] == trigram_before
    cursor = await store.db.execute("SELECT COALESCE(MAX(rowid), 0) FROM search_parts_fts")
    assert (await cursor.fetchone())[0] == bigram_top_before
    await store.close()


# ------------------------------------------------------------------ the worker
async def test_the_indexer_task_drains_then_idles(tmp_path) -> None:
    import asyncio

    store = await make_store(tmp_path)
    await add_message(store, "msg_1", "后台任务 检索")
    stop = asyncio.Event()
    task = asyncio.create_task(store.run_bigram_indexer(stop))
    for _ in range(100):
        if await store.bigram_queue_size() == 0:
            break
        await asyncio.sleep(0.01)
    stop.set()
    task.cancel()
    import contextlib

    with contextlib.suppress(BaseException):
        await task
    assert await store.bigram_queue_size() == 0
    assert (await store.search_messages("检索", 5))["degraded"] is False
    await store.close()


async def test_the_indexer_reports_a_batch_that_overruns_its_budget(tmp_path, caplog) -> None:
    """A batch that takes longer than the hard budget is logged, not swallowed.

    The log must also say **which phase** the time went to: a 62.9 ms batch that
    held one 8-character part cannot be explained by the index work (measured:
    ~1 ms), so a message that claims "the part is expensive" sends whoever reads
    it after the wrong bug. The three phases have three different owners — the
    writer connection, our statements, the filesystem.
    """
    store = await make_store(tmp_path)
    await add_message(store, "msg_1", "预算 检索")
    store.bigram_batch_budget_ms = 0.0
    with caplog.at_level("WARNING"):
        await store.drain_bigram()
    assert len(store.bigram_batch_phases_ms) == 1
    wait, work, commit, rows = store.bigram_batch_phases_ms[0]
    assert rows == 1 and min(wait, work, commit) >= 0.0
    assert store.bigram_batch_times_ms[0] >= wait + work + commit - 0.001
    message = " ".join(record.message for record in caplog.records)
    assert "budget" in message
    assert "mostly" in message, message
    assert any(phase in message for phase in ("lock wait", "commit", "statements")), message
    await store.close()


async def test_one_oversized_part_does_not_shrink_the_batch_budget(tmp_path) -> None:
    """The budget is a rate limit for *batches*, not a penalty for one big part.

    A single part larger than the whole character budget always travels alone
    (otherwise it would never be indexed); shrinking the budget because of it
    would slow down every later batch and still not fix that row.
    """
    store = await make_store(tmp_path)
    for index in range(3):
        await store.db.execute(
            "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
            " VALUES(?, ?, 'ses_1', 0, 'text', ?, '{}', 'x')",
            (f"huge{index}", f"msg_huge{index}", "检索" * 3000),
        )
    await store.db.commit()
    store.bigram_batch_budget_ms = 0.0  # every batch "overruns"
    before = store._bigram_char_budget
    assert await store.drain_bigram(max_batches=1) == 1
    assert store._bigram_char_budget == before, "a lone oversized row is not a batch-size problem"
    await store.close()
