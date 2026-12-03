"""Contract §32 — session pinning over the real REST surface.

Two runtimes are exercised on purpose: the in-memory stub (what most service
tests run) and the real `nini_core.SqliteRuntime` (`core_live`), because the
`pinned`/`items` split is decided in SQL as much as in the route.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from live_server import LiveServer
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import PINNED_LIMIT, MemoryRuntime

BASE = datetime(2026, 5, 1, 12, 0, 0, tzinfo=UTC)


def stamp(seconds: float) -> str:
    """Stored-timestamp shape the core writes (microsecond ISO with `+00:00`)."""
    return (BASE + timedelta(seconds=seconds)).isoformat()


async def insert_session(
    runtime: Any,
    session_id: str,
    *,
    updated: float,
    pinned: float | None = None,
) -> None:
    await runtime.store.insert_session(
        {
            "id": session_id,
            "title": session_id,
            "cwd": "/tmp/ws",
            "model": "stub",
            "status": "idle",
            "pinned_at": stamp(pinned) if pinned is not None else None,
            "created_at": stamp(updated),
            "updated_at": stamp(updated),
        }
    )


def ids_of(items: list[dict[str, Any]]) -> list[str]:
    return [item["id"] for item in items]


# --------------------------------------------------------------------- stub runtime
def test_pin_unpin_are_idempotent_and_local(client: TestClient) -> None:
    session = client.post("/api/sessions", json={"title": "pin me"}).json()
    assert session["pinned_at"] is None
    session_id = session["id"]

    first = client.post(f"/api/sessions/{session_id}/pin")
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["ok"] is True
    assert body["session"]["id"] == session_id
    pinned_at = body["session"]["pinned_at"]
    assert pinned_at.endswith("Z")

    # Second POST: same instant, same state, still 200.
    again = client.post(f"/api/sessions/{session_id}/pin")
    assert again.status_code == 200
    assert again.json()["session"]["pinned_at"] == pinned_at

    # Detail and list agree.
    assert client.get(f"/api/sessions/{session_id}").json()["pinned_at"] == pinned_at
    listing = client.get("/api/sessions").json()
    assert ids_of(listing["pinned"]) == [session_id]
    assert listing["items"] == []

    # DELETE twice: both 200, second is a no-op.
    for _ in range(2):
        response = client.delete(f"/api/sessions/{session_id}/pin")
        assert response.status_code == 200, response.text
        assert response.json()["session"]["pinned_at"] is None
    listing = client.get("/api/sessions").json()
    assert listing["pinned"] == []
    assert ids_of(listing["items"]) == [session_id]


def test_pin_unknown_session_is_404_and_only_then(client: TestClient) -> None:
    for method in ("post", "delete"):
        response = getattr(client, method)("/api/sessions/ses_missing/pin")
        assert response.status_code == 404, response.text
        assert response.json()["code"] == "not_found"


def test_stub_pin_persists_across_a_restart(workspace: Path, tmp_path: Path) -> None:
    home = tmp_path / "home"
    db_path = tmp_path / "stub.db"

    def build() -> Any:
        return create_app(
            settings=Settings(home=home, workspace=workspace, e2e="off"),
            runtime=MemoryRuntime(workspace=workspace, db_path=db_path),
        )

    with TestClient(build()) as client:
        client.headers["Authorization"] = f"Bearer {client.app.state.token}"
        session_id = client.post("/api/sessions", json={"title": "durable"}).json()["id"]
        pinned_at = client.post(f"/api/sessions/{session_id}/pin").json()["session"]["pinned_at"]

    with TestClient(build()) as client:
        client.headers["Authorization"] = f"Bearer {client.app.state.token}"
        detail = client.get(f"/api/sessions/{session_id}").json()
        assert detail["pinned_at"] == pinned_at
        assert ids_of(client.get("/api/sessions").json()["pinned"]) == [session_id]


# --------------------------------------------------------------------- core runtime
def test_pinned_block_and_items_split_with_paging(core_live: LiveServer) -> None:
    """2 pinned + 4 plain: pinned excluded from items, paging still exact."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        for index in range(4):
            await insert_session(runtime, f"ses_plain_{index}", updated=index)
        # Pinned older than several plain sessions: pinning must not resurrect
        # them in `items`, and must not disturb the items cursor.
        await insert_session(runtime, "ses_pin_old", updated=1, pinned=100)
        await insert_session(runtime, "ses_pin_new", updated=2, pinned=200)

        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            first = (await api.get("/api/sessions?limit=2")).json()
            assert ids_of(first["pinned"]) == ["ses_pin_new", "ses_pin_old"]
            assert ids_of(first["items"]) == ["ses_plain_3", "ses_plain_2"]
            assert first["has_more"] is True

            pages = [first]
            before = first["next_before"]
            while before:
                page = (await api.get(f"/api/sessions?limit=2&before={before}")).json()
                pages.append(page)
                before = page["next_before"]

            seen = [session_id for page in pages for session_id in ids_of(page["items"])]
            assert seen == ["ses_plain_3", "ses_plain_2", "ses_plain_1", "ses_plain_0"]
            assert len(seen) == len(set(seen)) == 4  # no gaps, no repeats
            assert all(page["pinned"] for page in pages)  # pinned block on every page

            # Pin a plain session through the API: it moves to pinned, items shrink.
            pinned = (await api.post("/api/sessions/ses_plain_0/pin")).json()
            assert pinned["ok"] is True and pinned["session"]["pinned_at"]
            listing = (await api.get("/api/sessions?limit=10")).json()
            assert ids_of(listing["pinned"]) == ["ses_plain_0", "ses_pin_new", "ses_pin_old"]
            assert ids_of(listing["items"]) == ["ses_plain_3", "ses_plain_2", "ses_plain_1"]

            detail = (await api.get("/api/sessions/ses_plain_0")).json()
            assert detail["pinned_at"] == pinned["session"]["pinned_at"]

            # The state change produced exactly one session.updated with the full session.
            events = await runtime.replay(0)
            updates = [
                event
                for event in events
                if event.type == "session.updated"
                and (event.data.get("session") or {}).get("id") == "ses_plain_0"
            ]
            assert len(updates) == 1
            assert updates[0].data["session"]["pinned_at"] == pinned["session"]["pinned_at"]

            # Unpin: back into items, pinned block drops it, no second-order changes.
            unpinned = (await api.delete("/api/sessions/ses_plain_0/pin")).json()
            assert unpinned["session"]["pinned_at"] is None
            listing = (await api.get("/api/sessions?limit=10")).json()
            assert ids_of(listing["pinned"]) == ["ses_pin_new", "ses_pin_old"]
            assert "ses_plain_0" in ids_of(listing["items"])

    asyncio.run(scenario())


