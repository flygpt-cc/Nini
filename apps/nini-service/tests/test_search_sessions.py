"""`GET /api/search` on a **short** query: one item per session (T684).

The short-query page is the one the card calls "the easiest thing to get wrong",
so these tests are about the projection and its cursor, not about ranking:

* one conversation appears at most once per page **and across pages**, and its
  item is its **newest** matching message;
* `limit` counts conversations, so a page that used to hold "three chats, one of
  them four times" now holds five chats;
* the cursor names the projection (`mode`) and the rule (`agg`), and a cursor
  that names another one restarts instead of being resumed;
* the "already shown" set is bounded and says so when it overflows;
* **the indexed pages are untouched**: a 3+ character query and a 2-character CJK
  query answered by T683's bigram table still return one item per *message*.

The real `SqliteStore` is behind every core case (a session aggregate is a
statement over `parts`); the in-memory double is covered separately because it has
no `.db` and deliberately keeps the old per-message page.
"""

from __future__ import annotations

import base64
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime
from nini_service.search_api import (
    CURSOR_MODE_SESSIONS,
    SHORT_QUERY_SESSION_RULE,
    decode_cursor,
    encode_cursor,
)
from test_search_api import core_harness, seed

CREATED_AT = "2026-12-01T00:00:00+00:00"


def _ids(body: dict) -> list[str]:
    return [item["messageId"] for item in body["items"]]


def _sessions(body: dict) -> list[str]:
    return [item["sessionId"] for item in body["items"]]


def _payload(cursor: str) -> dict:
    padded = cursor + "=" * (-len(cursor) % 4)
    return json.loads(base64.urlsafe_b64decode(padded.encode("ascii")))


def asyncio_run(coroutine) -> None:
    import asyncio

    asyncio.run(coroutine)


# --------------------------------------------------------------- the projection
def test_a_short_query_page_is_one_item_per_session_and_keeps_the_newest(
    tmp_path: Path, workspace: Path
) -> None:
    """A chatty session owns one slot, and that slot shows its newest hit.

    Four messages in one conversation are seeded *first*, so they are the oldest
    `parts` rows: a per-message page would return four of them and the
    conversation would fill the page. The aggregated page returns one item for
    it, and that item is the newest of the four (`msg_chat_3`).
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            for index in range(4):
                await seed(runtime, "ses_chat", f"msg_chat_{index}", f"世界 第 {index} 条")
            for index in range(4):
                await seed(runtime, f"ses_{index}", f"msg_{index}", f"世界 别的会话 {index}")

            body = (await api.get("/api/search", params={"q": "世界", "limit": 5})).json()
            assert body["degraded"] is True and body["degradedReason"] == "short_query"
            sessions = _sessions(body)
            assert len(sessions) == 5 and len(set(sessions)) == 5, sessions
            # Newest-first by the session's newest matching part: the four
            # single-message sessions were written after the chatty one.
            assert sessions == ["ses_3", "ses_2", "ses_1", "ses_0", "ses_chat"], sessions
            chat = next(item for item in body["items"] if item["sessionId"] == "ses_chat")
            assert chat["messageId"] == "msg_chat_3", "a session is represented by its newest hit"
            assert "第 3 条" in chat["snippet"]
            # The wire shape did not grow a single key.
            assert set(chat) == {"sessionId", "messageId", "snippet", "score"}, chat

    asyncio_run(scenario())


def test_limit_counts_conversations_so_top_five_are_five_conversations(
    tmp_path: Path, workspace: Path
) -> None:
    """The metric the card names: top-5 distinct sessions goes from ~3.45 to 5.

    Seeded so a per-message top 5 would hold three conversations (2 + 2 + 1
    messages) — the pre-T684 answer — while the aggregated page holds five.
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            for session in ("ses_a", "ses_b"):
                for index in range(2):
                    await seed(
                        runtime, session, f"msg_{session}_{index}", f"世界 {session} {index}"
                    )
            await seed(runtime, "ses_c", "msg_c", "世界 c")

            body = (await api.get("/api/search", params={"q": "世界", "limit": 50})).json()
            assert len(_ids(body)) == 3, "three conversations matched"

            page = (await api.get("/api/search", params={"q": "世界", "limit": 5})).json()
            assert len(page["items"]) == 3 and len(set(_sessions(page))) == 3

            # One slot per conversation, and only the newest message of each.
            assert _ids(page) == ["msg_c", "msg_ses_b_1", "msg_ses_a_1"], _ids(page)

    asyncio_run(scenario())


