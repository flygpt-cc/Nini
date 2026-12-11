"""Title tier on the trigram page: the order, its cursor, and who is exempt.

T679 measured a **tier**, not a score offset: a session whose *title* contains
the query sorts ahead of sessions that only match in the body, and bm25 orders
inside each tier. On the 180-query eval set that moved MRR by +0.030 (95% CI
[+0.009, +0.057]) with Recall@5 flat, which is why it is being shipped — and why
the definition is pinned here as a leading sort key, not as `rank + k*tier`.

The invariants this file exists for:

* the tier is **one** definition (`SEARCH_TITLE_TIER_SQL`) and the statement is
  built from it — retyping the CASE in a test would let the two drift;
* paging is exact across **both** dangerous boundaries at once: the tier edge and
  bm25 ties (identical bodies score identically), at limit 1/2/3;
* a cursor that has no `tier` is **restarted**, never resumed on `(rank, rowid)`
  — the tier is the leading key, so a two-key anchor would skip a whole tier;
  the reason is `index_changed`, the same answer a rebuilt index gives;
* the LIKE and bigram pages are **untouched**: same rows in the same order, no
  `tier` in their cursor, and their epoch is byte-identical to the pre-tier one;
* `/api/search/recent` is untouched: time order, and no ranker in its epoch.
"""

from __future__ import annotations

import pytest
import pytest_asyncio
from nini_core.store import (
    SEARCH_BIGRAM_FLAVOR,
    SEARCH_BIGRAM_MIN_CHARS,
    SEARCH_MESSAGES_BIGRAM_SQL,
    SEARCH_MESSAGES_LIKE_SQL,
    SEARCH_MESSAGES_SQL,
    SEARCH_RANKER_TITLE_TIER,
    SEARCH_TITLE_TIER_SQL,
    MemoryStore,
    SqliteStore,
    _search_like_pattern,
    _search_phrase,
    search_bigram_sql,
    search_like_sql,
    search_messages_sql,
)

pytestmark = pytest.mark.asyncio

CREATED_AT = "2026-12-02T00:00:00+00:00"

#: Every store a test opened, so a failing assertion cannot leave an aiosqlite
#: thread behind (the interpreter then hangs in `wait_for_thread_shutdown`).
_OPEN: list[SqliteStore] = []


@pytest_asyncio.fixture(autouse=True)
async def _close_open_stores():
    yield
    while _OPEN:
        await _OPEN.pop().close()


def session_row(session_id: str, title: str, *, updated_at: str = CREATED_AT) -> dict:
    return {"id": session_id, "title": title, "created_at": CREATED_AT, "updated_at": updated_at}


def message_row(message_id: str, session_id: str, *, created_at: str = CREATED_AT) -> dict:
    return {
        "id": message_id,
        "session": session_id,
        "role": "user",
        "content": "",
        "created_at": created_at,
    }


def part_row(part_id: str, message_id: str, session_id: str, text: str) -> dict:
    return {
        "id": part_id,
        "message_id": message_id,
        "session": session_id,
        "idx": 0,
        "type": "text",
        "text": text,
        "created_at": CREATED_AT,
    }


async def make_store(tmp_path) -> SqliteStore:
    store = SqliteStore(tmp_path / "store.db")
    await store.open()
    _OPEN.append(store)
    return store


async def put_message(store: SqliteStore, session_id: str, message_id: str, text: str) -> None:
    """One session + message + text part, the shape the engine writes."""
    if await store.get_session(session_id) is None:
        await store.insert_session(session_row(session_id, "a title that matches nothing"))
    await store.insert_message(message_row(message_id, session_id))
    await store.upsert_part(part_row(f"{message_id}_p0", message_id, session_id, text))


