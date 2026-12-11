"""`GET /api/search/recent`'s store half: newest-first keyset paging (T673).

The whole point of this endpoint is that its **sort key and its paging key are
the same total order** — `(messages.created_at DESC, messages.id ASC)` — so the
assertions here are about that, not about "it returns hits":

* paging a corpus and taking it in one shot give the *same sequence*, not merely
  the same set (the bm25 cursor could not promise this, which is why it is a
  different endpoint);
* two messages inside one millisecond neither repeat nor vanish across a page
  boundary (the P0 the design fixed — the old `pos=rowid` anchor failed it);
* the degraded LIKE page pages on that *same* key, not on `rowid DESC`;
* `unavailable` (no `parts` table) is `partial`, never "no hits".

The store is where these hold or not: the route only renames keys.
"""

from __future__ import annotations

import aiosqlite
import pytest
from nini_core.store import (
    SEARCH_LIMIT_MAX,
    SEARCH_RECENT_LIKE_SQL,
    MemoryStore,
    SqliteStore,
)

pytestmark = pytest.mark.asyncio

T0 = "2026-12-01T00:00:02.000000+00:00"
T_BEFORE = "2026-12-01T00:00:01.000000+00:00"
SESSION = {
    "id": "ses_1",
    "title": "demo",
    "created_at": "2026-12-01T00:00:00.000000+00:00",
    "updated_at": "2026-12-01T00:00:00.000000+00:00",
}


async def make_store(tmp_path) -> SqliteStore:
    store = SqliteStore(tmp_path / "store.db")
    await store.open()
    await store.insert_session(SESSION)
    return store


async def seed(
    store,
    message_id: str,
    text: str,
    created_at: str,
    *,
    session: str = "ses_1",
    part_id: str | None = None,
    idx: int = 0,
    kind: str = "text",
) -> None:
    """One message and one (or more) parts, the shape the engine writes."""
    await store.insert_message(
        {
            "id": message_id,
            "session": session,
            "role": "user",
            "content": text,
            "data": {},
            "created_at": created_at,
        }
    )
    await store.upsert_part(
        {
            "id": part_id or f"{message_id}_p{idx}",
            "message_id": message_id,
            "session": session,
            "idx": idx,
            "type": kind,
            "text": text,
            "created_at": created_at,
        }
    )


async def walk(store, query: str, limit: int, max_pages: int = 50) -> list[dict]:
    """Take every page through the public keyset, in order."""
    items: list[dict] = []
    anchor_t: str | None = None
    anchor_message: str | None = None
    for _ in range(max_pages):
        page = await store.search_recent(
            query, limit, before_t=anchor_t, before_message_id=anchor_message
        )
        items.extend(page["items"])
        if not page["has_more"]:
            return items
        assert page["next"], "has_more without a next key cannot be continued"
        anchor_t, anchor_message = page["next"]["t"], page["next"]["messageId"]
    raise AssertionError("paging did not terminate")


def keys(items: list[dict]) -> list[tuple[str, str]]:
    return [(item["created_at"], item["message_id"]) for item in items]


def assert_strictly_decreasing(items: list[dict]) -> None:
    """`(created_at DESC, message_id ASC)` with no repeats and no backtracking."""
    assert len(items) == len(set(keys(items))), "a row appeared twice"
    for previous, current in zip(items, items[1:], strict=False):
        assert previous["created_at"] >= current["created_at"], (previous, current)
        if previous["created_at"] == current["created_at"]:
            assert previous["message_id"] < current["message_id"], (previous, current)


async def test_three_pages_equal_one_shot_and_nothing_repeats(tmp_path) -> None:
    """S1: 60 messages, 25 of them in one millisecond, `limit=20` → 3 pages.

    25 equals the page size on purpose: a coffee-millisecond group larger than
    a page is exactly what a `rowid`-anchored cursor gets wrong.
    """
    store = await make_store(tmp_path)
    for index in range(60):
        stamp = (
            T0
            if index < 25
            else f"2026-12-01T{10 + index // 60:02d}:{index % 60:02d}:00.000000+00:00"
        )
        await seed(store, f"msg_{index:04d}", f"needle body {index}", stamp)

    paged = await walk(store, "needle", 20)
    assert len(paged) == 60
    assert_strictly_decreasing(paged)
    # The wire clamps `limit` at 50, so the one-shot oracle covers the first 50.
    one_shot = await store.search_recent("needle", SEARCH_LIMIT_MAX)
    assert one_shot["has_more"] is True
    assert keys(paged[: len(one_shot["items"])]) == keys(one_shot["items"])
    await store.close()


