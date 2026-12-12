"""`GET /api/search`: full-text search over the daemon's **own** transcript.

Two runtimes are covered on purpose:

* the real `nini_core` runtime (sqlite + FTS5) — the index, the query plan, the
  character-safe snippet, the 5 k-message latency budget and the LIKE fallback;
* the in-service stub — the wire shape, the `400`, and the bounded fallback for
  a runtime that only speaks the contract's nine methods (the adapter case).

Every assertion about *what a caller can reach* is an isolation assertion: the
route takes `q`/`limit` only, so a second daemon's database is unreachable from
the first one's URL space. The tests prove that by searching two homes.
"""

from __future__ import annotations

import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime
from nini_service.search_api import (
    SEARCH_DEFAULT_LIMIT,
    SEARCH_MAX_LIMIT,
    SNIPPET_AFTER,
    SNIPPET_BEFORE,
    decode_cursor,
    encode_cursor,
    snippet,
)

CREATED_AT = "2026-12-01T00:00:00+00:00"


# --------------------------------------------------------------------- helpers
@asynccontextmanager
async def core_harness(workspace: Path, home: Path, *, indexer: bool = True):
    """A real `SqliteRuntime` behind the app, in one event loop with the test.

    `indexer=False` keeps the background bigram indexer (T683) from starting, so
    a test that asserts the **LIKE** answer for a 2-char CJK query cannot race
    the worker that would move the same query onto the index. Tests about the
    bigram path either drain explicitly (`await runtime.store.drain_bigram()`)
    or leave the indexer on and wait for the queue to empty.
    """
    core_api = pytest.importorskip("nini_core.api")
    runtime = core_api.SqliteRuntime(db_path=home / "nini.db", workspace=workspace)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=runtime)
    app.state.background_search_indexer = indexer
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://nini.test",
            headers={"Authorization": f"Bearer {app.state.token}"},
        ) as api:
            yield api, runtime


async def seed(
    runtime: Any,
    session_id: str,
    message_id: str,
    text: str,
    *,
    role: str = "user",
    kind: str = "text",
) -> None:
    """One message with one part — the shape the engine writes (content + part)."""
    store = runtime.store
    if await store.get_session(session_id) is None:
        await store.insert_session(
            {
                "id": session_id,
                "title": session_id,
                "created_at": CREATED_AT,
                "updated_at": CREATED_AT,
            }
        )
    await store.insert_message(
        {
            "id": message_id,
            "session": session_id,
            "role": role,
            "content": text,
            "data": {},
            "created_at": CREATED_AT,
        }
    )
    await store.upsert_part(
        {
            "id": f"{message_id}_p0",
            "message_id": message_id,
            "session": session_id,
            "idx": 0,
            "type": kind,
            "text": text,
            "created_at": CREATED_AT,
        }
    )


def _ids(body: dict[str, Any]) -> list[str]:
    return [item["messageId"] for item in body["items"]]


class _ContractOnlyRuntime:
    """A runtime with the nine contract methods and nothing else (adapter case)."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner
        self.workspace = inner.workspace

    def __getattr__(self, name: str) -> Any:
        if name == "search_messages":
            # `getattr(runtime, "search_messages", None)` must see a missing
            # attribute, exactly like a remote agent built before this feature.
            raise AttributeError(name)
        return getattr(self._inner, name)


# ------------------------------------------------------------------ the route
def test_empty_query_is_400(client: TestClient) -> None:
    """No query is a client mistake, not a full-history dump behind a search URL."""
    for params in ({"q": ""}, {"q": "   "}, {}):
        response = client.get("/api/search", params=params)
        assert response.status_code == 400, response.text
        assert response.json()["code"] == "invalid_query"


def test_route_is_authenticated(app: Any) -> None:
    """/api/search sits behind the daemon-wide bearer gate (like every route)."""
    with TestClient(app) as anonymous:
        assert anonymous.get("/api/search", params={"q": "hello"}).status_code == 401
    with TestClient(app) as authorized:
        authorized.headers["Authorization"] = f"Bearer {app.state.token}"
        assert authorized.get("/api/search", params={"q": "hello"}).status_code == 200


def test_answer_shape_is_items_with_camel_case_keys(tmp_path: Path, workspace: Path) -> None:
    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            await seed(runtime, "ses_1", "msg_1", "实现完成，以下是交付回报。")
            body = (await api.get("/api/search", params={"q": "交付回报"})).json()

            assert body["hasMore"] is False
            assert body["degraded"] is False
            assert len(body["items"]) == 1
            hit = body["items"][0]
            assert set(hit) == {"sessionId", "messageId", "snippet", "score"}
            assert hit["sessionId"] == "ses_1"
            assert hit["messageId"] == "msg_1"
            assert "交付回报" in hit["snippet"]
            assert isinstance(hit["score"], float) and hit["score"] > 0

    asyncio_run(scenario())


def test_no_match_is_an_empty_list(tmp_path: Path, workspace: Path) -> None:
    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            await seed(runtime, "ses_1", "msg_1", "hello world")
            body = (await api.get("/api/search", params={"q": "zzzzz"})).json()
            assert body["items"] == [] and body["hasMore"] is False

    asyncio_run(scenario())


def test_reasoning_and_tool_text_are_not_conversation_text(tmp_path: Path, workspace: Path) -> None:
    """Only `text` parts are indexed: a chain-of-thought is not searchable."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            await seed(runtime, "ses_1", "msg_1", "秘密推理过程", kind="reasoning")
            body = (await api.get("/api/search", params={"q": "秘密推理过程"})).json()
            assert body["items"] == []

    asyncio_run(scenario())


