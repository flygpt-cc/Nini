"""T1129 — a single approval's state is readable over HTTP, not only from sqlite.

The e2e script used to read the daemon's `permissions` table with a read-only
sqlite connection just to assert "this ask is still pending". That couples the
assertion to core's storage shape: renaming a column or changing the store
would fail the e2e for a reason the product never had. This endpoint is the
HTTP face the assertion can use instead — host-only, minimal, and never carrying
the tool's `payload` (which can hold file contents / commands).
"""

from __future__ import annotations

import asyncio
import json

import httpx
from nini_service.rpc import handle_rpc


def test_permission_read_is_pending_then_resolved_without_payload(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "t1129"})).json()
            request = await live.app.state.runtime.create_permission(
                session["id"],
                "bash",
                title="bash: rm -rf build",
                payload={"command": "SECRET-COMMAND", "content": "SECRET-CONTENT"},
            )
            pending = await api.get(f"/api/permissions/{request.id}")
            assert pending.status_code == 200, pending.text
            body = pending.json()
            assert body["id"] == request.id
            assert body["status"] == "pending"
            assert body["capability"] == "bash"
            assert body["decision"] is None
            assert body["created_at"]
            wire = json.dumps(body)
            assert "SECRET-COMMAND" not in wire and "SECRET-CONTENT" not in wire
            assert "payload" not in body

            settled = await api.post(
                f"/api/permissions/{request.id}", json={"decision": "allow", "by": "web"}
            )
            assert settled.status_code == 200, settled.text

            after = await api.get(f"/api/permissions/{request.id}")
            assert after.status_code == 200, after.text
            resolved = after.json()
            assert resolved["status"] == "resolved"  # the old "still pending" assertion fails
            assert resolved["decision"] == "allow"
            assert resolved["by"] == "web"

    asyncio.run(scenario())


def test_permission_read_is_404_for_an_unknown_id(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            answer = await api.get("/api/permissions/perm_does_not_exist")
            assert answer.status_code == 404, answer.text

    asyncio.run(scenario())


def test_a_guest_cannot_read_an_approval_row(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "t1129g"})).json()
            request = await live.app.state.runtime.create_permission(
                session["id"], "write", title="write: a.txt"
            )
        guest = {"kind": "guest", "code_id": "code-reader", "channel": "ch-reader"}
        answer = await handle_rpc(
            live.app,
            {
                "type": "rpc",
                "id": "r1",
                "method": "GET",
                "path": f"/api/permissions/{request.id}",
            },
            guest,
        )
        assert answer["status"] == 403, answer
        assert answer["body"]["code"] == "guest_forbidden", answer
        assert answer["body"]["reason"] == "host_only", answer

    asyncio.run(scenario())