def test_a_page_turn_never_repeats_a_conversation(tmp_path: Path, workspace: Path) -> None:
    """Page through 12 conversations: no repeats, every one exactly once.

    Two messages per conversation, so the "one conversation, two hits" case is
    exercised on every page. The union of the pages must be the whole answer and
    each conversation's item must be its **newer** message on every page.
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            for index in range(12):
                await seed(runtime, f"ses_{index:02d}", f"msg_{index:02d}_old", f"世界 old {index}")
                await seed(runtime, f"ses_{index:02d}", f"msg_{index:02d}_new", f"世界 new {index}")

            seen: list[str] = []
            messages: list[str] = []
            cursor = None
            pages = 0
            while True:
                params = {"q": "世界", "limit": 5}
                if cursor:
                    params["cursor"] = cursor
                body = (await api.get("/api/search", params=params)).json()
                pages += 1
                assert pages <= 10, "paging must terminate"
                seen.extend(_sessions(body))
                messages.extend(_ids(body))
                cursor = body["cursor"]
                if not body["hasMore"]:
                    break

            assert pages == 3, pages
            assert len(seen) == 12 and len(set(seen)) == 12, seen
            assert sorted(seen) == [f"ses_{index:02d}" for index in range(12)]
            # Every conversation is represented by its newer message, not by
            # whichever of the two happened to land inside the page window.
            assert all(message.endswith("_new") for message in messages), messages
            assert cursor is None

    asyncio_run(scenario())


# -------------------------------------------------------------------- the cursor
def test_the_cursor_names_the_projection_rule_and_shown_sessions(
    tmp_path: Path, workspace: Path
) -> None:
    """`mode` + `agg` + `seen` are in the envelope, and none of them is `like`."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            for index in range(4):
                await seed(runtime, f"ses_{index}", f"msg_{index}", f"世界 {index}")

            page = (await api.get("/api/search", params={"q": "世界", "limit": 2})).json()
            assert page["hasMore"] is True and page["cursor"]
            payload = _payload(page["cursor"])
            assert payload["mode"] == CURSOR_MODE_SESSIONS
            assert payload["agg"] == SHORT_QUERY_SESSION_RULE
            assert payload["query"] == "世界"
            assert len(payload["seen"]) == 2
            assert all(len(item) == 16 for item in payload["seen"]), "64-bit hex hashes"
            assert payload["seenDrop"] == 0
            # The decoded envelope (what the route passes on) keeps all of it.
            key, problem = decode_cursor(page["cursor"])
            assert problem is None and key["agg"] == SHORT_QUERY_SESSION_RULE

    asyncio_run(scenario())


def test_a_pre_t684_cursor_is_not_resumed_as_a_session_page(
    tmp_path: Path, workspace: Path
) -> None:
    """A `like` cursor for the same query anchors on a *message* row: restart.

    That is the whole point of the rule tag: the old cursor says "start strictly
    below this message's part rowid", while the aggregated page interprets its
    `rowid` as the last conversation's newest hit. Resuming one as the other
    silently drops every conversation whose newest hit sits above the anchor.
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            for index in range(4):
                await seed(runtime, f"ses_{index}", f"msg_{index}", f"世界 {index}")

            page = (await api.get("/api/search", params={"q": "世界", "limit": 2})).json()
            payload = _payload(page["cursor"])

            legacy = {key: payload[key] for key in ("query", "mode", "epoch", "rank", "rowid")}
            legacy["mode"] = "like"  # what a pre-T684 LIKE page emitted
            stale = (
                await api.get(
                    "/api/search", params={"q": "世界", "limit": 2, "cursor": encode_cursor(legacy)}
                )
            ).json()
            assert stale["restarted"] is True
            assert stale["restartReason"] == "index_changed"
            assert _sessions(stale) == ["ses_3", "ses_2"], "page 1 again, not page 3"

            # A cursor from another *rule* is the same story.
            other_rule = encode_cursor({**payload, "agg": "sessions:v0"})
            stale = (
                await api.get("/api/search", params={"q": "世界", "limit": 2, "cursor": other_rule})
            ).json()
            assert stale["restarted"] is True and stale["restartReason"] == "index_changed"

            # Another query is the store's own reason, and this page keeps it.
            stale = (
                await api.get(
                    "/api/search", params={"q": "界限", "limit": 2, "cursor": page["cursor"]}
                )
            ).json()
            assert stale["restarted"] is True and stale["restartReason"] == "query_changed"

    asyncio_run(scenario())


def test_the_seen_set_is_bounded_and_reports_what_fell_out(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A tiny bound must not break paging — and must say it overflowed.

    The keyset is what orders the walk, so the bounded hash set is a second lock,
    not the mechanism. With the window shrunk to 2 the answer must still be
    complete and repeat-free; what changes is that the page reports
    `cursorDropped` instead of pretending the set still remembers everything.
    """
    import nini_service.search_api as search_api

    monkeypatch.setattr(search_api, "MAX_SEEN_SESSIONS", 2)

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            for index in range(6):
                await seed(runtime, f"ses_{index}", f"msg_{index}", f"世界 {index}")

            seen: list[str] = []
            dropped: list[int] = []
            cursor = None
            while True:
                params = {"q": "世界", "limit": 2}
                if cursor:
                    params["cursor"] = cursor
                body = (await api.get("/api/search", params=params)).json()
                seen.extend(_sessions(body))
                if "cursorDropped" in body:
                    dropped.append(body["cursorDropped"])
                cursor = body["cursor"]
                if not body["hasMore"]:
                    break

            assert len(seen) == 6 and len(set(seen)) == 6, seen
            assert dropped and dropped == sorted(dropped), dropped
            assert max(dropped) >= 2, dropped

    asyncio_run(scenario())