def test_limit_is_clamped_not_rejected(tmp_path: Path, workspace: Path) -> None:
    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            for index in range(60):
                await seed(runtime, "ses_1", f"msg_{index:03d}", f"批量消息 第 {index} 条")

            huge = (await api.get("/api/search", params={"q": "批量消息", "limit": 10_000})).json()
            assert len(huge["items"]) == SEARCH_MAX_LIMIT
            assert huge["hasMore"] is True

            small = (await api.get("/api/search", params={"q": "批量消息", "limit": 3})).json()
            assert len(small["items"]) == 3 and small["hasMore"] is True

            for params in ({"limit": 0}, {"limit": -7}):
                one = (await api.get("/api/search", params={"q": "批量消息", **params})).json()
                assert len(one["items"]) == 1, params

            default = (await api.get("/api/search", params={"q": "批量消息"})).json()
            assert len(default["items"]) == SEARCH_DEFAULT_LIMIT

    asyncio_run(scenario())


def test_cjk_hit_uses_a_character_window(tmp_path: Path, workspace: Path) -> None:
    """CJK is matched inside a run of ideographs and cut by characters."""
    body = "前置说明。" * 20 + "部署完成后的验收结论" + "后置说明。" * 20

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            await seed(runtime, "ses_1", "msg_1", body)
            hit = (await api.get("/api/search", params={"q": "部署完成后的验收结论"})).json()[
                "items"
            ][0]
            text = hit["snippet"]
            assert "部署完成后的验收结论" in text
            assert text.startswith("…") and text.endswith("…")
            # Char-based, not byte-based: the window is bounded in characters
            # while its UTF-8 form is three times as long. A byte slice would
            # break a codepoint (and the assertion below would fail).
            assert len(text) <= SNIPPET_BEFORE + len("部署完成后的验收结论") + SNIPPET_AFTER + 2
            assert len(text.encode("utf-8")) > 3 * len(text) // 2

    asyncio_run(scenario())


def test_short_query_degrades_to_like(tmp_path: Path, workspace: Path) -> None:
    """Trigram needs 3 characters; a 2-char CJK query is still answered.

    The bigram indexer is off on purpose: with it running, the same query would
    be index-backed (and not degraded) as soon as the worker drained its queue —
    that path has its own test below. Here the subject is the *fallback*.
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            await seed(runtime, "ses_1", "msg_1", "你好世界，这是测试")
            body = (await api.get("/api/search", params={"q": "世界"})).json()
            assert [item["messageId"] for item in body["items"]] == ["msg_1"]
            assert body["degraded"] is True, "a LIKE answer must say it is not index-backed"
            # T669: not just "degraded" — the client is told *why* it is slow.
            assert body["degradedReason"] == "short_query"

    asyncio_run(scenario())


def test_index_failure_degrades_instead_of_500(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A SQLite build without fts5 must still answer (LIKE), never crash."""
    store_module = pytest.importorskip("nini_core.store")
    monkeypatch.setattr(
        store_module,
        "_search_ddl",
        lambda reasoning: (
            "CREATE VIRTUAL TABLE search_parts_fts USING definitely_not_fts5(body)",
        ),
    )

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            assert runtime.store.search_mode == "like"
            await seed(runtime, "ses_1", "msg_1", "hello world without an index")
            body = (await api.get("/api/search", params={"q": "without an index"})).json()
            assert [item["messageId"] for item in body["items"]] == ["msg_1"]
            assert body["degraded"] is True
            # No fts5 at all is a different story from a short query: the client
            # must be able to tell "no index on this build" apart from "type 3
            # characters".
            assert body["degradedReason"] == "no_fts5"

    asyncio_run(scenario())