async def test_same_millisecond_across_a_page_boundary_is_neither_repeated_nor_lost(
    tmp_path,
) -> None:
    """The design's counter-example 1, kept as a regression test.

    `m1(T0,msg_030)`, `m2(T0,msg_010)`, `m3(T-1,msg_001)`, `limit=2`:
    page 1 must be `[m2, m1]` (id ASC inside the millisecond) and page 2 `[m3]`.
    """
    store = await make_store(tmp_path)
    await seed(store, "msg_030", "deploy one", T0)
    await seed(store, "msg_010", "deploy two", T0)
    await seed(store, "msg_001", "deploy three", T_BEFORE)

    first = await store.search_recent("deploy", 2)
    assert [item["message_id"] for item in first["items"]] == ["msg_010", "msg_030"]
    assert first["has_more"] is True
    assert first["next"] == {"t": T0, "messageId": "msg_030"}

    second = await store.search_recent(
        "deploy", 2, before_t=first["next"]["t"], before_message_id=first["next"]["messageId"]
    )
    assert [item["message_id"] for item in second["items"]] == ["msg_001"]
    assert second["has_more"] is False and second["next"] is None
    await store.close()


async def test_before_t_alone_means_strictly_older(tmp_path) -> None:
    """S3: `beforeT` without `beforeMessageId` skips the rest of that millisecond."""
    store = await make_store(tmp_path)
    await seed(store, "msg_030", "deploy one", T0)
    await seed(store, "msg_010", "deploy two", T0)
    await seed(store, "msg_001", "deploy three", T_BEFORE)

    page = await store.search_recent("deploy", 10, before_t=T0)
    assert [item["message_id"] for item in page["items"]] == ["msg_001"]
    await store.close()


async def test_message_time_wins_and_one_message_is_one_row(tmp_path) -> None:
    """S2: several matching parts → one row, `messages.created_at`, lowest part idx."""
    store = await make_store(tmp_path)
    await seed(store, "msg_multi", "no hit here", T0)
    # Parts written later than the message (streaming append) — the sort key must
    # still be the message's own time, or a message would move between pages
    # depending on which of its parts matched.
    await store.upsert_part(
        {
            "id": "msg_multi_p1",
            "message_id": "msg_multi",
            "session": "ses_1",
            "idx": 1,
            "type": "text",
            "text": "widgit first half",
            "created_at": "2026-12-01T09:00:00.000000+00:00",
        }
    )
    await store.upsert_part(
        {
            "id": "msg_multi_p2",
            "message_id": "msg_multi",
            "session": "ses_1",
            "idx": 2,
            "type": "text",
            "text": "widgit second half",
            "created_at": "2026-12-01T09:30:00.000000+00:00",
        }
    )
    page = await store.search_recent("widgit", 10)
    assert [(item["message_id"], item["created_at"]) for item in page["items"]] == [
        ("msg_multi", T0)
    ]
    # Representative = the lowest `idx`, so the snippet is stable across pages.
    assert page["items"][0]["body"] == "widgit first half"
    await store.close()


async def test_short_query_pages_on_the_same_key_through_like(tmp_path) -> None:
    """S4: a 2-char CJK query is `short_query` *and* still pages by time."""
    store = await make_store(tmp_path)
    for index in range(6):
        await seed(
            store,
            f"msg_s{index}",
            f"甲乙丙 {index}",
            f"2026-12-01T00:10:0{index}.000000+00:00",
        )
    first = await store.search_recent("甲乙", 2)
    assert first["degraded"] is True and first["degraded_reason"] == "short_query"
    assert [item["message_id"] for item in first["items"]] == ["msg_s5", "msg_s4"]
    paged = await walk(store, "甲乙", 2)
    assert [item["message_id"] for item in paged] == [
        "msg_s5",
        "msg_s4",
        "msg_s3",
        "msg_s2",
        "msg_s1",
        "msg_s0",
    ]
    assert_strictly_decreasing(paged)
    await store.close()


