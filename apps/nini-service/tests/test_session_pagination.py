"""Session-list keyset paging (`GET /api/sessions?limit=&before=`).

The sidebar lists sessions newest-first and pulls older pages only when the user
scrolls, so the REST contract has to answer three questions exactly: *which*
slice, *is there more*, and *where does the next page resume*. These run against
the real `nini_core.SqliteRuntime` (a temp sqlite file, not a mock) because the
whole point is the `WHERE (updated_at, id)` comparison in SQL: a fake that
re-sorts in Python would not catch a broken cursor.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from nini_service.paging import (
    InvalidCursor,
    decode_before,
    decode_session_cursor,
    encode_session_cursor,
)

BASE = datetime(2026, 1, 1, 12, 0, 0, tzinfo=UTC)


def stamp(seconds: float) -> str:
    """Stored-timestamp shape the core writes: microsecond ISO with `+00:00`."""
    return (BASE + timedelta(seconds=seconds)).isoformat()


async def seed_sqlite(runtime: Any, count: int, *, step: float = 1.0) -> list[str]:
    """Insert `count` sessions newest-last; returns ids in **listing** order.

    Written through the store so timestamps are deterministic — driving 75 real
    turns through the stub agent would test the echo, not the cursor.
    """
    ids: list[str] = []
    for index in range(count):
        session_id = f"ses_{index:04d}"
        rows = {
            "id": session_id,
            "title": f"s{index}",
            "cwd": "/tmp/ws",
            "model": "stub",
            "status": "idle",
            "created_at": stamp(index * step),
            "updated_at": stamp(index * step),
        }
        await runtime.store.insert_session(rows)
        ids.append(session_id)
    return list(reversed(ids))


def ids_of(body: dict[str, Any]) -> list[str]:
    return [item["id"] for item in body["items"]]


async def walk(api: httpx.AsyncClient, *, limit: int) -> list[dict[str, Any]]:
    """Every page until `has_more` is False; returns the raw page bodies."""
    pages: list[dict[str, Any]] = []
    before: str | None = None
    for _ in range(100):  # hard stop: a cursor loop must fail, not hang the suite
        query = f"/api/sessions?limit={limit}"
        if before is not None:
            query += f"&before={before}"
        response = await api.get(query)
        assert response.status_code == 200, response.text
        page = response.json()
        pages.append(page)
        if not page["has_more"]:
            assert page["next_before"] is None
            return pages
        assert isinstance(page["next_before"], str) and page["next_before"]
        before = page["next_before"]
    raise AssertionError("paging never terminated")


# --------------------------------------------------------------------- protocol
def test_cursor_round_trip_is_opaque() -> None:
    token = encode_session_cursor("2026-12-03T04:46:14.732233+00:00", "ses_abc")
    assert "|" not in token and "2026" not in token  # not readable at a glance
    assert decode_session_cursor(token) == ("2026-12-03T04:46:14.732233+00:00", "ses_abc")


@pytest.mark.parametrize(
    "token",
    [
        "",
        "not-a-cursor",
        "!!!",
        encode_session_cursor("2026-12-03T04:46:14.732233+00:00", "ses_a")[:-8],
        "MjAyNi0xMi0wM1QwNDo0NjoxNC43MzIyMzMrMDA6MDB8",  # payload without an id
        "bm90LWEtdGltZXN0YW1wfHNlc19h",  # "not-a-timestamp|ses_a"
    ],
)
def test_decode_rejects_anything_it_did_not_mint(token: str) -> None:
    with pytest.raises(InvalidCursor):
        decode_session_cursor(token)


# --------------------------------------------------------------------- paging
def test_75_sessions_page_through_without_gaps_or_duplicates(core_live) -> None:
    """75 sessions / limit=30 → 30 + 30 + 15, order equals a single full read."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        expected = await seed_sqlite(runtime, 75)
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            pages = await walk(api, limit=30)
            assert [len(page["items"]) for page in pages] == [30, 30, 15]
            assert [page["has_more"] for page in pages] == [True, True, False]
            seen = [session_id for page in pages for session_id in ids_of(page)]
            assert len(seen) == 75
            assert len(set(seen)) == 75  # no repeats
            assert seen == expected  # no gaps, same order as a full read

            everything = await api.get("/api/sessions?limit=200")
            assert ids_of(everything.json()) == expected

    asyncio.run(scenario())