def test_two_daemons_never_see_each_other(tmp_path: Path, workspace: Path) -> None:
    """Scope is the runtime's own database; no parameter can widen it."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home-a") as (api_a, runtime_a):
            async with core_harness(workspace, tmp_path / "home-b") as (api_b, runtime_b):
                await seed(runtime_a, "ses_a", "msg_a", "alpha project deploy alpha")
                await seed(runtime_b, "ses_b", "msg_b", "beta project deploy beta")

                a = (await api_a.get("/api/search", params={"q": "project deploy"})).json()
                b = (await api_b.get("/api/search", params={"q": "project deploy"})).json()
                assert _ids(a) == ["msg_a"]
                assert _ids(b) == ["msg_b"]

                # No caller-supplied scope: these parameters do not exist, and
                # FastAPI ignores them rather than following them somewhere.
                widened = await api_a.get(
                    "/api/search",
                    params={
                        "q": "project deploy",
                        "root": str(tmp_path / "home-b"),
                        "db": str(tmp_path / "home-b" / "nini.db"),
                        "session": "ses_b",
                        "home": str(tmp_path / "home-b"),
                    },
                )
                assert _ids(widened.json()) == ["msg_a"]

    asyncio_run(scenario())


def test_query_plan_uses_the_fts_index(tmp_path: Path, workspace: Path) -> None:
    """`EXPLAIN QUERY PLAN` proves the search is an index lookup, not a scan."""
    store_module = pytest.importorskip("nini_core.store")

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (_api, runtime):
            await seed(runtime, "ses_1", "msg_1", "plan assertion deploy")
            db = runtime.store.db
            # T682: the paged statement takes `(phrase, tier pattern, after_tier,
            # after_rank, after_rowid, limit)`; a first page binds no anchor. The
            # keyset condition and the ROW_NUMBER() CTE must not turn the rowid
            # join into a table walk.
            cursor = await db.execute(
                "EXPLAIN QUERY PLAN " + store_module.SEARCH_MESSAGES_SQL,
                ('"plan assertion"', "%plan assertion%", None, None, None, 20),
            )
            plan = [str(row[3]) for row in await cursor.fetchall()]
            joined = " | ".join(plan)
            assert "search_parts_fts" in joined, joined
            # `p` is the parts alias in SEARCH_MESSAGES_SQL: the hit's metadata
            # comes from a rowid lookup, not from a second table walk.
            assert "SEARCH p USING INTEGER PRIMARY KEY" in joined, joined
            assert not any(line.startswith("SCAN parts") for line in plan), joined

            # The degraded statement is the contrast: an unanchored LIKE cannot
            # seek, which is exactly why it is the fallback and not the default.
            cursor = await db.execute(
                "EXPLAIN QUERY PLAN " + store_module.SEARCH_MESSAGES_LIKE_SQL,
                ("%deploy%", None, None, 20),
            )
            like_plan = " | ".join(str(row[3]) for row in await cursor.fetchall())
            assert "SCAN parts" in like_plan, like_plan

    asyncio_run(scenario())


def test_the_paged_statements_never_use_offset(tmp_path: Path, workspace: Path) -> None:
    """Keyset only: an `OFFSET` walk gets slower per page and can repeat rows."""
    store_module = pytest.importorskip("nini_core.store")
    for sql in (store_module.SEARCH_MESSAGES_SQL, store_module.SEARCH_MESSAGES_LIKE_SQL):
        assert "OFFSET" not in sql.upper(), sql


def test_p95_latency_under_200ms_for_5k_messages(tmp_path: Path, workspace: Path) -> None:
    """The documented budget: 5 000 messages, p95 < 200 ms per query."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            store = runtime.store
            await store.insert_session(
                {
                    "id": "ses_bulk",
                    "title": "bulk",
                    "created_at": CREATED_AT,
                    "updated_at": CREATED_AT,
                }
            )
            # Bulk insert through the store's own connection so the seeding cost
            # does not dominate the measurement (the triggers still fire per row,
            # i.e. every message really is indexed).
            messages = [
                (
                    f"msg_bulk_{index:05d}",
                    "ses_bulk",
                    "user",
                    f"bulk message {index}",
                    "{}",
                    CREATED_AT,
                )
                for index in range(5000)
            ]
            parts = [
                (
                    f"msg_bulk_{index:05d}_p0",
                    f"msg_bulk_{index:05d}",
                    "ses_bulk",
                    0,
                    "text",
                    f"会话正文第 {index} 条，其中约四分之一提到部署与回滚验收 index {index}",
                    "{}",
                    CREATED_AT,
                )
                for index in range(5000)
            ]
            await store.db.executemany(
                "INSERT INTO messages(id, session, role, content, data, created_at)"
                " VALUES(?,?,?,?,?,?)",
                messages,
            )
            await store.db.executemany(
                "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
                " VALUES(?,?,?,?,?,?,?,?)",
                parts,
            )
            await store.db.commit()

            queries = ["部署", "回滚验收", "会话正文第 4321 条", "deploy", "index 999", "四分之一"]
            for query in queries[:3]:  # warm the page cache / FTS structures
                await api.get("/api/search", params={"q": query, "limit": 20})

            samples: list[float] = []
            for round_index in range(40):
                query = queries[round_index % len(queries)]
                started = time.perf_counter()
                response = await api.get("/api/search", params={"q": query, "limit": 20})
                samples.append(time.perf_counter() - started)
                assert response.status_code == 200

            samples.sort()
            p95 = samples[max(0, int(round(0.95 * len(samples))) - 1)]
            assert p95 < 0.2, f"p95={p95 * 1000:.1f}ms over {len(samples)} queries"

    asyncio_run(scenario())


# ------------------------------------------------------------------ the stub
def test_stub_runtime_answers_the_same_shape(tmp_path: Path, workspace: Path) -> None:
    """The in-process double (default test runtime) implements the extension."""
    runtime = MemoryRuntime(workspace=workspace)
    settings = Settings(home=tmp_path / "home", workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=runtime)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        session_id = client.post("/api/sessions", json={"title": "search"}).json()["id"]
        client.post(f"/api/sessions/{session_id}/prompt", json={"text": "stub-search-needle"})

        body = client.get("/api/search", params={"q": "stub-search-needle"}).json()
        assert body["items"], body
        hit = body["items"][0]
        assert hit["sessionId"] == session_id
        assert "stub-search-needle" in hit["snippet"]
        assert body["degraded"] is False


def test_contract_only_runtime_falls_back_to_a_bounded_scan(
    tmp_path: Path, workspace: Path
) -> None:
    """An adapter runtime has no `search_messages`; the route scans, bounded."""
    runtime = _ContractOnlyRuntime(MemoryRuntime(workspace=workspace))
    settings = Settings(home=tmp_path / "home", workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=runtime)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        session_id = client.post("/api/sessions", json={"title": "adapter"}).json()["id"]
        client.post(f"/api/sessions/{session_id}/prompt", json={"text": "adapter-only-needle"})

        body = client.get("/api/search", params={"q": "adapter-only-needle"}).json()
        assert [item["sessionId"] for item in body["items"]], body
        assert body["degraded"] is True, "a contract scan is not index-backed"
        assert body["degradedReason"] == "contract_scan"

        # The scan cannot be continued. A cursor handed to it must not be
        # ignored silently: the client is told this is page 1 again.
        stale = encode_cursor(
            {
                "query": "adapter-only-needle",
                "mode": "memory",
                "epoch": "0:1",
                "rank": 0.0,
                "rowid": 1,
            }
        )
        restarted = client.get(
            "/api/search",
            params={"q": "adapter-only-needle", "cursor": stale},
        ).json()
        assert restarted["restarted"] is True
        assert restarted["restartReason"] == "cursor_unsupported"
        assert restarted["cursor"] is None


