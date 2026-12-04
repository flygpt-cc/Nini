"""Contract §32/§33 over the adapter wire: root-only list, summaries, pin block.

The daemon's REST layer parses one session shape whichever runtime sits behind
it, so every assertion here is about *field names and semantics matching
``GET /api/sessions``* — not about a private shape of the adapter.
"""

from __future__ import annotations

import pytest
from helpers import FakeAgent, Harness, SubagentAgent
from nini_protocol import Session

pytestmark = pytest.mark.asyncio


def _agent() -> SubagentAgent:
    agent = SubagentAgent()
    agent.add("ses_parent", title="parent")
    agent.add("ses_a", parent_id="ses_parent", label="explore", status="running")
    agent.add("ses_b", parent_id="ses_parent", label="plan")
    agent.add("ses_other", title="other root")
    agent.summarize("ses_parent", ["ses_a", "ses_b"], descendants=3)
    return agent


async def test_list_is_root_only_and_carries_the_summary() -> None:
    agent = _agent()
    result = await Harness(agent).result("sessions.list", {"limit": 10})

    assert [item["id"] for item in result["items"]] == ["ses_parent", "ses_other"]
    parent = result["items"][0]
    summary = parent["subagent_summary"]
    assert (summary["total"], summary["running"], summary["descendants"]) == (2, 1, 3)
    child = summary["children"][0]
    assert child["id"] == "ses_a" and child["label"] == "explore"
    assert child["status"] == "running"
    # `finished_at` / `cost` are always present (null) so the keys match REST.
    assert child["finished_at"] is None and child["cost"] is None
    # A root keeps the pre-§33 wire shape; only a parent gains the summary key.
    assert "parent_id" not in parent and "kind" not in parent and "label" not in parent
    assert "subagent_summary" not in result["items"][1]
    # One batch call for the whole page (never one per session).
    assert agent.summary_calls == [["ses_parent", "ses_other"]]


async def test_include_all_exposes_children_with_the_linkage_fields() -> None:
    agent = _agent()
    harness = Harness(agent)
    page = await harness.result("sessions.list", {"include": "all"})
    by_id = {item["id"]: item for item in page["items"]}
    assert set(by_id) == {"ses_parent", "ses_a", "ses_b", "ses_other"}

    child = by_id["ses_a"]
    assert child["parent_id"] == "ses_parent"
    assert child["kind"] == "subagent"
    assert child["label"] == "explore"
    assert "subagent_summary" not in child  # a leaf has no aggregate

    assert agent.list_calls[-1] == (50, True, None)


async def test_parent_id_lists_one_parents_direct_children() -> None:
    agent = _agent()
    harness = Harness(agent)
    page = await harness.result("sessions.list", {"parent_id": "ses_parent"})
    assert [item["id"] for item in page["items"]] == ["ses_a", "ses_b"]
    assert agent.list_calls[-1] == (50, False, "ses_parent")


async def test_include_rejects_unknown_values() -> None:
    error = await Harness(_agent()).error("sessions.list", {"include": "everything"})
    assert error["code"] == -32602
    assert error["data"]["code"] == "invalid_params"


async def test_summaries_stay_one_query_per_page() -> None:
    agent = SubagentAgent()
    for index in range(30):
        agent.add(f"ses_root_{index:02d}")
    agent.add("ses_parent")
    agent.add("ses_c", parent_id="ses_parent", label="explore")
    agent.summarize("ses_parent", ["ses_c"])

    result = await Harness(agent).result("sessions.list", {"limit": 100})
    assert len(result["items"]) == 31
    assert len(agent.summary_calls) == 1
    assert len(agent.summary_calls[0]) == 31


async def test_get_carries_the_summary_and_a_leaf_keeps_its_shape() -> None:
    agent = _agent()
    harness = Harness(agent)
    parent = await harness.result("sessions.get", {"id": "ses_parent"})
    assert parent["subagent_summary"]["total"] == 2

    leaf = await harness.result("sessions.get", {"id": "ses_a"})
    assert leaf["parent_id"] == "ses_parent" and leaf["kind"] == "subagent"
    assert "subagent_summary" not in leaf


async def test_pinned_block_fences_pinned_subagents_from_the_root_filter() -> None:
    agent = _agent()
    agent.pinned = ["ses_b"]  # a pinned *subagent*: an explicit user decision
    result = await Harness(agent).result("sessions.list", {})

    assert [item["id"] for item in result["pinned"]] == ["ses_b"]
    pinned = result["pinned"][0]
    assert pinned["parent_id"] == "ses_parent" and pinned["label"] == "plan"
    assert [item["id"] for item in result["items"]] == ["ses_parent", "ses_other"]


async def test_pinned_route_returns_its_own_block() -> None:
    agent = _agent()
    agent.pinned = ["ses_other", "ses_b"]
    page = await Harness(agent).result("sessions.pinned", {"limit": 10})
    assert [item["id"] for item in page["items"]] == ["ses_other", "ses_b"]


async def test_pin_and_unpin_round_trip() -> None:
    agent = _agent()
    harness = Harness(agent)
    pinned = await harness.result("sessions.pin", {"id": "ses_parent", "pinned": True})
    assert pinned["ok"] is True
    assert pinned["session"]["pinned_at"] == "2026-12-03T05:00:00.000Z"

    listing = await harness.result("sessions.list", {})
    assert [item["id"] for item in listing["pinned"]] == ["ses_parent"]

    unpinned = await harness.result("sessions.pin", {"id": "ses_parent", "pinned": False})
    assert unpinned["session"]["pinned_at"] is None


async def test_pin_is_refused_when_the_agent_cannot_pin() -> None:
    error = await Harness(FakeAgent()).error("sessions.pin", {"id": "ses_x"})
    assert error["code"] == -32601


async def test_capabilities_only_claim_what_the_agent_implements() -> None:
    caps = (await Harness(_agent()).result("initialize", {"protocol": 1}))["capabilities"]
    assert caps["sessions.subagents"] is True
    assert caps["sessions.pin"] is True

    stock = (await Harness(FakeAgent()).result("initialize", {"protocol": 1}))["capabilities"]
    assert stock == {"tools": True, "pty": False, "resume": True}


async def test_a_stock_agent_degrades_to_no_summary_and_no_pinned_block() -> None:
    """An agent written before §33 keeps working: no key, no error."""
    agent = FakeAgent()
    agent.sessions["ses_parent"] = Session(id="ses_parent", title="parent")
    # The old hook ignores the parent filter — the wire filter still applies.
    agent.sessions["ses_child"] = Session(
        id="ses_child", title="child", parent_id="ses_parent", kind="subagent", label="explore"
    )
    harness = Harness(agent)

    result = await harness.result("sessions.list", {})
    assert [item["id"] for item in result["items"]] == ["ses_parent"]
    assert "subagent_summary" not in result["items"][0]
    assert result["pinned"] == []

    # `include=all` cannot be honoured by an old hook, but it must not crash.
    page = await harness.result("sessions.list", {"include": "all"})
    assert "items" in page and "pinned" in page