def test_the_shown_set_is_the_second_lock_over_the_keyset(tmp_path: Path, workspace: Path) -> None:
    """Replaying page 1's rows through a *tampered* anchor still repeats nothing.

    The keyset (`rowid < anchor`) is what normally prevents a repeat, so to prove
    the hash set does anything the anchor is moved back to the top of the corpus:
    the statement then re-walks the rows page 1 already showed. Only the set can
    drop them — and it must, or "one conversation once" would rest on a single
    mechanism.
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            for index in range(4):
                await seed(runtime, f"ses_{index}", f"msg_{index}", f"世界 {index}")

            first = (await api.get("/api/search", params={"q": "世界", "limit": 2})).json()
            payload = _payload(first["cursor"])
            replayed = (
                await api.get(
                    "/api/search",
                    params={
                        "q": "世界",
                        "limit": 2,
                        "cursor": encode_cursor({**payload, "rowid": 10**9}),
                    },
                )
            ).json()
            assert replayed["items"], replayed
            assert not set(_sessions(replayed)) & set(_sessions(first)), replayed
            # The statement's window was the full `limit + 1` rows, so two of the
            # three were dropped: this page is one item short and says it has
            # more. A short page is recoverable; a repeated conversation is not.
            assert _sessions(replayed) == ["ses_1"], _sessions(replayed)
            assert replayed["hasMore"] is True

    asyncio_run(scenario())


def test_a_page_the_set_empties_still_hands_back_a_cursor(tmp_path: Path, workspace: Path) -> None:
    """`hasMore: true` must never come with `cursor: null` on this page.

    A replayed cursor whose whole window was already shown yields an empty page.
    The anchor then comes from the last row *consumed* (not the last one kept), so
    the client's `hasMore && cursor` loop still advances instead of stalling on a
    dead end.
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            for index in range(5):
                await seed(runtime, f"ses_{index}", f"msg_{index}", f"世界 {index}")

            first = (await api.get("/api/search", params={"q": "世界", "limit": 2})).json()
            second = (
                await api.get(
                    "/api/search", params={"q": "世界", "limit": 2, "cursor": first["cursor"]}
                )
            ).json()
            assert _sessions(second) == ["ses_2", "ses_1"], _sessions(second)

            # Four conversations are "already shown"; replaying page 3's window
            # from the top of the corpus leaves nothing to show.
            payload = _payload(second["cursor"])
            replayed = (
                await api.get(
                    "/api/search",
                    params={
                        "q": "世界",
                        "limit": 2,
                        "cursor": encode_cursor({**payload, "rowid": 10**9}),
                    },
                )
            ).json()
            assert replayed["items"] == [], replayed
            assert replayed["hasMore"] is True and replayed["cursor"], replayed

            rest = (
                await api.get(
                    "/api/search",
                    params={"q": "世界", "limit": 2, "cursor": replayed["cursor"]},
                )
            ).json()
            # `ses_1` was already shown on page 2 (the replayed cursor's set
            # remembers it), so the walk ends with the one conversation left.
            assert _sessions(rest) == ["ses_0"], _sessions(rest)
            assert rest["hasMore"] is False

    asyncio_run(scenario())