def test_shared_timestamps_do_not_skip_or_repeat(core_live) -> None:
    """Ties on `updated_at` are broken by id; page size 4 splits 5-row tiers."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        # 6 timestamp tiers × 4 sessions, all sharing each tier's timestamp.
        placements: list[tuple[str, str]] = []
        for tier in range(6):
            for slot in range(4):
                session_id = f"ses_t{tier}_{slot}"
                rows = {
                    "id": session_id,
                    "title": session_id,
                    "cwd": "/tmp/ws",
                    "model": "stub",
                    "status": "idle",
                    "created_at": stamp(tier),
                    "updated_at": stamp(tier),  # identical inside a tier
                }
                await runtime.store.insert_session(rows)
                placements.append((stamp(tier), session_id))
        # Total order: timestamp DESC, then id DESC.
        expected = [session_id for _, session_id in sorted(placements, reverse=True)]

        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            pages = await walk(api, limit=3)
            seen = [session_id for page in pages for session_id in ids_of(page)]
            assert len(seen) == 24
            assert len(set(seen)) == 24
            assert seen == expected
            # Page size 3 splits 4-row tiers, so at least one boundary lands
            # between rows that share a timestamp — the case a timestamp-only
            # cursor gets wrong (either skipping or repeating a session).
            assert any(
                pages[index]["items"][-1]["updated_at"]
                == pages[index + 1]["items"][0]["updated_at"]
                for index in range(len(pages) - 1)
            )

    asyncio.run(scenario())


def test_session_created_mid_paging_shows_up_only_on_page_one(core_live) -> None:
    """A new session is newer than the cursor, so it must not leak into page 2."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        expected = await seed_sqlite(runtime, 40)
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            first = (await api.get("/api/sessions?limit=10")).json()
            assert first["has_more"] is True
            first_ids = ids_of(first)

            # Someone creates a session while the user is still on page 1.
            await runtime.store.insert_session(
                {
                    "id": "ses_brand_new",
                    "title": "new",
                    "cwd": "/tmp/ws",
                    "model": "stub",
                    "status": "idle",
                    "created_at": stamp(10_000),
                    "updated_at": stamp(10_000),
                }
            )
            second = (await api.get(f"/api/sessions?limit=10&before={first['next_before']}")).json()
            second_ids = ids_of(second)

            assert not set(first_ids) & set(second_ids)  # no repeat
            assert "ses_brand_new" not in second_ids  # not on a later page
            assert second_ids == expected[10:20]  # gap-free continuation

            refreshed = (await api.get("/api/sessions?limit=10")).json()
            assert ids_of(refreshed)[0] == "ses_brand_new"  # only at the head

    asyncio.run(scenario())


# --------------------------------------------------------------------- edges
def test_bad_cursor_is_400(core_live) -> None:
    async def scenario() -> None:
        await seed_sqlite(core_live.app.state.runtime, 3)
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            # Note: a bare ISO timestamp is *not* in this list — it is the legacy
            # form a shipped client sends, handled by test_legacy_* below.
            for token in ("garbage", "%%%", "2026-13-45T99:99:99Z", "2026-01-01"):
                response = await api.get(f"/api/sessions?before={token}")
                assert response.status_code == 400, (token, response.text)
                assert response.json()["code"] == "invalid_cursor"

    asyncio.run(scenario())


# --------------------------------------------------------------------- legacy
# Pre-cursor Web/Mobile builds send `?before=<last item's updated_at>` (the
# millisecond-truncated wire value, e.g. `2026-01-01T12:00:09.000Z`). The old
# service ignored it, so those clients could never load older sessions. The
# server now maps it onto an exclusive instant and still answers with a real
# `next_before` cursor.


def test_legacy_iso_cursor_returns_the_next_page(core_live) -> None:
    """`before=<updated_at>` walks forward instead of replaying page one."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        expected = await seed_sqlite(runtime, 45)
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            first = (await api.get("/api/sessions?limit=10")).json()
            assert ids_of(first) == expected[:10]

            # Exactly what apps/web/src/store/useStore.ts sends today.
            legacy = first["items"][-1]["updated_at"]
            assert legacy.endswith("Z") and "." in legacy  # wire form: ms + Z
            second = (await api.get(f"/api/sessions?limit=10&before={legacy}")).json()
            assert ids_of(second) == expected[10:20]
            assert not set(ids_of(first)) & set(ids_of(second))  # no repeat
            assert second["has_more"] is True
            # The response hands back a cursor in the new format…
            assert second["next_before"] and "|" not in second["next_before"]
            assert decode_before(second["next_before"]) is not None

    asyncio.run(scenario())


def test_legacy_cursor_accepts_every_old_timestamp_shape(core_live) -> None:
    """Z / +00:00 / microseconds / no fraction — all the shapes clients can send."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        expected = await seed_sqlite(runtime, 12)
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            page = (await api.get("/api/sessions?limit=6")).json()
            assert ids_of(page) == expected[:6]
            cursor_ts = page["items"][-1]["updated_at"]  # 2026-01-01T12:00:06.000Z
            forms = {
                "web/mobile wire form": cursor_ts,
                "offset instead of Z": cursor_ts.replace("Z", "+00:00"),
                "no fractional part": cursor_ts.replace(".000Z", "Z"),
                "microseconds": cursor_ts.replace(".000Z", ".000000+00:00"),
            }
            for label, form in forms.items():
                follow = (
                    await api.get("/api/sessions", params={"limit": 6, "before": form})
                ).json()
                assert ids_of(follow) == expected[6:], (label, form)

    asyncio.run(scenario())


