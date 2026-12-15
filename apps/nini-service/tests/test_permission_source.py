"""T815 — the HTTP surface records and echoes how a permission was resolved.

Body field `source` is optional and whitelisted to `user | auto | yes`; an
absent field defaults to `user` (old clients). Anything else is the documented
`400 bad_source` and must not settle the request. The stored row keeps
`resolved_by_source` and the `permission.resolved` event carries `source`.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime

import httpx
import pytest


def iso_now() -> str:
    """UTC timestamp in the same ISO shape the store writes (T859: no private import)."""
    return datetime.now(UTC).isoformat()


def _pending_row(permission_id: str, session_id: str) -> dict:
    return {
        "id": permission_id,
        "session": session_id,
        "tool": "write",
        "title": "write: a.txt",
        "status": "pending",
        "created_at": iso_now(),
    }


@pytest.mark.parametrize(
    ("body_source", "expected"),
    [(None, "user"), ("user", "user"), ("auto", "auto"), ("yes", "yes")],
)
def test_route_persists_source_and_publishes_it(core_live, body_source, expected) -> None:
    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "source"})).json()
            await runtime.store.insert_permission(_pending_row("perm_source", session["id"]))
            body: dict = {"decision": "allow"}
            if body_source is not None:
                body["source"] = body_source
            response = await api.post("/api/permissions/perm_source", json=body)
            assert response.status_code == 200, response.text
            assert response.json().get("source") == expected

        row = await runtime.store.get_permission("perm_source")
        assert row is not None
        assert row["resolved_by_source"] == expected
        resolved = [
            event["data"]
            for event in await runtime.replay(0)
            if event.get("type") == "permission.resolved"
        ]
        assert resolved and resolved[-1]["source"] == expected

    asyncio.run(scenario())


def test_invalid_source_is_400_bad_source_and_changes_nothing(core_live) -> None:
    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "bad source"})).json()
            await runtime.store.insert_permission(_pending_row("perm_bad", session["id"]))
            bad = await api.post(
                "/api/permissions/perm_bad",
                json={"decision": "allow", "source": "always"},
            )
            assert bad.status_code == 400
            assert bad.json()["code"] == "bad_source"

        row = await runtime.store.get_permission("perm_bad")
        assert row is not None
        assert row["status"] == "pending"
        resolved = [
            event for event in await runtime.replay(0) if event.get("type") == "permission.resolved"
        ]
        assert resolved == []

    asyncio.run(scenario())


def test_stub_runtime_route_also_carries_source(live) -> None:
    async def scenario() -> None:
        runtime = live.app.state.runtime
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "stub source"})).json()
            request = await runtime.create_permission(session["id"], "write", title="write: a.txt")
            response = await api.post(
                f"/api/permissions/{request.id}",
                json={"decision": "deny", "source": "auto"},
            )
            assert response.status_code == 200, response.text
            assert response.json().get("source") == "auto"
        resolved = [
            event["data"]
            for event in await runtime.replay(0)
            if event.get("type") == "permission.resolved"
        ]
        assert resolved and resolved[-1]["source"] == "auto"

    asyncio.run(scenario())
