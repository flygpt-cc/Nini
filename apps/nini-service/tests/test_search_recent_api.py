"""`GET /api/search/recent`: the wire half of the federated search page (T673).

What is asserted here is the *contract*, not the SQL (the store's own tests cover
ordering):

* the page carries the merge key — every hit has a `createdAt` taken from the
  message, and `next` is `{t, messageId}` — so a client can stitch pages from
  several machines without a second ordering;
* paging over HTTP is the same sequence as one bigger page: no repeat, no gap,
  strictly decreasing;
* `degraded` and `partial` are different questions: a short query is `degraded`
  (answered, slowly), a store without `parts` is `partial` (cannot be complete);
* a runtime that cannot serve it answers `404` **and** does not advertise
  `search.recent`, so the two advertisements never disagree;
* `/api/search`'s hit shape stays exactly four keys — this endpoint adds its
  field instead of widening the frozen bm25 page.
"""

from __future__ import annotations

from asyncio import run as asyncio_run
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.search_api import SEARCH_MAX_LIMIT, SEARCH_RECENT_CAPABILITY

SESSION_TIME = "2026-12-01T00:00:00.000000+00:00"
T0 = "2026-12-01T00:00:02.000000+00:00"


@asynccontextmanager
async def core_harness(workspace: Path, home: Path):
    """A real `SqliteRuntime` behind the app (the daemon's own store)."""
    core_api = pytest.importorskip("nini_core.api")
    runtime = core_api.SqliteRuntime(db_path=home / "nini.db", workspace=workspace)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=runtime)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://nini.test",
            headers={"Authorization": f"Bearer {app.state.token}"},
        ) as api:
            yield api, app


async def seed(
    runtime: Any,
    message_id: str,
    text: str,
    created_at: str = T0,
    *,
    session_id: str = "ses_1",
) -> None:
    store = runtime.store
    if await store.get_session(session_id) is None:
        await store.insert_session(
            {
                "id": session_id,
                "title": session_id,
                "created_at": SESSION_TIME,
                "updated_at": SESSION_TIME,
            }
        )
    await store.insert_message(
        {
            "id": message_id,
            "session": session_id,
            "role": "user",
            "content": text,
            "data": {},
            "created_at": created_at,
        }
    )
    await store.upsert_part(
        {
            "id": f"{message_id}_p0",
            "message_id": message_id,
            "session": session_id,
            "idx": 0,
            "type": "text",
            "text": text,
            "created_at": created_at,
        }
    )


def keys(items: list[dict[str, Any]]) -> list[tuple[str, str]]:
    return [(item["createdAt"], item["messageId"]) for item in items]


def test_answer_shape_carries_the_merge_key(tmp_path: Path, workspace: Path) -> None:
    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, _app):
            await seed(_app.state.runtime, "msg_1", "deploy the gateway")
            response = await api.get("/api/search/recent", params={"q": "deploy"})
            assert response.status_code == 200, response.text
            body = response.json()

            assert body["order"] == "recent"
            assert body["hasMore"] is False and body["next"] is None
            assert body["degraded"] is False and "degradedReason" not in body
            assert body["partial"] is False and "partialReason" not in body
            assert isinstance(body["epoch"], str) and body["epoch"].startswith("text:")
            assert isinstance(body["builtUpto"], int)
            hit = body["items"][0]
            assert set(hit) == {"sessionId", "messageId", "snippet", "score", "createdAt"}
            assert hit["createdAt"] == T0
            assert "deploy" in hit["snippet"]

    asyncio_run(scenario())


def test_three_pages_over_http_are_one_ordered_sequence(tmp_path: Path, workspace: Path) -> None:
    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, app):
            runtime = app.state.runtime
            for index in range(45):
                stamp = (
                    T0
                    if index < 21
                    else f"2026-12-01T{1 + index // 60:02d}:{index % 60:02d}:00.000000+00:00"
                )
                await seed(runtime, f"msg_{index:03d}", f"needle body {index}", stamp)

            collected: list[dict[str, Any]] = []
            anchor: dict[str, Any] | None = None
            pages = 0
            while True:
                params: dict[str, Any] = {"q": "needle", "limit": 20}
                if anchor:
                    params["beforeT"] = anchor["t"]
                    params["beforeMessageId"] = anchor["messageId"]
                body = (await api.get("/api/search/recent", params=params)).json()
                pages += 1
                assert body["order"] == "recent"
                collected.extend(body["items"])
                if not body["hasMore"]:
                    assert body["next"] is None
                    break
                assert body["next"] is not None
                anchor = body["next"]
                assert pages < 10, "paging did not terminate"

            assert pages == 3, pages
            assert len(collected) == 45
            assert len(set(keys(collected))) == 45, "a row repeated across pages"
            for previous, current in zip(collected, collected[1:], strict=False):
                assert previous["createdAt"] >= current["createdAt"], (previous, current)
                if previous["createdAt"] == current["createdAt"]:
                    assert previous["messageId"] < current["messageId"], (previous, current)

            one_shot = (
                await api.get(
                    "/api/search/recent", params={"q": "needle", "limit": SEARCH_MAX_LIMIT}
                )
            ).json()
            assert keys(collected[: len(one_shot["items"])]) == keys(one_shot["items"])

    asyncio_run(scenario())