# --------------------------------------------------------------- paging (T669)
async def _page_all(
    api: Any, query: str, limit: int, *, cursor: Any = None, max_pages: int = 40
) -> list[dict[str, Any]]:
    """Follow `cursor` until `hasMore` is False, asserting the invariant on the way."""
    seen: list[dict[str, Any]] = []
    while True:
        params: dict[str, Any] = {"q": query, "limit": limit}
        if cursor:
            params["cursor"] = cursor
        body = (await api.get("/api/search", params=params)).json()
        assert "restarted" not in body, body
        assert body["hasMore"] is (body["cursor"] is not None), body
        seen.extend(body["items"])
        cursor = body["cursor"]
        max_pages -= 1
        if not body["hasMore"]:
            return seen
        assert max_pages > 0, "paging did not terminate"


def test_three_pages_cover_the_result_exactly(tmp_path: Path, workspace: Path) -> None:
    """Page 3-of-3 ∪ page 2 ∪ page 1 == one big page — no gap, no duplicate.

    The seeded bodies are *identical* on purpose: that is where bm25 ties, and
    a pager that resumes on `rank` alone drops the rest of a tie group.
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            for index in range(25):
                await seed(runtime, "ses_1", f"msg_{index:03d}", f"批量消息 第 {index} 条")

            whole = (
                await api.get("/api/search", params={"q": "批量消息", "limit": SEARCH_MAX_LIMIT})
            ).json()
            assert whole["hasMore"] is False, "25 hits must fit one maximum-size page"
            expected = _ids(whole)
            assert len(expected) == 25

            paged = await _page_all(api, "批量消息", 10)
            ids = [item["messageId"] for item in paged]
            assert len(ids) == len(set(ids)), f"duplicate across pages: {ids}"
            assert set(ids) == set(expected), (ids, expected)
            # Same *order*, too: keyset paging must reproduce the single-shot
            # ranking, not merely the same set.
            assert ids == expected, (ids, expected)

            # Spelled out as three pages so the count is a fact, not a guess.
            first = (await api.get("/api/search", params={"q": "批量消息", "limit": 10})).json()
            second = (
                await api.get(
                    "/api/search",
                    params={"q": "批量消息", "limit": 10, "cursor": first["cursor"]},
                )
            ).json()
            third = (
                await api.get(
                    "/api/search",
                    params={"q": "批量消息", "limit": 10, "cursor": second["cursor"]},
                )
            ).json()
            assert [len(page["items"]) for page in (first, second, third)] == [10, 10, 5]
            assert [page["hasMore"] for page in (first, second, third)] == [True, True, False]
            union = _ids(first) + _ids(second) + _ids(third)
            assert len(union) == 25 and set(union) == set(expected)

    asyncio_run(scenario())


def test_a_message_with_two_matching_parts_is_never_repeated_across_pages(
    tmp_path: Path, workspace: Path
) -> None:
    """One message, two matching parts: the message appears once, on one page.

    Per-page de-duplication cannot see this: the second part sorts *after* the
    page boundary the first part created. The statement keeps one row per
    message, so a message can never straddle a break.
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            for index in range(6):
                await seed(runtime, "ses_1", f"msg_{index:03d}", f"批量消息 第 {index} 条")
            # `msg_003` gets a second matching text part (a notice appended
            # mid-turn), written straight into `parts` so it lands on a later
            # rowid than everything above.
            await runtime.store.db.execute(
                "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
                " VALUES('msg_003_p1', 'msg_003', 'ses_1', 1, 'text', '批量消息 追记', '{}', ?)",
                (CREATED_AT,),
            )
            await runtime.store.db.commit()

            ids = [item["messageId"] for item in await _page_all(api, "批量消息", 2)]
            assert sorted(ids) == [f"msg_{index:03d}" for index in range(6)], ids
            assert len(ids) == len(set(ids)), ids

    asyncio_run(scenario())