def test_more_than_50_pins_keep_the_overflow_in_items(core_live: LiveServer) -> None:
    """55 pinned + 3 plain: `pinned` has 50, items still reaches the other 5."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        for index in range(PINNED_LIMIT + 5):
            await insert_session(
                runtime,
                f"ses_pin_{index:02d}",
                updated=index,
                pinned=index,
            )
        for index in range(3):
            await insert_session(runtime, f"ses_plain_{index}", updated=100 + index)

        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            body = (await api.get("/api/sessions?limit=200")).json()
            pinned_ids = ids_of(body["pinned"])
            assert len(pinned_ids) == PINNED_LIMIT
            assert pinned_ids[0] == f"ses_pin_{PINNED_LIMIT + 4:02d}"  # newest pin first
            assert pinned_ids[-1] == "ses_pin_05"

            item_ids = ids_of(body["items"])
            assert len(item_ids) == 8  # 5 overflow pins + 3 plain
            overflow = {f"ses_pin_{index:02d}" for index in range(5)}
            assert set(item_ids) & overflow == overflow
            assert not set(item_ids) & set(pinned_ids)
            for item in body["items"]:
                if item["id"].startswith("ses_pin_"):
                    assert item["pinned_at"] is not None  # still flagged as pinned
                else:
                    assert item["pinned_at"] is None

    asyncio.run(scenario())


def test_stub_runtime_keeps_overflow_pins_in_items(client: TestClient, app) -> None:
    """The in-memory double applies the same 50-item pin window as sqlite."""
    created = [
        client.post("/api/sessions", json={"title": f"p{index}"}).json()["id"]
        for index in range(PINNED_LIMIT + 5)
    ]
    sessions = app.state.runtime._sessions
    for index, session_id in enumerate(created):
        session = sessions[session_id]
        session.updated_at = datetime(2026, 1, 1, 12, 0, index, tzinfo=UTC)
        session.pinned_at = datetime(2026, 1, 2, 12, 0, index, tzinfo=UTC)

    body = client.get("/api/sessions?limit=200").json()
    assert len(body["pinned"]) == PINNED_LIMIT
    assert len(body["items"]) == 5
    assert all(item["pinned_at"] for item in body["items"])  # overflow still flagged
    assert not set(ids_of(body["items"])) & set(ids_of(body["pinned"]))


def test_capability_and_unsupported_runtime(client: TestClient) -> None:
    assert "sessions.pin" in client.get("/api/info").json()["capabilities"]


class _NoPinRuntime:
    """A v1 runtime double: sessions exist, pin does not (adapter-proxy analogue)."""

    # Present but not callable: feature detection must answer "no".
    pin_session = None
    list_pinned_sessions = None

    def __init__(self, delegate: MemoryRuntime) -> None:
        self._delegate = delegate

    def __getattr__(self, name: str) -> Any:
        return getattr(self._delegate, name)

    async def get_session(self, session_id: str) -> Any:
        return await self._delegate.get_session(session_id)


def test_runtime_without_pin_support_is_501(workspace: Path, tmp_path: Path) -> None:
    delegate = MemoryRuntime(workspace=workspace)
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, e2e="off"),
        runtime=_NoPinRuntime(delegate),
    )
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        session_id = client.post("/api/sessions", json={"title": "x"}).json()["id"]
        response = client.post(f"/api/sessions/{session_id}/pin")
        assert response.status_code == 501
        assert response.json()["code"] == "pin_unsupported"
        assert "sessions.pin" not in client.get("/api/info").json()["capabilities"]


@pytest.mark.parametrize("method", ["post", "delete"])
def test_core_unknown_session_pin_is_404(core_live: LiveServer, method: str) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            response = await getattr(api, method)("/api/sessions/ses_missing/pin")
            assert response.status_code == 404, response.text
            assert response.json()["code"] == "not_found"

    asyncio.run(scenario())