def test_same_millisecond_does_not_repeat_across_pages(tmp_path: Path, workspace: Path) -> None:
    """Two messages in one millisecond, one per page: the anchor is the pair."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, app):
            runtime = app.state.runtime
            await seed(runtime, "msg_b", "same instant deploy", T0)
            await seed(runtime, "msg_a", "same instant deploy", T0)

            first = (await api.get("/api/search/recent", params={"q": "deploy", "limit": 1})).json()
            assert [item["messageId"] for item in first["items"]] == ["msg_a"]
            assert first["next"] == {"t": T0, "messageId": "msg_a"}
            second = (
                await api.get(
                    "/api/search/recent",
                    params={
                        "q": "deploy",
                        "limit": 1,
                        "beforeT": first["next"]["t"],
                        "beforeMessageId": first["next"]["messageId"],
                    },
                )
            ).json()
            assert [item["messageId"] for item in second["items"]] == ["msg_b"]
            assert second["hasMore"] is False

    asyncio_run(scenario())


def test_short_query_pages_through_the_like_path(tmp_path: Path, workspace: Path) -> None:
    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, app):
            runtime = app.state.runtime
            for index in range(5):
                await seed(
                    runtime,
                    f"msg_{index}",
                    f"甲乙丙 {index}",
                    f"2026-12-01T00:10:0{index}.000000+00:00",
                )
            first = (await api.get("/api/search/recent", params={"q": "甲乙", "limit": 2})).json()
            assert first["degraded"] is True
            assert first["degradedReason"] == "short_query"
            assert first["partial"] is False

            ids: list[str] = []
            anchor = None
            for _ in range(5):
                params: dict[str, Any] = {"q": "甲乙", "limit": 2}
                if anchor:
                    params["beforeT"] = anchor["t"]
                    params["beforeMessageId"] = anchor["messageId"]
                body = (await api.get("/api/search/recent", params=params)).json()
                assert body["degradedReason"] == "short_query"
                ids.extend(item["messageId"] for item in body["items"])
                if not body["hasMore"]:
                    break
                anchor = body["next"]
            assert ids == ["msg_4", "msg_3", "msg_2", "msg_1", "msg_0"]

    asyncio_run(scenario())


def test_unavailable_store_answers_partial_not_empty_results(
    tmp_path: Path, workspace: Path
) -> None:
    import aiosqlite

    async def strip_parts() -> None:
        async with core_harness(workspace, tmp_path / "home") as (_api, app):
            pass
        async with aiosqlite.connect(str(tmp_path / "home" / "nini.db")) as db:
            await db.execute("DROP TABLE IF EXISTS parts")
            await db.commit()

    asyncio_run(strip_parts())

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, app):
            assert app.state.runtime.store.search_mode == "unavailable"
            body = (await api.get("/api/search/recent", params={"q": "deploy"})).json()
            assert body["items"] == [] and body["hasMore"] is False
            assert body["partial"] is True and body["partialReason"] == "unavailable"
            # The hard boundary: incomplete is never "degraded".
            assert body["degraded"] is False and "degradedReason" not in body
            # And not advertised either: no corpus, no `search*` bits at all.
            info = (await api.get("/api/info")).json()
            assert info["search"]["available"] is False
            assert not [bit for bit in info["capabilities"] if bit.startswith("search")]

    asyncio_run(scenario())


def test_empty_query_is_400(client: TestClient) -> None:
    for params in ({"q": ""}, {"q": "   "}, {}):
        response = client.get("/api/search/recent", params=params)
        assert response.status_code == 400, response.text
        assert response.json()["code"] == "invalid_query"


def test_an_anchor_without_its_time_is_400(client: TestClient) -> None:
    """`beforeMessageId` alone could only mean "give me page 1 again" — refuse it."""
    response = client.get("/api/search/recent", params={"q": "deploy", "beforeMessageId": "msg_1"})
    assert response.status_code == 400, response.text
    assert response.json()["code"] == "invalid_cursor"


def test_a_non_iso_anchor_is_400(client: TestClient) -> None:
    response = client.get("/api/search/recent", params={"q": "deploy", "beforeT": "yesterday"})
    assert response.status_code == 400, response.text
    assert response.json()["code"] == "invalid_cursor"


def test_route_is_authenticated(app: Any) -> None:
    with TestClient(app) as anonymous:
        assert anonymous.get("/api/search/recent", params={"q": "hello"}).status_code == 401


def test_a_runtime_without_the_method_is_404_and_not_advertised(client: TestClient) -> None:
    """The stub (an adapter-shaped runtime) cannot answer, and says so twice.

    `404` is the same fallback signal as a daemon too old to have the route; the
    `/api/info` bit is absent too, so a client that looked first never gets here.
    """
    response = client.get("/api/search/recent", params={"q": "hello"})
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "unsupported"
    info = client.get("/api/info").json()
    assert SEARCH_RECENT_CAPABILITY not in info["capabilities"]


def test_info_advertises_search_recent_only_with_the_real_runtime(
    tmp_path: Path, workspace: Path
) -> None:
    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, _app):
            await seed(_app.state.runtime, "msg_1", "deploy the gateway")
            info = (await api.get("/api/info")).json()
            assert SEARCH_RECENT_CAPABILITY in info["capabilities"]
            # One spelling of "can I page newest-first": no second vocabulary.
            assert set(info["search"]) == {"available", "mode", "minChars", "maxLimit"}
            # …and the advertised route really answers.
            assert (await api.get("/api/search/recent", params={"q": "deploy"})).status_code == 200

    asyncio_run(scenario())


def test_the_bm25_page_keeps_its_four_keys(tmp_path: Path, workspace: Path) -> None:
    """`/api/search`'s hit shape is frozen; the time page adds its field elsewhere."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, app):
            await seed(app.state.runtime, "msg_1", "deploy the gateway")
            body = (await api.get("/api/search", params={"q": "deploy"})).json()
            assert set(body["items"][0]) == {"sessionId", "messageId", "snippet", "score"}
            assert "createdAt" not in body["items"][0]

    asyncio_run(scenario())