def test_a_new_message_mid_paging_restarts_instead_of_misordering(
    tmp_path: Path, workspace: Path
) -> None:
    """A write mid-paging makes old rank anchors incomparable → page 1 again.

    bm25 scores depend on the whole corpus (IDF, average document length), so
    after an insert every score moves: resuming on the old `(rank, rowid)`
    would silently skip hits. The daemon must say `restarted`, not pretend.
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            for index in range(12):
                await seed(runtime, "ses_1", f"msg_{index:03d}", f"批量消息 第 {index} 条")

            first = (await api.get("/api/search", params={"q": "批量消息", "limit": 5})).json()
            assert first["hasMore"] is True and first["cursor"]

            await seed(runtime, "ses_9", "msg_new", "批量消息 翻页途中新增的一条")

            stale = (
                await api.get(
                    "/api/search",
                    params={"q": "批量消息", "limit": 5, "cursor": first["cursor"]},
                )
            ).json()
            assert stale["restarted"] is True, stale
            assert stale["restartReason"] == "index_changed"
            # Page 1 again — and it must be *exactly* what a fresh call answers,
            # including the row that arrived mid-paging.
            fresh = (await api.get("/api/search", params={"q": "批量消息", "limit": 5})).json()
            assert _ids(stale) == _ids(fresh)
            assert len(stale["items"]) == 5
            assert stale["cursor"] and stale["cursor"] != first["cursor"]

    asyncio_run(scenario())


def test_a_broken_index_query_falls_back_to_like_and_says_so(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A query-time index failure degrades that page instead of 500-ing.

    The DDL path already covers "this build has no fts5"; this is the other
    half — an index that *exists* but cannot answer (a corrupted/malformed
    index image). The page comes from the LIKE scan and names itself
    `like_fallback`, so "slow" is explained rather than mysterious.
    """
    store_module = pytest.importorskip("nini_core.store")
    import sqlite3

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            await seed(runtime, "ses_1", "msg_1", "索引坏了也要能搜 deploy gateway")
            original = store_module.SqliteStore._search_rows

            async def broken(self: Any, sql: str, params: tuple[Any, ...]) -> Any:
                if sql is store_module.SEARCH_MESSAGES_SQL:
                    raise sqlite3.OperationalError("database disk image is malformed")
                return await original(self, sql, params)

            monkeypatch.setattr(store_module.SqliteStore, "_search_rows", broken)
            body = (await api.get("/api/search", params={"q": "deploy"})).json()
            assert [item["messageId"] for item in body["items"]] == ["msg_1"]
            assert body["degraded"] is True
            assert body["degradedReason"] == "like_fallback"
            # No cursor was supplied, so nothing "restarted": a broken index on
            # a first page is a degradation, not a restart.
            assert "restarted" not in body
            # The store stops trusting the index for the rest of the process, so
            # the *next* page of a cursor issued here still resumes.
            assert runtime.store.search_mode == "like"

    asyncio_run(scenario())


def test_a_cursor_from_another_query_restarts(tmp_path: Path, workspace: Path) -> None:
    """A rank belongs to a query; reusing it under another one is not a page."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            for index in range(8):
                await seed(runtime, "ses_1", f"msg_a_{index}", f"部署验收 第 {index} 条")
                await seed(runtime, "ses_2", f"msg_b_{index}", f"回滚演练 第 {index} 条")

            first = (await api.get("/api/search", params={"q": "部署验收", "limit": 3})).json()
            crossed = (
                await api.get(
                    "/api/search",
                    params={"q": "回滚演练", "limit": 3, "cursor": first["cursor"]},
                )
            ).json()
            assert crossed["restarted"] is True, crossed
            assert crossed["restartReason"] == "query_changed"
            fresh = (await api.get("/api/search", params={"q": "回滚演练", "limit": 3})).json()
            assert _ids(crossed) == _ids(fresh)

    asyncio_run(scenario())


def test_an_unreadable_cursor_is_a_restart_not_a_500(tmp_path: Path, workspace: Path) -> None:
    """A truncated/hand-edited cursor: 200 + `restarted`, never an error page."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            for index in range(5):
                await seed(runtime, "ses_1", f"msg_{index:03d}", f"批量消息 第 {index} 条")

            fresh = (await api.get("/api/search", params={"q": "批量消息", "limit": 2})).json()
            for junk in ("not-a-cursor", "eyJ2IjoyfQ", fresh["cursor"][:-6], "é" * 8, "A" * 5000):
                response = await api.get(
                    "/api/search", params={"q": "批量消息", "limit": 2, "cursor": junk}
                )
                assert response.status_code == 200, (junk, response.text)
                body = response.json()
                assert body["restarted"] is True, (junk, body)
                assert body["restartReason"] == "cursor_unreadable", (junk, body)
                assert _ids(body) == _ids(fresh), junk

    asyncio_run(scenario())


def test_an_empty_cursor_is_a_normal_first_page(tmp_path: Path, workspace: Path) -> None:
    """`cursor=""` is not a restart: an absent cursor must leave `restarted` undefined."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            await seed(runtime, "ses_1", "msg_1", "唯一的命中 交付回报")
            for params in ({"cursor": ""}, {"cursor": "   "}, {}):
                body = (await api.get("/api/search", params={"q": "交付回报", **params})).json()
                assert "restarted" not in body, body
                assert "restartReason" not in body, body
                assert body["cursor"] is None and body["hasMore"] is False

    asyncio_run(scenario())


def test_a_short_query_pages_through_the_like_scan(tmp_path: Path, workspace: Path) -> None:
    """Trigram's 3-character floor must not cost paging (T669 #3).

    A two-character CJK query takes the LIKE path — keyset on `parts.rowid`
    descending — and still resumes, still without gaps or repeats. The bigram
    indexer is off so the page cannot move to the index mid-test.

    Since T684 that page is collapsed **per session** (one item per conversation,
    its newest message), so the seed is one message per session: the subject here
    is the keyset, and `set(ids) == set(expected)` plus no repeats is what a
    third page would break if the anchor drifted. The aggregation itself has its
    own tests in `test_search_sessions.py`.
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            for index in range(9):
                await seed(runtime, f"ses_{index}", f"msg_{index:03d}", f"你好世界 第 {index} 条")

            whole = (
                await api.get("/api/search", params={"q": "世界", "limit": SEARCH_MAX_LIMIT})
            ).json()
            assert whole["degraded"] is True and whole["degradedReason"] == "short_query"
            expected = _ids(whole)
            assert len(expected) == 9

            first = (await api.get("/api/search", params={"q": "世界", "limit": 4})).json()
            assert first["hasMore"] is True and first["cursor"]
            second = (
                await api.get(
                    "/api/search", params={"q": "世界", "limit": 4, "cursor": first["cursor"]}
                )
            ).json()
            third = (
                await api.get(
                    "/api/search", params={"q": "世界", "limit": 4, "cursor": second["cursor"]}
                )
            ).json()
            assert third["hasMore"] is False and third["cursor"] is None
            assert third["degraded"] is True and third["degradedReason"] == "short_query"
            ids = _ids(first) + _ids(second) + _ids(third)
            assert len(ids) == 9 and len(set(ids)) == 9, ids
            assert set(ids) == set(expected)

            # The LIKE keyset is `rowid DESC`: newest first, like the first page.
            assert ids == expected, (ids, expected)

    asyncio_run(scenario())