def test_legacy_then_next_before_matches_a_pure_cursor_walk(core_live) -> None:
    """First page via the legacy timestamp, the rest via `next_before`."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        expected = await seed_sqlite(runtime, 40)
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            pure: list[str] = []
            before = None
            while True:
                query = "/api/sessions?limit=7" + (f"&before={before}" if before else "")
                body = (await api.get(query)).json()
                pure += ids_of(body)
                if not body["has_more"]:
                    break
                before = body["next_before"]
            assert pure == expected

            # Legacy entry point, then the exact cursor for everything after.
            page_one = (await api.get("/api/sessions?limit=7")).json()
            walked = ids_of(page_one)
            before = page_one["items"][-1]["updated_at"]  # legacy form
            while before:
                query = f"/api/sessions?limit=7&before={before}"
                body = (await api.get(query)).json()
                walked += ids_of(body)
                before = body["next_before"] if body["has_more"] else None
            assert walked == pure  # same sessions, same order, no duplicates

    asyncio.run(scenario())


def test_legacy_cursor_skips_the_millisecond_it_names(core_live) -> None:
    """Documented loss: rows in the cursor's own millisecond are skipped.

    The wire timestamp has no sub-millisecond precision and no id, so the server
    cannot tell whether a row written in that same millisecond was already on the
    previous page. It excludes the whole instant: a skip of at most "sessions
    written in one millisecond", never a duplicate (a duplicate would corrupt the
    client's list, a skip only hides a row the client can find by refreshing).
    """

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        base = BASE + timedelta(seconds=100)
        # `ses_ms_a` / `ses_ms_b` are 800 µs apart: the wire (millisecond)
        # timestamp cannot tell them apart.
        rows = [
            ("ses_far_old", base - timedelta(seconds=5)),
            ("ses_old", base - timedelta(seconds=1)),
            ("ses_ms_a", base + timedelta(microseconds=100)),
            ("ses_ms_b", base + timedelta(microseconds=900)),
            ("ses_new", base + timedelta(seconds=1)),
        ]
        for session_id, at in rows:
            await runtime.store.insert_session(
                {
                    "id": session_id,
                    "title": session_id,
                    "cwd": "/tmp/ws",
                    "model": "stub",
                    "status": "idle",
                    "created_at": at.isoformat(),
                    "updated_at": at.isoformat(),
                }
            )
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            page_one = (await api.get("/api/sessions?limit=2")).json()
            assert ids_of(page_one) == ["ses_new", "ses_ms_b"]
            legacy = page_one["items"][-1]["updated_at"]
            assert legacy == page_one["items"][0]["updated_at"].replace("41.000", "40.000")

            page_two = (await api.get(f"/api/sessions?limit=10&before={legacy}")).json()
            # Nothing repeats: the row at that millisecond that page one showed
            # (`ses_ms_b`) is not sent again.
            assert not set(ids_of(page_one)) & set(ids_of(page_two))
            # The documented loss: `ses_ms_a` shares the cursor's millisecond but
            # was NOT on page one, and cannot be placed after it — skipped rather
            # than duplicated (a refresh shows it; a duplicate would corrupt the list).
            assert ids_of(page_two) == ["ses_old", "ses_far_old"]
            assert "ses_ms_a" not in ids_of(page_two)

    asyncio.run(scenario())


def test_legacy_cursor_on_a_v1_runtime_says_unsupported(
    client: TestClient, app, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No silent replay: a runtime that cannot page must not answer page one."""

    class V1Runtime:
        """A runtime as it looked before keyset paging existed (no `page_sessions`)."""

        def __init__(self, inner: Any) -> None:
            self._inner = inner

        def __getattr__(self, name: str) -> Any:
            if name == "page_sessions":
                raise AttributeError(name)
            return getattr(self._inner, name)

    for index in range(3):
        client.post("/api/sessions", json={"title": f"s{index}"})
    monkeypatch.setattr(app.state, "runtime", V1Runtime(app.state.runtime))

    response = client.get("/api/sessions?before=2026-01-01T00:00:00Z")
    assert response.status_code == 501
    assert response.json()["code"] == "paging_unsupported"
    # The first page still works on such a runtime.
    assert client.get("/api/sessions").status_code == 200