async def test_a_short_query_millisecond_does_not_repeat_either(tmp_path) -> None:
    """The LIKE page's anchor is `(created_at, message_id)`, never `rowid DESC`."""
    store = await make_store(tmp_path)
    await seed(store, "msg_b", "甲乙相同", T0, part_id="p_b")
    await seed(store, "msg_a", "甲乙相同", T0, part_id="p_a")
    # A later part rowid must not decide the order inside the millisecond.
    first = await store.search_recent("甲乙", 1)
    assert [item["message_id"] for item in first["items"]] == ["msg_a"]
    second = await store.search_recent(
        "甲乙", 1, before_t=first["next"]["t"], before_message_id=first["next"]["messageId"]
    )
    assert [item["message_id"] for item in second["items"]] == ["msg_b"]
    await store.close()


async def test_unavailable_is_partial_and_not_no_hits(tmp_path) -> None:
    """`unavailable` (no `parts`) must not read as "searched, found nothing"."""
    path = tmp_path / "bare.db"
    store = SqliteStore(path)
    await store.open()
    await store.close()
    # What a hand-built / pre-v1 file looks like: current schema, no `parts`.
    async with aiosqlite.connect(str(path)) as db:
        await db.execute("DROP TABLE IF EXISTS parts")
        await db.commit()

    reopened = SqliteStore(path)
    await reopened.open()
    assert reopened.search_mode == "unavailable"
    page = await reopened.search_recent("deploy", 5)
    assert page["items"] == [] and page["has_more"] is False
    assert page["partial"] is True and page["partial_reason"] == "unavailable"
    # The T673 hard boundary: a genuinely incomplete answer is never `degraded`.
    assert page["degraded"] is False and page["degraded_reason"] is None
    await reopened.close()


async def test_the_page_reports_the_index_mark_it_read(tmp_path) -> None:
    """`epoch` / `built_upto` are the store's own numbers, not a copy."""
    store = await make_store(tmp_path)
    await seed(store, "msg_1", "deploy body", T0)
    await store.close()
    reopened = SqliteStore(tmp_path / "store.db")
    await reopened.open()
    page = await reopened.search_recent("deploy", 5)
    assert page["built_upto"] == await reopened._search_built_upto() > 0
    assert page["epoch"] == await reopened._search_epoch()
    assert page["epoch"].startswith(f"{reopened.search_flavor}:")
    await reopened.close()


async def test_the_message_level_index_exists_and_drives_the_like_page(tmp_path) -> None:
    """§7.1's index: on `messages`, in merge order, and actually used."""
    store = await make_store(tmp_path)
    cursor = await store.db.execute("PRAGMA index_list(messages)")
    names = {str(row[1]) for row in await cursor.fetchall()}
    assert "idx_messages_created" in names

    cursor = await store.db.execute(
        "EXPLAIN QUERY PLAN " + SEARCH_RECENT_LIKE_SQL, ("%甲乙%", None, None, 3)
    )
    plan = " ".join(str(row[3]) for row in await cursor.fetchall())
    assert "idx_messages_created" in plan, plan
    # And the sort key really is `messages.created_at`, not `parts.created_at`:
    # walking `messages` in index order is what makes the page depth-independent.
    assert "SCAN m USING INDEX idx_messages_created" in plan, plan
    await store.close()


async def test_memory_store_pages_the_same_way_as_sqlite(tmp_path) -> None:
    """The double and the real store must agree, or their tests prove different things."""
    memory = MemoryStore()
    await memory.open()
    await memory.insert_session(SESSION)
    for index in range(5):
        stamp = T0 if index < 3 else f"2026-12-01T00:00:0{index}.000000+00:00"
        await seed(memory, f"msg_{index}", f"needle {index}", stamp)

    paged = await walk(memory, "needle", 2)
    assert [item["message_id"] for item in paged] == [
        "msg_4",
        "msg_3",
        "msg_0",
        "msg_1",
        "msg_2",
    ]
    assert_strictly_decreasing(paged)
    await memory.close()
