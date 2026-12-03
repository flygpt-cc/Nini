"""Contract §33 REST surface: root-only list, children, summary (no UI)."""

from __future__ import annotations

import asyncio

import httpx
from live_server import LiveServer


def ids_of(body: dict) -> list[str]:
    return [item["id"] for item in body["items"]]


def test_session_list_hides_subagents_and_exposes_summary(core_live: LiveServer) -> None:
    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        parent = await runtime.create_session("parent")
        child_a = await runtime.create_session("child a", parent_id=parent.id, label="explore")
        child_b = await runtime.create_session("child b", parent_id=parent.id, label="plan")
        grand = await runtime.create_session("grand", parent_id=child_a.id, label="review")
        other_root = await runtime.create_session("other")

        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            default = (await api.get("/api/sessions?limit=50")).json()
            assert set(ids_of(default)) == {parent.id, other_root.id}
            assert grand.id not in ids_of(default)

            parent_row = next(item for item in default["items"] if item["id"] == parent.id)
            summary = parent_row["subagent_summary"]
            assert summary["total"] == 2
            assert summary["descendants"] == 3
            assert summary["running"] == 0
            assert {item["label"] for item in summary["children"]} == {"explore", "plan"}

            everything = (await api.get("/api/sessions?include=all&limit=50")).json()
            assert {parent.id, child_a.id, child_b.id, grand.id, other_root.id} <= set(
                ids_of(everything)
            )

            direct = (await api.get(f"/api/sessions?parent_id={parent.id}")).json()
            assert set(ids_of(direct)) == {child_a.id, child_b.id}

            grandchildren = (await api.get(f"/api/sessions?parent_id={child_a.id}")).json()
            assert ids_of(grandchildren) == [grand.id]

            children = (await api.get(f"/api/sessions/{parent.id}/children")).json()
            assert children["session_id"] == parent.id
            assert children["total"] == 2
            assert children["descendants"] == 3
            assert {item["label"] for item in children["children"]} == {"explore", "plan"}

            detail = (await api.get(f"/api/sessions/{parent.id}")).json()
            assert detail["subagent_summary"]["descendants"] == 3

            # A child is a parent of its own direct child, not of itself.
            child_detail = (await api.get(f"/api/sessions/{child_a.id}")).json()
            assert child_detail["subagent_summary"]["total"] == 1
            assert child_detail["subagent_summary"]["children"][0]["id"] == grand.id

            # A leaf keeps the pre-§33 payload: no empty summary key.
            other = (await api.get(f"/api/sessions/{other_root.id}")).json()
            assert "subagent_summary" not in other

            bad = await api.get("/api/sessions?include=nope")
            assert bad.status_code == 400
            assert bad.json()["code"] == "invalid_include"

            missing = await api.get("/api/sessions/ses_nope/children")
            assert missing.status_code == 404

        await runtime.delete_session(parent.id)
        assert await runtime.store.get_session(child_a.id) is None
        assert await runtime.store.get_session(grand.id) is None

    asyncio.run(scenario())


def test_subagent_capability_is_advertised(client) -> None:
    info = client.get("/api/info").json()
    assert "sessions.subagents" in info["capabilities"]