@pytest.mark.parametrize("value", ["0", "-1", "abc", "2.5", "1e3"])
def test_session_limit_parser_rejects_bad_values(value: str) -> None:
    # The route-level behaviour is covered below; this pins the parser directly
    # so a future refactor cannot quietly reinstate clamping.
    from nini_service.routes import _sessions_limit

    with pytest.raises(Exception) as caught:
        _sessions_limit(value)
    assert getattr(caught.value, "code", None) == "invalid_limit"


def test_bad_limit_is_400_through_the_route(client: TestClient) -> None:
    for value in ("0", "-1", "abc", "2.5", "1e3"):
        response = client.get(f"/api/sessions?limit={value}")
        assert response.status_code == 400, (value, response.text)
        assert response.json()["code"] == "invalid_limit"


def test_limit_is_clamped_not_rejected(client: TestClient) -> None:
    for index in range(3):
        assert client.post("/api/sessions", json={"title": f"s{index}"}).status_code == 201
    body = client.get("/api/sessions?limit=9999").json()
    assert body["has_more"] is False
    assert len(body["items"]) == 3


def test_limit_is_clamped_at_200_and_pages_on(core_live) -> None:
    """`limit=9999` is clamped to 200 (not rejected), and paging continues."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        expected = await seed_sqlite(runtime, 205)
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            first = (await api.get("/api/sessions?limit=9999")).json()
            assert len(first["items"]) == 200
            assert first["has_more"] is True
            assert ids_of(first) == expected[:200]
            second = (
                await api.get(f"/api/sessions?limit=9999&before={first['next_before']}")
            ).json()
            assert ids_of(second) == expected[200:]
            assert second["has_more"] is False
            assert second["next_before"] is None

    asyncio.run(scenario())


def test_first_page_keeps_the_v1_shape_and_order(client: TestClient, app) -> None:
    """No `before`: `items` is still the newest-first array, plus paging hints."""
    created = [
        client.post("/api/sessions", json={"title": f"s{index}"}).json() for index in range(3)
    ]
    # Pin the timestamps: three sessions created in the same millisecond tie on
    # `updated_at`, and the list order (id DESC) would then differ from creation
    # order — the assertion below is about the wire shape, not about tie-breaks.
    sessions = app.state.runtime._sessions
    for index, session in enumerate(created):
        sessions[session["id"]].updated_at = datetime(2026, 1, 1, 12, 0, index, tzinfo=UTC)
    body = client.get("/api/sessions").json()
    assert set(body) == {"items", "pinned", "has_more", "next_before"}
    assert body["pinned"] == []  # Contract §32: empty pin block, additive field
    assert ids_of(body) == [session["id"] for session in reversed(created)]
    assert body["has_more"] is False
    assert body["next_before"] is None
    assert set(body["items"][0]) == {
        "id",
        "title",
        "cwd",
        "model",
        "status",
        "pinned_at",
        "engine",
        "created_at",
        "updated_at",
        # Contract §28: additive read-only derived field (defaults 0).
        "queue_len",
    }
    assert body["items"][0]["queue_len"] == 0
    assert client.get("/api/sessions?limit=2").json()["items"] == body["items"][:2]


def test_default_page_size_is_30(client: TestClient) -> None:
    for index in range(31):
        assert client.post("/api/sessions", json={"title": f"s{index}"}).status_code == 201
    body = client.get("/api/sessions").json()
    assert len(body["items"]) == 30
    assert body["has_more"] is True
    assert body["next_before"]
    rest = client.get(f"/api/sessions?before={body['next_before']}").json()
    assert len(rest["items"]) == 1
    assert rest["has_more"] is False


def test_stub_runtime_pages_ties_too(client: TestClient, app) -> None:
    """The in-process double must page like the core (same route contract)."""
    sessions = app.state.runtime._sessions
    same = datetime(2026, 2, 2, tzinfo=UTC)
    created: list[str] = []
    for index in range(5):
        session = client.post("/api/sessions", json={"title": f"t{index}"}).json()
        sessions[session["id"]].updated_at = same
        created.append(session["id"])
    expected = sorted(created, reverse=True)  # id DESC inside the tier

    seen: list[str] = []
    before: str | None = None
    for _ in range(10):
        query = "/api/sessions?limit=2"
        if before:
            query += f"&before={before}"
        page = client.get(query).json()
        assert len(page["items"]) == 2 or not page["has_more"]
        seen.extend(ids_of(page))
        if not page["has_more"]:
            break
        before = page["next_before"]
    assert seen == expected
    assert len(set(seen)) == 5