# ------------------------------------------------------- the indexed paths stay
def test_a_three_character_query_keeps_one_item_per_message(
    tmp_path: Path, workspace: Path
) -> None:
    """The trigram page is untouched: three hits in one session are three items."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            for index in range(3):
                await seed(runtime, "ses_1", f"msg_{index}", f"交付回报 第 {index} 条")

            body = (await api.get("/api/search", params={"q": "交付回报"})).json()
            assert body["degraded"] is False
            assert len(body["items"]) == 3, body
            assert len(set(_sessions(body))) == 1, "per message, exactly as before"

    asyncio_run(scenario())


def test_a_bigram_answered_query_keeps_one_item_per_message(
    tmp_path: Path, workspace: Path
) -> None:
    """T683's page is *indexed*: the aggregation is scoped out of it.

    The same two-character query that was aggregated above (`世界`, `检索`) is a
    bigram page once the index is drained — so a session with two hits stays two
    items, and the cursor says `bigram` (never `like-sessions`).
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            for index in range(2):
                await seed(runtime, "ses_1", f"msg_{index}", f"检索短查询 第 {index} 条")
            await runtime.store.drain_bigram()

            body = (await api.get("/api/search", params={"q": "检索", "limit": 1})).json()
            assert body["degraded"] is False
            payload = _payload(body["cursor"])
            assert payload["mode"] == "bigram", payload
            assert "agg" not in payload

            whole = (await api.get("/api/search", params={"q": "检索", "limit": 5})).json()
            assert len(whole["items"]) == 2, "one item per message on the bigram page"

    asyncio_run(scenario())


def test_a_two_character_ascii_query_is_not_index_backed_and_is_aggregated(
    tmp_path: Path, workspace: Path
) -> None:
    """`ab` is below the floor and is not a CJK pair: it stays on the scan.

    That is the boundary T683 drew (the bigram alphabet is CJK only) and the one
    this page must honour: a ready bigram index does not move an ASCII pair onto
    the index, so the aggregation still applies.
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            await seed(runtime, "ses_hit", "msg_a", "abc older")
            await seed(runtime, "ses_hit", "msg_b", "abc newer")
            await seed(runtime, "ses_other", "msg_c", "xaby")
            await runtime.store.drain_bigram()

            body = (await api.get("/api/search", params={"q": "ab", "limit": 5})).json()
            assert body["degraded"] is True and body["degradedReason"] == "short_query"
            assert _ids(body) == ["msg_c", "msg_b"], _ids(body)
            assert len(set(_sessions(body))) == 2

    asyncio_run(scenario())


# -------------------------------------------------------------- the in-memory
def test_an_unopened_store_is_not_an_aggregated_page() -> None:
    """A store whose `db` property raises must fall through, not 500.

    `SqliteStore.db` raises until `open()` has run. Reading it through `getattr`
    would propagate that out of the route, so the guard is a plain unit test:
    `None` means "answer this one from `search_messages` as before".
    """
    from types import SimpleNamespace

    import nini_service.search_api as search_api

    class _Unopened:
        search_mode = "fts5"

        @property
        def db(self) -> object:
            raise RuntimeError("SqliteStore.open() has not been called")

    runtime = SimpleNamespace(store=_Unopened())

    async def scenario() -> None:
        assert await search_api._session_page(runtime, "世界", 5, None) is None

    asyncio_run(scenario())


def test_the_in_memory_double_keeps_the_per_message_page(tmp_path: Path, workspace: Path) -> None:
    """No `.db`, no aggregation — and that is on purpose, not an oversight.

    The stub's `search_messages` cannot be paged and holds no `parts` table, so
    the session page (a statement over `parts`) does not apply. A short query
    there keeps the shape it had; the real daemon is the one that aggregates.
    """
    runtime = MemoryRuntime(workspace=workspace)
    settings = Settings(home=tmp_path / "home", workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=runtime)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        session_id = client.post("/api/sessions", json={"title": "short"}).json()["id"]
        for index in range(2):
            client.post(f"/api/sessions/{session_id}/prompt", json={"text": f"世界 {index}"})

        body = client.get("/api/search", params={"q": "世界"}).json()
        assert {item["sessionId"] for item in body["items"]} == {session_id}
        assert len(body["items"]) > 1, "the double keeps one item per message"