# ------------------------------------------------------------------ the constant
async def test_the_tier_is_defined_once_and_the_statement_is_built_from_it() -> None:
    """One definition, two readers (the builder and this test)."""
    assert SEARCH_TITLE_TIER_SQL in SEARCH_MESSAGES_SQL
    assert search_messages_sql() == SEARCH_MESSAGES_SQL
    # It is a leading sort key, not an arithmetic nudge: the statement orders on
    # it before bm25, and the keyset compares it first as well.
    assert "ORDER BY tier, rank, rowid" in SEARCH_MESSAGES_SQL
    assert "tier > ?3" in SEARCH_MESSAGES_SQL
    assert "rank + " not in SEARCH_MESSAGES_SQL, "a score offset is a different (unmeasured) order"
    # The LIKE and bigram statements never mention a tier: T679 measured the
    # short-query path separately, and T683's index is not reordered by this.
    for sql in (SEARCH_MESSAGES_LIKE_SQL, SEARCH_MESSAGES_BIGRAM_SQL):
        assert SEARCH_TITLE_TIER_SQL not in sql
        assert "title" not in sql.lower()
    assert search_like_sql(False) == SEARCH_MESSAGES_LIKE_SQL
    assert search_bigram_sql(False) == SEARCH_MESSAGES_BIGRAM_SQL


async def test_the_ranker_tag_is_part_of_the_trigram_epoch_only(tmp_path) -> None:
    """A cursor is a position in one ordering, so the ordering names itself."""
    store = await make_store(tmp_path)
    plain = await store._search_epoch()
    ranked = await store._search_epoch(title_tier=True)
    bigram = await store._search_epoch(bigram=True)
    assert ranked == f"{plain}:{SEARCH_RANKER_TITLE_TIER}"
    # The two paths that must not move keep their exact old shape.
    assert SEARCH_RANKER_TITLE_TIER not in plain
    assert SEARCH_RANKER_TITLE_TIER not in bigram
    assert bigram == f"{plain}:{SEARCH_BIGRAM_FLAVOR}:{await store._bigram_applied_seq()}"
    await store.close()


# ------------------------------------------------------------------- the order
async def test_a_title_hit_leads_even_when_the_body_match_scores_better(tmp_path) -> None:
    store = await make_store(tmp_path)
    # `ses_body` repeats the query so its bm25 is far better than `ses_head`'s.
    await store.insert_session(session_row("ses_head", "部署验收 计划"))
    await put_message(store, "ses_head", "msg_head", "部署验收")
    await store.insert_session(session_row("ses_body", "unrelated words"))
    await put_message(store, "ses_body", "msg_body", "部署验收 " * 6)

    page = await store.search_messages("部署验收", 5)
    assert [item["message_id"] for item in page["items"]] == ["msg_head", "msg_body"]
    scores = [item["score"] for item in page["items"]]
    assert scores[0] <= scores[1], "the body hit really does have the better bm25"

    # The cursor says which tier it stopped in, so the next page can resume.
    first = await store.search_messages("部署验收", 1)
    assert first["has_more"] is True
    assert first["cursor"]["tier"] == 0
    assert first["cursor"]["epoch"].endswith(SEARCH_RANKER_TITLE_TIER)
    await store.close()


async def test_paging_is_exact_across_the_tier_edge_and_bm25_ties(tmp_path) -> None:
    """Both dangerous boundaries at once: a tier change *and* identical scores.

    Every body is the same string, so every bm25 value is identical (ties are
    the rule, not the exception); half the sessions carry the query in the title
    (tier 0) and half do not (tier 1). A page walk that forgets either key drops
    or repeats rows — this is the test that would catch it.
    """
    store = await make_store(tmp_path)
    for index in range(4):
        await store.insert_session(session_row(f"ses_t{index}", f"同样的标题 {index} 检索词"))
        await put_message(store, f"ses_t{index}", f"msg_t{index}", "同样的正文 检索词")
    for index in range(4):
        await store.insert_session(session_row(f"ses_b{index}", f"另一个标题 {index}"))
        await put_message(store, f"ses_b{index}", f"msg_b{index}", "同样的正文 检索词")

    whole = await store.search_messages("检索词", 50)
    expected = [item["message_id"] for item in whole["items"]]
    assert len(expected) == 8 and whole["has_more"] is False
    # Tier 0 first: all four title hits, then the four body-only hits.
    assert expected == [f"msg_t{i}" for i in range(4)] + [f"msg_b{i}" for i in range(4)]

    for limit in (1, 2, 3):
        seen: list[str] = []
        cursor = None
        while True:
            page = await store.search_messages("检索词", limit, cursor=cursor)
            assert page["restarted"] is False, "no writes: paging must never restart"
            seen.extend(item["message_id"] for item in page["items"])
            if not page["has_more"]:
                assert page["cursor"] is None
                break
            assert page["cursor"] is not None
            cursor = page["cursor"]
        assert seen == expected, f"limit={limit} must reproduce the single page, in order"
        assert len(seen) == len(set(seen)) == 8
    await store.close()