def test_a_two_character_cjk_query_is_answered_by_the_bigram_index(
    tmp_path: Path, workspace: Path
) -> None:
    """T683 on the wire: 2-char CJK goes from `short_query` to an index page.

    Two states of the *same* daemon, separated by one explicit worker run: the
    queue is what decides, which is exactly the readiness gate the design asks
    for (`pending > 0` → LIKE, `pending == 0` → index).
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            for index in range(3):
                await seed(runtime, f"ses_{index}", f"msg_{index:03d}", f"检索短查询 第 {index} 条")

            queued = (await api.get("/api/info")).json()["search"]
            assert queued["minChars"] == pytest.importorskip("nini_core.store").SEARCH_MIN_CHARS
            slow = (await api.get("/api/search", params={"q": "检索"})).json()
            assert slow["degraded"] is True and slow["degradedReason"] == "short_query"
            assert len(slow["items"]) == 3

            await runtime.store.drain_bigram()

            ready = (await api.get("/api/info")).json()["search"]
            assert ready["minChars"] == (
                pytest.importorskip("nini_core.store").SEARCH_BIGRAM_MIN_CHARS
            )
            fast = (await api.get("/api/search", params={"q": "检索"})).json()
            assert "degradedReason" not in fast
            assert fast["degraded"] is False
            assert _ids(fast) and len(_ids(fast)) == 3
            # A real bm25 score, not the LIKE path's constant 0.0.
            assert all(item["score"] > 0 for item in fast["items"]), fast["items"]
            # 3+ characters never route through the bigram table.
            three = (await api.get("/api/search", params={"q": "检索短"})).json()
            assert three["degraded"] is False and _ids(three)

    asyncio_run(scenario())


def test_a_bigram_cursor_is_not_resumed_by_a_like_page(tmp_path: Path, workspace: Path) -> None:
    """The cursor's `mode` is the fence: a page turn across the gate restarts."""
    import base64
    import json as json_module

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home", indexer=False) as (api, runtime):
            for index in range(4):
                await seed(runtime, "ses_1", f"msg_{index:03d}", f"检索短查询 第 {index} 条")
            await runtime.store.drain_bigram()

            first = (await api.get("/api/search", params={"q": "检索", "limit": 2})).json()
            assert first["hasMore"] is True and first["cursor"]
            payload = json_module.loads(
                base64.urlsafe_b64decode(first["cursor"] + "=" * (-len(first["cursor"]) % 4))
            )
            # `bigram` lives in the cursor only — never in /api/info.mode.
            assert payload["mode"] == "bigram"

            # The index can no longer answer (a write queued a row): same query,
            # another answering path → page 1 + a restart, never a splice.
            await seed(runtime, "ses_1", "msg_late", "检索短查询 第 9 条")
            stale = (
                await api.get(
                    "/api/search", params={"q": "检索", "limit": 2, "cursor": first["cursor"]}
                )
            ).json()
            assert stale["restarted"] is True and stale["restartReason"] == "index_changed"
            assert stale["degraded"] is True and stale["degradedReason"] == "short_query"

    asyncio_run(scenario())


def test_the_daemon_drains_its_own_queue(tmp_path: Path, workspace: Path) -> None:
    """The background indexer is what makes the upgrade invisible, so pin it."""
    import asyncio

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            await seed(runtime, "ses_1", "msg_1", "检索短查询 一条")
            for _ in range(200):
                if await runtime.store.bigram_queue_size() == 0:
                    break
                await asyncio.sleep(0.01)
            assert await runtime.store.bigram_queue_size() == 0
            body = (await api.get("/api/search", params={"q": "检索"})).json()
            assert body["degraded"] is False and _ids(body) == ["msg_1"]

    asyncio_run(scenario())


def test_cursor_round_trips_its_own_envelope() -> None:
    """The wire token is opaque base64 but a *self-consistent* envelope."""
    page = {
        "query": "交付回报",
        "mode": "fts5",
        "epoch": "1234:1250",
        "rank": -1.1257016055345257e-06,
        "rowid": 42,
    }
    token = encode_cursor(page)
    assert token and "=" not in token and " " not in token
    decoded, problem = decode_cursor(token)
    assert problem is None
    assert decoded == page, "a float rank must survive the round trip bit-exactly"
    assert decode_cursor("") == (None, None)
    assert decode_cursor(None) == (None, None)
    assert decode_cursor("!!!") == (None, "cursor_unreadable")
    # A payload from a future/older format is not silently accepted.
    assert decode_cursor(encode_cursor({"v": 1, **page})) == (None, "cursor_unreadable")


