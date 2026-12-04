"""Contract §35 over the adapter wire: `sessions.rename` ↔ `PATCH /api/sessions/{id}`.

The daemon proxies this method when the agent advertises `sessions.rename`, so
the assertions here are about the same three things the REST route promises:

* `{id, title}` in, `{session}` out, with the session shaped like `sessions.get`;
* only the title changes — `updated_at` / `pinned_at` / `status` survive;
* a stock agent (no hook) answers `METHOD_NOT_FOUND` and advertises nothing.
"""

from __future__ import annotations

from datetime import UTC, datetime

import pytest
from helpers import FakeAgent, Harness, SubagentAgent

pytestmark = pytest.mark.asyncio

FROZEN = datetime(2026, 5, 3, 8, 0, 0, tzinfo=UTC)


class RenameAgent(SubagentAgent):
    """`SubagentAgent` + §35: renames in place, never re-stamping `updated_at`."""

    async def rename_session(self, session_id, title):
        session = await self.get_session(session_id)
        session.title = title
        return session


def _agent() -> RenameAgent:
    agent = RenameAgent()
    agent.add("ses_p", title="parent", status="running")
    agent.add("ses_c", parent_id="ses_p", label="explore")
    agent.summarize("ses_p", ["ses_c"])
    for row in agent.sessions.values():
        row.updated_at = FROZEN
        row.created_at = FROZEN
    agent.sessions["ses_p"].pinned_at = FROZEN
    return agent


async def test_rename_round_trip_keeps_every_other_field() -> None:
    agent = _agent()
    harness = Harness(agent)

    renamed = await harness.result("sessions.rename", {"id": "ses_p", "title": "  新名字  "})
    session = renamed["session"]
    assert session["id"] == "ses_p"
    assert session["title"] == "新名字"  # trimmed by the adapter, like REST
    assert session["updated_at"] == "2026-05-03T08:00:00.000Z"
    assert session["pinned_at"] == "2026-05-03T08:00:00.000Z"
    assert session["status"] == "running"
    # §33: the payload carries the same aggregate as `sessions.get`.
    assert session["subagent_summary"]["total"] == 1

    fetched = await harness.result("sessions.get", {"id": "ses_p"})
    assert fetched["title"] == "新名字"
    assert fetched["updated_at"] == session["updated_at"]


async def test_rename_validates_params_and_rejects_blank_titles() -> None:
    agent = _agent()
    harness = Harness(agent)

    for bad in ({"id": "ses_p"}, {"id": "ses_p", "title": ""}, {"id": "ses_p", "title": "   "}):
        error = await harness.error("sessions.rename", bad)
        assert error["code"] == -32602, bad
        assert error["data"]["code"] == "invalid_params"

    too_long = await harness.error("sessions.rename", {"id": "ses_p", "title": "x" * 201})
    assert too_long["code"] == -32602

    missing_title = await harness.error("sessions.rename", {"title": "x"})
    assert missing_title["code"] == -32602

    # Nothing above touched the stored row.
    assert (await harness.result("sessions.get", {"id": "ses_p"}))["title"] == "parent"


async def test_rename_unknown_session_is_session_not_found() -> None:
    error = await Harness(_agent()).error("sessions.rename", {"id": "ses_nope", "title": "x"})
    assert error["code"] == -32010
    assert error["data"]["code"] == "session_not_found"


async def test_stock_agent_refuses_rename_and_advertises_nothing() -> None:
    stock = FakeAgent()
    error = await Harness(stock).error("sessions.rename", {"id": "ses_x", "title": "x"})
    # A known method with an unimplemented hook: METHOD_NOT_FOUND, not "unknown method".
    assert error["code"] == -32601
    caps = (await Harness(stock).result("initialize", {"protocol": 1}))["capabilities"]
    assert "sessions.rename" not in caps


async def test_rename_is_dispatch_only_not_a_required_method() -> None:
    """§35 mirrors §32 exactly: in `_HANDLERS`, out of the frozen `METHODS`.

    `METHODS` is contract §25's nine *required* methods, so a third-party
    adapter's conformance check must not move when a feature is added. The
    optional extension is reachable (a proper `METHOD_NOT_FOUND` when the hook
    is missing, never "unknown method") and gated by a capability bit.
    """
    from nini_adapter.protocol import METHODS
    from nini_adapter.server import _HANDLERS

    assert "sessions.rename" in _HANDLERS
    assert "sessions.pin" in _HANDLERS  # the pattern this one follows
    assert "sessions.rename" not in METHODS
    assert "sessions.pin" not in METHODS
    assert set(METHODS) <= set(_HANDLERS)
    assert len(METHODS) == 9


async def test_capability_is_advertised_only_when_the_hook_is_overridden() -> None:
    caps = (await Harness(_agent()).result("initialize", {"protocol": 1}))["capabilities"]
    assert caps["sessions.rename"] is True
    # §32/§33 features on the same agent stay untouched.
    assert caps["sessions.pin"] is True
    assert caps["sessions.subagents"] is True