# ------------------------------------------------------------------ the cursor
async def test_a_cursor_without_a_tier_restarts_instead_of_misplacing_it(tmp_path) -> None:
    """A pre-tier cursor anchors on two keys; the order now has three."""
    store = await make_store(tmp_path)
    for index in range(5):
        await store.insert_session(session_row(f"ses_t{index}", f"发布计划 {index} 部署"))
        await put_message(store, f"ses_t{index}", f"msg_t{index}", "发布计划 部署")
    for index in range(5):
        await put_message(store, f"ses_body{index}", f"msg_b{index}", "发布计划 部署")

    first = await store.search_messages("发布计划", 2)
    assert first["has_more"] is True
    key = first["cursor"]
    assert key["tier"] == 0

    fresh = await store.search_messages("发布计划", 2)

    # (a) the same epoch, but the tier key stripped: the second lock.
    no_tier = {k: v for k, v in key.items() if k != "tier"}
    dropped = await store.search_messages("发布计划", 2, cursor=no_tier)
    assert (dropped["restarted"], dropped["restart_reason"]) == (True, "index_changed")
    assert [i["message_id"] for i in dropped["items"]] == [i["message_id"] for i in fresh["items"]]

    # (b) a cursor issued by the *pre-tier* daemon: its epoch has no ranker tag.
    old_epoch = key["epoch"].removesuffix(f":{SEARCH_RANKER_TITLE_TIER}")
    legacy = {**no_tier, "epoch": old_epoch}
    stale = await store.search_messages("发布计划", 2, cursor=legacy)
    assert (stale["restarted"], stale["restart_reason"]) == (True, "index_changed")
    assert [i["message_id"] for i in stale["items"]] == [i["message_id"] for i in fresh["items"]]

    # A *tiered* cursor resumes normally: this is not "restart everything".
    resumed = await store.search_messages("发布计划", 2, cursor=key)
    assert resumed["restarted"] is False and resumed["items"]
    await store.close()


async def test_a_cursor_tier_must_be_an_integer(tmp_path) -> None:
    """Shape validation: a hand-edited `tier` is unreadable, not coerced."""
    store = await make_store(tmp_path)
    await store.insert_session(session_row("ses_1", "游标校验"))
    for index in range(4):
        await put_message(store, "ses_1", f"msg_{index}", "游标校验 正文")
    first = await store.search_messages("游标校验", 2)
    key = first["cursor"]
    for bad in ("0", 0.5, True):
        page = await store.search_messages("游标校验", 2, cursor={**key, "tier": bad})
        assert (page["restarted"], page["restart_reason"]) == (True, "cursor_unreadable"), bad
    await store.close()