def test_the_cursor_carries_the_title_tier_through_the_wire() -> None:
    """T682's third sort key survives the envelope, and only as an integer.

    The tier is *optional*: a LIKE/bigram cursor has no such key and must keep
    its old bytes (so `decode_cursor` must not require it). A payload that does
    carry one must carry an int — a float or a bool is a hand-edited cursor, and
    paging on a half-understood anchor is how rows go missing.
    """
    tiered = {
        "query": "交付回报",
        "mode": "fts5",
        "epoch": "text:0:1250:ranker:v2-title",
        "rank": -1.0,
        "rowid": 42,
        "tier": 1,
    }
    decoded, problem = decode_cursor(encode_cursor(tiered))
    assert problem is None and decoded == tiered

    legacy = {key: value for key, value in tiered.items() if key != "tier"}
    assert decode_cursor(encode_cursor(legacy)) == (legacy, None), "old shape still decodes"
    for bad in ("0", 0.5, True, None):
        payload = encode_cursor({**tiered, "tier": bad})
        assert decode_cursor(payload) == (None, "cursor_unreadable"), bad


def test_a_title_hit_leads_the_wire_and_a_pre_tier_cursor_restarts(
    tmp_path: Path, workspace: Path
) -> None:
    """End to end: the tier is the order, and a two-key cursor is not resumed.

    The title-hit session's body matches *less* than the other one's, so before
    the tier it came second; now it leads. Its cursor names the tier it stopped
    in — and a cursor without that key (the pre-T682 shape) restarts with
    `index_changed` rather than being replayed on `(rank, rowid)`.
    """

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            store = runtime.store
            await store.insert_session(
                {
                    "id": "ses_head",
                    "title": "部署验收 计划",
                    "created_at": CREATED_AT,
                    "updated_at": CREATED_AT,
                }
            )
            await seed(runtime, "ses_head", "msg_head", "部署验收")
            await seed(runtime, "ses_body", "msg_body", "部署验收 " * 6)

            body = (await api.get("/api/search", params={"q": "部署验收"})).json()
            assert _ids(body) == ["msg_head", "msg_body"], body

            first = (await api.get("/api/search", params={"q": "部署验收", "limit": 1})).json()
            assert first["hasMore"] is True
            key, problem = decode_cursor(first["cursor"])
            assert problem is None and key["tier"] == 0
            assert key["epoch"].endswith("ranker:v2-title")

            # (a) the second page resumes normally.
            second = (
                await api.get(
                    "/api/search",
                    params={"q": "部署验收", "limit": 1, "cursor": first["cursor"]},
                )
            ).json()
            assert "restarted" not in second and _ids(second) == ["msg_body"]

            # (b) a pre-tier cursor: no tier, and the epoch it was issued with.
            pre_tier = {k: v for k, v in key.items() if k != "tier"}
            pre_tier["epoch"] = key["epoch"].removesuffix(":ranker:v2-title")
            stale = (
                await api.get(
                    "/api/search",
                    params={"q": "部署验收", "limit": 1, "cursor": encode_cursor(pre_tier)},
                )
            ).json()
            assert stale["restarted"] is True, stale
            assert stale["restartReason"] == "index_changed", stale
            fresh = (await api.get("/api/search", params={"q": "部署验收", "limit": 1})).json()
            assert _ids(stale) == _ids(fresh)

    asyncio_run(scenario())


# ----------------------------------------------------------------- the helper
def test_snippet_windows_by_characters() -> None:
    body = "甲" * 100 + "目标词" + "乙" * 100
    text = snippet(body, "目标词")
    assert "目标词" in text
    assert text.startswith("…") and text.endswith("…")
    assert len(text) == SNIPPET_BEFORE + len("目标词") + SNIPPET_AFTER + 2
    # Every character survived the cut: the snippet is valid UTF-8 with exactly
    # as many codepoints as it has characters (a byte slice of CJK would not be).
    assert len(text.encode("utf-8")) == 3 * len(text)


def test_snippet_collapses_newlines_and_falls_back_to_the_head() -> None:
    assert snippet("first line\n\nsecond  line", "second") == "first line second line"
    # A hit the query cannot locate (case-folded away) still yields context
    # instead of an empty string.
    assert snippet("Deploy done", "deploy").startswith("Deploy")


def asyncio_run(coroutine: Any) -> None:
    """Run one harness scenario (`pytest-asyncio` is not used in this suite)."""
    import asyncio

    asyncio.run(coroutine)


# ------------------------------------------------- T670: the `/api/info` bits
def test_info_advertises_the_index_and_its_floor(tmp_path: Path, workspace: Path) -> None:
    """`search` describes the *live* index: fts5, the trigram floor, the clamp.

    The two numbers are asserted against the modules that enforce them (not
    against a literal here), which is what keeps this contract honest when
    either constant moves.
    """
    store_module = pytest.importorskip("nini_core.store")

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            assert runtime.store.search_mode == "fts5"
            body = (await api.get("/api/info")).json()
            # T683: the live floor is the bigram floor. `SEARCH_MIN_CHARS` stays
            # the *trigram* floor and is what an unbuilt/queued index reports.
            assert body["search"] == {
                "available": True,
                "mode": "fts5",
                "minChars": store_module.SEARCH_BIGRAM_MIN_CHARS,
                "maxLimit": SEARCH_MAX_LIMIT,
            }
            assert store_module.SEARCH_BIGRAM_MIN_CHARS < store_module.SEARCH_MIN_CHARS
            caps = body["capabilities"]
            assert {"search", "search.cursor", "search.degraded"} <= set(caps)

    asyncio_run(scenario())


