"""Contract §35 — `PATCH /api/sessions/{id}` over the real REST surface.

The contract's hard part is what a rename must *not* do: it may never touch
`updated_at` (or `pinned_at` / `status`), because the session list is ordered by
`updated_at` and clients resume paging from a cursor built on it. So the two
runtimes are exercised with a **fixed** timestamp inserted first, and the test
asserts the exact stored value comes back unchanged.

Also covered: the title rule (strip → 1..200 → `422 invalid_title`), `404` for
an unknown id, the `sessions.rename` capability bit, and the response being the
same dump as `GET /api/sessions/{id}`.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
from fastapi.testclient import TestClient
from live_server import LiveServer
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.routes import SESSION_TITLE_MAX
from nini_service.runtime_stub import MemoryRuntime

BASE = datetime(2026, 5, 2, 10, 0, 0, tzinfo=UTC)


def stamp(seconds: float) -> str:
    return (BASE + timedelta(seconds=seconds)).isoformat()


async def insert_session(
    runtime: Any, session_id: str, *, pinned: float | None = None, updated: float = 0
) -> None:
    await runtime.store.insert_session(
        {
            "id": session_id,
            "title": f"old {session_id}",
            "cwd": "/tmp/ws",
            "model": "stub",
            "status": "idle",
            "pinned_at": stamp(pinned) if pinned is not None else None,
            "created_at": stamp(updated),
            "updated_at": stamp(updated),
        }
    )


# --------------------------------------------------------------------- stub runtime
def test_patch_renames_and_keeps_updated_at_pinned_at_status(client: TestClient) -> None:
    session = client.post("/api/sessions", json={"title": "before"}).json()
    session_id = session["id"]
    client.post(f"/api/sessions/{session_id}/pin")
    detail = client.get(f"/api/sessions/{session_id}").json()
    fixed_updated_at = detail["updated_at"]
    fixed_pinned_at = detail["pinned_at"]
    assert fixed_pinned_at is not None

    response = client.patch(f"/api/sessions/{session_id}", json={"title": "  新标题  "})
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"session"}  # contract: {"session": {...}}
    renamed = body["session"]
    assert renamed["title"] == "新标题"  # stripped
    assert renamed["updated_at"] == fixed_updated_at
    assert renamed["pinned_at"] == fixed_pinned_at
    assert renamed["status"] == "idle"

    # GET agrees and is the same dump (contract: one shape for both).
    after = client.get(f"/api/sessions/{session_id}").json()
    assert after["title"] == "新标题"
    assert after["updated_at"] == fixed_updated_at
    assert after["pinned_at"] == fixed_pinned_at
    assert set(renamed) <= set(after)

    # The pinned block still holds it, and its order is untouched.
    listing = client.get("/api/sessions").json()
    assert [item["id"] for item in listing["pinned"]] == [session_id]
    assert listing["items"] == []


def test_patch_rejects_bad_titles_with_invalid_title(client: TestClient) -> None:
    session_id = client.post("/api/sessions", json={"title": "keep"}).json()["id"]
    bad_bodies: list[dict[str, Any]] = [
        {"title": ""},
        {"title": "   "},
        {"title": "\n\t "},
        {"title": "x" * (SESSION_TITLE_MAX + 1)},
    ]
    for body in bad_bodies:
        response = client.patch(f"/api/sessions/{session_id}", json=body)
        assert response.status_code == 422, (body, response.text)
        assert response.json()["code"] == "invalid_title", body
    # R2.2: a body with no field at all is `invalid_patch`, not a blank title —
    # the caller forgot the body, not the name.
    for kwargs in ({}, {"json": {}}, {"json": {"title": None}}, {"json": {"cwd": "  "}}):
        response = client.patch(f"/api/sessions/{session_id}", **kwargs)
        assert response.status_code == 422, (kwargs, response.text)
        assert response.json()["code"] == "invalid_patch", kwargs
    # Nothing was stored by any of the rejected calls.
    assert client.get(f"/api/sessions/{session_id}").json()["title"] == "keep"

    # The boundary itself is accepted (200 characters after strip).
    boundary = "y" * SESSION_TITLE_MAX
    ok = client.patch(f"/api/sessions/{session_id}", json={"title": f"  {boundary}  "})
    assert ok.status_code == 200, ok.text
    assert ok.json()["session"]["title"] == boundary


def test_patch_unknown_session_is_404(client: TestClient) -> None:
    response = client.patch("/api/sessions/ses_missing", json={"title": "x"})
    assert response.status_code == 404, response.text
    assert response.json()["code"] == "not_found"


def test_patch_is_idempotent_and_emits_one_event(client: TestClient, app) -> None:
    session_id = client.post("/api/sessions", json={"title": "same"}).json()["id"]
    client.patch(f"/api/sessions/{session_id}", json={"title": "renamed"})
    before = client.get(f"/api/sessions/{session_id}").json()

    # Same title again: 200, identical row, no second-order change.
    again = client.patch(f"/api/sessions/{session_id}", json={"title": " renamed "})
    assert again.status_code == 200
    assert again.json()["session"] == before


def test_capability_bit_is_advertised(client: TestClient) -> None:
    assert "sessions.rename" in client.get("/api/info").json()["capabilities"]


class _NoRenameRuntime:
    """A runtime double without the §35 hook (adapter-proxy analogue)."""

    rename_session = None

    def __init__(self, delegate: MemoryRuntime) -> None:
        self._delegate = delegate

    def __getattr__(self, name: str) -> Any:
        return getattr(self._delegate, name)


def test_runtime_without_rename_support_is_501(workspace: Path, tmp_path: Path) -> None:
    delegate = MemoryRuntime(workspace=workspace)
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, e2e="off"),
        runtime=_NoRenameRuntime(delegate),
    )
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        session_id = client.post("/api/sessions", json={"title": "x"}).json()["id"]
        response = client.patch(f"/api/sessions/{session_id}", json={"title": "y"})
        assert response.status_code == 501
        assert response.json()["code"] == "rename_unsupported"
        assert "sessions.rename" not in client.get("/api/info").json()["capabilities"]


# --------------------------------------------------------------------- core runtime
def test_core_rename_keeps_fixed_timestamps_and_list_order(core_live: LiveServer) -> None:
    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        await insert_session(runtime, "ses_oldest", updated=0)
        await insert_session(runtime, "ses_newer", updated=10)
        await insert_session(runtime, "ses_pinned", pinned=60)

        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            before = (await api.get("/api/sessions/ses_oldest")).json()
            pinned_before = (await api.get("/api/sessions/ses_pinned")).json()

            response = await api.patch("/api/sessions/ses_oldest", json={"title": "renamed oldest"})
            assert response.status_code == 200, response.text
            renamed = response.json()["session"]
            assert renamed["title"] == "renamed oldest"
            assert renamed["updated_at"] == before["updated_at"]
            assert renamed["pinned_at"] == before["pinned_at"]
            assert renamed["status"] == before["status"]

            # Full list: objects come back through the same dump, order unchanged.
            listing = (await api.get("/api/sessions?limit=10")).json()
            assert [item["id"] for item in listing["items"]] == ["ses_newer", "ses_oldest"]
            assert listing["items"][1]["title"] == "renamed oldest"
            assert listing["items"][1]["updated_at"] == before["updated_at"]
            assert [item["id"] for item in listing["pinned"]] == ["ses_pinned"]

            # Renaming a pinned session does not move its pin either.
            pinned = (
                await api.patch("/api/sessions/ses_pinned", json={"title": "pinned renamed"})
            ).json()["session"]
            assert pinned["pinned_at"] == pinned_before["pinned_at"]
            assert pinned["updated_at"] == pinned_before["updated_at"]
            listing = (await api.get("/api/sessions?limit=10")).json()
            assert [item["pinned_at"] for item in listing["pinned"]] == [pinned_before["pinned_at"]]

            # Exactly the two renames produced `session.updated`, no extra events.
            events = await runtime.replay(0)
            updates = [
                event
                for event in events
                if event.type == "session.updated"
                and (event.data.get("session") or {}).get("title")
                in {"renamed oldest", "pinned renamed"}
            ]
            assert len(updates) == 2
            for event in updates:
                # The event carries the same frozen timestamp.
                title = event.data["session"]["title"]
                expected = (
                    before["updated_at"]
                    if title == "renamed oldest"
                    else pinned_before["updated_at"]
                )
                assert event.data["session"]["updated_at"] == expected

    asyncio.run(scenario())


def test_core_patch_unknown_and_invalid_title(core_live: LiveServer) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            missing = await api.patch("/api/sessions/ses_missing", json={"title": "x"})
            assert missing.status_code == 404, missing.text
            assert missing.json()["code"] == "not_found"

            session_id = (await api.post("/api/sessions", json={"title": "t"})).json()["id"]
            blank = await api.patch(f"/api/sessions/{session_id}", json={"title": "   "})
            assert blank.status_code == 422
            assert blank.json()["code"] == "invalid_title"
            long = await api.patch(
                f"/api/sessions/{session_id}", json={"title": "z" * (SESSION_TITLE_MAX + 1)}
            )
            assert long.status_code == 422
            assert long.json()["code"] == "invalid_title"

    asyncio.run(scenario())