# -------------------------------------------------------------- the exempt paths
async def test_the_bigram_page_keeps_its_rows_order_and_epoch(tmp_path) -> None:
    """T683's 2-char page is not reordered and its cursor gains nothing."""
    store = await make_store(tmp_path)
    await store.insert_session(session_row("ses_t", "检索 标题"))
    await store.insert_message(message_row("msg_t", "ses_t"))
    await store.upsert_part(part_row("p_t", "msg_t", "ses_t", "检索"))
    for index in range(6):
        await put_message(store, "ses_b", f"msg_b{index}", "检索 正文 " + "字" * index)
    await store.drain_bigram()

    needle = "检索"
    assert len(needle) < SEARCH_BIGRAM_MIN_CHARS + 1
    page = await store.search_messages(needle, 50)
    assert page["degraded"] is False
    # Same rows, same order as the statement SQLite actually ran: the untouched
    # bigram statement, executed directly.
    cursor = await store.db.execute(
        search_bigram_sql(store.index_reasoning),
        (_search_phrase(needle), None, None, 51, _search_like_pattern(needle)),
    )
    direct = [row["message_id"] for row in await cursor.fetchall()]
    assert [item["message_id"] for item in page["items"]] == direct

    paged = await store.search_messages(needle, 2)
    if paged["cursor"] is not None:
        assert "tier" not in paged["cursor"], "a bigram cursor must keep its old shape"
        assert SEARCH_RANKER_TITLE_TIER not in paged["cursor"]["epoch"]
        assert paged["cursor"]["epoch"] == await store._search_epoch(bigram=True)
    await store.close()


async def test_the_like_page_keeps_its_rows_order_and_epoch(tmp_path) -> None:
    """A one-character query stays on LIKE: same rows, same order, same epoch."""
    store = await make_store(tmp_path)
    await store.insert_session(session_row("ses_t", "甲 标题"))
    for index in range(5):
        await put_message(store, "ses_t", f"msg_{index}", f"甲 第{index}条")
    page = await store.search_messages("甲", 5)
    assert page["degraded"] is True and page["degraded_reason"] == "short_query"

    direct_cursor = await store.db.execute(
        search_like_sql(store.index_reasoning),
        (_search_like_pattern("甲"), None, None, 6),
    )
    direct = [row["message_id"] for row in await direct_cursor.fetchall()]
    assert [item["message_id"] for item in page["items"]] == direct

    first = await store.search_messages("甲", 2)
    assert first["cursor"] is not None
    assert "tier" not in first["cursor"]
    assert first["cursor"]["epoch"] == await store._search_epoch()
    assert SEARCH_RANKER_TITLE_TIER not in first["cursor"]["epoch"]
    await store.close()


async def test_recent_is_time_ordered_and_has_no_ranker_in_its_epoch(tmp_path) -> None:
    """`/api/search/recent` (T681) must not be reordered by the title tier."""
    store = await make_store(tmp_path)
    await store.insert_session(session_row("ses_head", "发布计划 标题命中"))
    await store.insert_session(session_row("ses_body", "another title"))
    # The title-hit message is *older*; the recent page must still list it second.
    await store.insert_message(
        message_row("msg_old", "ses_head", created_at="2026-12-01T00:00:00+00:00")
    )
    await store.upsert_part(part_row("p_old", "msg_old", "ses_head", "发布计划 正文"))
    await store.insert_message(
        message_row("msg_new", "ses_body", created_at="2026-12-02T00:00:00+00:00")
    )
    await store.upsert_part(part_row("p_new", "msg_new", "ses_body", "发布计划 正文"))

    page = await store.search_recent("发布计划", 5)
    assert [item["message_id"] for item in page["items"]] == ["msg_new", "msg_old"]
    assert page["epoch"] == await store._search_epoch()
    assert SEARCH_RANKER_TITLE_TIER not in page["epoch"]


async def test_the_memory_double_does_not_invent_a_tier(tmp_path) -> None:
    """The double has no index and no titles in its parts: no tier, no ranker."""
    memory = MemoryStore()
    await memory.open()
    await memory.insert_session(session_row("ses_1", "内存 标题"))
    for index in range(3):
        await memory.insert_message(message_row(f"msg_{index}", "ses_1"))
        text = f"内存 正文 第{index}条"
        await memory.upsert_part(part_row(f"p{index}", f"msg_{index}", "ses_1", text))
    page = await memory.search_messages("内存", 1)
    assert page["items"] and page["has_more"] is True
    assert "tier" not in page["cursor"]
    assert SEARCH_RANKER_TITLE_TIER not in page["cursor"]["epoch"]
    await memory.close()