def test_info_reads_the_constants_it_advertises(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Move the constants and `/api/info` moves with them — one source of truth.

    If the route ever re-typed `3`/`50` (or copied them at import time), this
    test turns red and the advertisement is exposed as a second truth.
    """
    store_module = pytest.importorskip("nini_core.store")
    import nini_service.search_api as search_api_module

    # The ready path answers with the bigram floor; patch *that* constant (and
    # the fallback), so a re-typed literal here would show up.
    monkeypatch.setattr(store_module, "SEARCH_BIGRAM_MIN_CHARS", 7)
    monkeypatch.setattr(store_module, "SEARCH_MIN_CHARS", 9)
    monkeypatch.setattr(search_api_module, "SEARCH_MAX_LIMIT", 33)

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, _runtime):
            body = (await api.get("/api/info")).json()
            assert body["search"]["minChars"] == 7
            assert body["search"]["maxLimit"] == 33

    asyncio_run(scenario())


def test_info_reports_like_when_the_index_cannot_be_built(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No fts5 (or no trigram): the daemon says `like`, and says it can degrade."""
    monkeypatch.setattr(
        "nini_core.store._search_ddl",
        lambda reasoning: ("CREATE VIRTUAL TABLE search_parts_fts USING not_a_module(body)",),
    )

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            assert runtime.store.search_mode == "like"
            body = (await api.get("/api/info")).json()
            assert body["search"]["available"] is True
            assert body["search"]["mode"] == "like"
            caps = body["capabilities"]
            # The LIKE path still pages (keyset on `parts.rowid`), so cursor is
            # advertised; every page is degraded, so is `search.degraded`.
            assert {"search", "search.cursor", "search.degraded"} <= set(caps)

    asyncio_run(scenario())


def test_info_reports_no_search_when_there_is_no_corpus(tmp_path: Path, workspace: Path) -> None:
    """A database without `parts` has nothing to search — and says so."""
    store_module = pytest.importorskip("nini_core.store")
    db_path = tmp_path / "home" / "nini.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)

    async def strip_parts() -> None:
        store = store_module.SqliteStore(db_path)
        await store.open()
        await store.close()
        # What a hand-built / pre-v1 file looks like: schema stamped current,
        # no `parts` table (`search_mode` becomes `unavailable` on the next open).
        import aiosqlite

        async with aiosqlite.connect(str(db_path)) as db:
            await db.execute("DROP TABLE IF EXISTS parts")
            await db.commit()

    asyncio_run(strip_parts())

    async def scenario() -> None:
        core_api = pytest.importorskip("nini_core.api")
        runtime = core_api.SqliteRuntime(db_path=db_path, workspace=workspace)
        settings = Settings(
            home=tmp_path / "home", workspace=workspace, watch_files=False, e2e="off"
        )
        app = create_app(settings=settings, runtime=runtime)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="http://nini.test",
                headers={"Authorization": f"Bearer {app.state.token}"},
            ) as api:
                assert runtime.store.search_mode == "unavailable"
                body = (await api.get("/api/info")).json()
                assert body["search"]["available"] is False
                assert body["search"]["mode"] is None
                caps = body["capabilities"]
                assert not [bit for bit in caps if bit == "search" or bit.startswith("search.")]

    asyncio_run(scenario())


def test_stub_daemon_advertises_search_but_not_cursor_paging(client: TestClient) -> None:
    """The stub answers search from its dicts (2-arg): no cursor, still search.

    An adapter runtime is the same story — `search_messages` without the T669
    `cursor` keyword cannot be paged, so the daemon must not advertise it.
    """
    body = client.get("/api/info").json()
    assert body["search"] == {
        "available": True,
        "mode": "like",
        "minChars": pytest.importorskip("nini_core.store").SEARCH_MIN_CHARS,
        "maxLimit": SEARCH_MAX_LIMIT,
    }
    caps = body["capabilities"]
    assert "search" in caps and "search.degraded" in caps
    assert "search.cursor" not in caps


# ---------------------------------- T673: `search.recent` (route + capability bit)
def test_search_recent_is_not_advertised_by_a_runtime_that_cannot_serve_it(
    client: TestClient,
) -> None:
    """The bit follows the *runtime*, not the build.

    The default fixture is an adapter-shaped stub: it answers `search_messages`
    from its dicts but has no newest-first page, so advertising `search.recent`
    would promise a route that answers 404 on this daemon.
    """
    from nini_service.search_api import SEARCH_RECENT_CAPABILITY

    assert SEARCH_RECENT_CAPABILITY == "search.recent"
    body = client.get("/api/info").json()
    assert SEARCH_RECENT_CAPABILITY not in body["capabilities"]
    # And no second spelling of the same question sneaks into the object.
    assert "orders" not in body["search"]
    assert set(body["search"]) == {"available", "mode", "minChars", "maxLimit"}


def test_search_recent_lights_up_only_when_both_gates_are_open(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Two gates: the route must exist (T673 flipped it) *and* the runtime serve it.

    T673 ships both gates open, so this drives each one closed in turn instead of
    relying on the old pre-flip default — otherwise flipping the flag would
    quietly turn a two-gate test into a one-gate one.
    """
    import nini_service.search_api as search_api_module
    from nini_service.search_api import search_capabilities

    class Paged:
        async def search_messages(self, query: str, limit: int = 20, *, cursor=None):
            return {}

    runtime = Paged()
    base = ["search", "search.cursor", "search.degraded"]
    assert search_api_module.SEARCH_RECENT_ROUTE_READY is True
    # Route ready, runtime cannot serve it → no bit.
    assert search_capabilities(runtime) == base

    # A runtime method alone is not enough: close the route gate again.
    runtime.search_recent = lambda: None
    monkeypatch.setattr(search_api_module, "SEARCH_RECENT_ROUTE_READY", False)
    assert search_capabilities(runtime) == base

    # Both gates open = the bit (which is what a real sqlite daemon gets).
    monkeypatch.setattr(search_api_module, "SEARCH_RECENT_ROUTE_READY", True)
    assert search_capabilities(runtime) == [*base, "search.recent"]
