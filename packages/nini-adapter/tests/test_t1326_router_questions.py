"""T1326 — decision cards (contract §40) across the multi-agent router.

The App showed a `question` tool call as an ordinary raw-JSON tool card with
``等待`` and no option UI. Root cause: the daemon runs ``[runtime] kind =
"adapter"`` with two profiles (`nini` core + an ACP agent), so `AgentRouter` is
the service's runtime — and it had no `list_questions` / `question_row` /
`resolve_question`. `/api/info` therefore omitted the `questions` capability bit
and every client fell back to the §40.9 old-daemon path.

Pinned here at the adapter boundary:

* `list_questions` merges the running decision-card agents oldest-first (dedup
  by request id) and routes a session-scoped read to the bound agent (an
  unknown session is an empty list, never a crash or a default-agent leak);
* `question_row` finds the owning agent's ledger row (T1124 `author`) and fails
  closed (``None``) for unknown / incapable agents;
* `resolve_question` forwards `reason` when the target names it, drops it
  loudly when it does not, routes by owner, and turns an unknown card into
  ``KeyError``;
* `question.requested` / `question.resolved` pass through with session + agent
  intact, and the router learns / drops the card owner from them;
* a pure adapter router with no decision-card agent answers empty / ``None`` /
  ``KeyError`` instead of pretending success.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.router import AgentRouter, SessionBindings


class _Agent:
    """Duck-typed runtime with just the router surface these tests exercise."""

    kind = "core"
    connected = True
    pid = None
    capabilities: dict[str, Any] = {}
    runtime_error = None

    def __init__(self, agent_id: str, *, sessions: dict[str, Any] | None = None) -> None:
        self.agent_id = agent_id
        self.sessions = dict(sessions or {})

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def owns_sessions(self, session_ids: list[str]) -> set[str]:
        return {sid for sid in session_ids if sid in self.sessions}

    async def get_session(self, session_id: str) -> Any:
        if session_id not in self.sessions:
            raise KeyError(session_id)
        return self.sessions[session_id]


class _PlainAgent(_Agent):
    """External adapter without any decision-card capability."""


class _QuestionAgent(_Agent):
    def __init__(
        self,
        agent_id: str,
        *,
        cards: list[dict[str, Any]] | None = None,
        rows: dict[str, dict[str, Any]] | None = None,
        sessions: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(agent_id, sessions=sessions)
        self.cards = list(cards or [])
        self.rows = dict(rows or {})
        self.list_calls: list[str | None] = []
        self.row_calls: list[str] = []
        self.resolve_calls: list[dict[str, Any]] = []

    async def list_questions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        self.list_calls.append(session_id)
        return [
            dict(card)
            for card in self.cards
            if session_id is None or card.get("session") == session_id
        ]

    async def question_row(self, request_id: str) -> dict[str, Any] | None:
        self.row_calls.append(request_id)
        row = self.rows.get(request_id)
        return dict(row) if row is not None else None

    async def resolve_question(
        self,
        request_id: str,
        answers: list[list[str]],
        by: str = "cli",
        *,
        reason: str | None = None,
    ) -> dict[str, Any]:
        self.resolve_calls.append(
            {"request_id": request_id, "answers": answers, "by": by, "reason": reason}
        )
        row = self.rows.get(request_id)
        if row is None:
            raise KeyError(request_id)
        return {**row, "status": "resolved", "answers": answers, "by": by, "reason": reason}


class _NoReasonAgent(_QuestionAgent):
    """A pre-T806 resolver: no ``reason`` keyword at all."""

    async def resolve_question(
        self, request_id: str, answers: list[list[str]], by: str = "cli"
    ) -> dict[str, Any]:
        self.resolve_calls.append(
            {"request_id": request_id, "answers": answers, "by": by, "reason": None}
        )
        row = self.rows.get(request_id)
        if row is None:
            raise KeyError(request_id)
        return {**row, "status": "resolved", "answers": answers, "by": by}


def _spec(agent_id: str, *, transport: str = "stdio", default: bool = False) -> AgentSpec:
    extra: dict[str, Any] = {} if transport == "core" else {"command": ["true"], "restart": False}
    return AgentSpec(id=agent_id, name=agent_id, transport=transport, default=default, **extra)


async def _build(specs: list[AgentSpec], fakes: dict[str, _Agent]) -> AgentRouter:
    registry = AgentRegistry(specs, factory=lambda spec: fakes[spec.id])
    router = AgentRouter(registry, bindings=SessionBindings())
    await router.start()
    for spec in specs:
        runtime = await registry.acquire(spec.id)
        registry.release(spec.id)
        assert runtime is fakes[spec.id]
    return router


def _card(card_id: str, session: str, created: str) -> dict[str, Any]:
    return {
        "id": card_id,
        "session": session,
        "tool_call_id": f"call_{card_id}",
        "created_at": created,
        "expires_at": None,
        "questions": [],
    }


@pytest.mark.asyncio
async def test_list_questions_merges_all_card_agents_oldest_first() -> None:
    core = _QuestionAgent(
        "nini",
        cards=[
            _card("qst_2", "ses_a", "2026-01-01T00:00:02.000Z"),
            _card("qst_1", "ses_b", "2026-01-01T00:00:01.000Z"),
        ],
    )
    ext = _QuestionAgent(
        "ext",
        cards=[
            _card("qst_0", "ses_c", "2026-01-01T00:00:00.500Z"),
            # Same id from a second agent: the union must not duplicate it.
            _card("qst_2", "ses_other", "2026-01-01T00:00:02.000Z"),
        ],
    )
    plain = _PlainAgent("plain")
    router = await _build(
        [_spec("nini", transport="core", default=True), _spec("ext"), _spec("plain")],
        {"nini": core, "ext": ext, "plain": plain},
    )
    try:
        rows = await router.list_questions()
        assert [row["id"] for row in rows] == ["qst_0", "qst_1", "qst_2"]
        assert rows[-1]["session"] == "ses_a"  # the core copy wins, not ext's
        assert core.list_calls == [None]
        assert ext.list_calls == [None]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_list_questions_by_session_routes_to_the_bound_agent() -> None:
    core = _QuestionAgent(
        "nini",
        cards=[_card("qst_core", "ses_core", "2026-01-01T00:00:01.000Z")],
        sessions={"ses_pre": {"id": "ses_pre"}},
    )
    ext = _QuestionAgent("ext", cards=[_card("qst_ext", "ses_ext", "2026-01-01T00:00:02.000Z")])
    plain = _PlainAgent("plain")
    router = await _build(
        [_spec("nini", transport="core", default=True), _spec("ext"), _spec("plain")],
        {"nini": core, "ext": ext, "plain": plain},
    )
    try:
        router.bindings.set("ses_core", "nini")
        router.bindings.set("ses_ext", "ext")
        router.bindings.set("ses_plain", "plain")

        assert [r["id"] for r in await router.list_questions("ses_core")] == ["qst_core"]
        assert [r["id"] for r in await router.list_questions("ses_ext")] == ["qst_ext"]
        assert core.list_calls == ["ses_core"]
        assert ext.list_calls == ["ses_ext"]

        # A bound agent with no card feature answers empty, not an error.
        assert await router.list_questions("ses_plain") == []
        # Unknown sessions never crash and are never adopted by the default agent.
        assert await router.list_questions("ses_ghost") == []
        assert router.bindings.get("ses_ghost") is None
        # A pre-switch core-owned session is adopted (the normal `_use` rule).
        assert await router.list_questions("ses_pre") == []
        assert router.bindings.get("ses_pre") == "nini"
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_question_row_routes_to_the_owner_and_fails_closed() -> None:
    core_row = {
        "id": "qst_1",
        "session": "ses_a",
        "author": {"kind": "guest", "id": "pair-1", "label": "甲"},
    }
    core = _QuestionAgent("nini", rows={"qst_1": core_row})
    ext = _QuestionAgent("ext", rows={"qst_1": {"id": "qst_1", "session": "ses_a", "author": None}})
    plain = _PlainAgent("plain")
    router = await _build(
        [_spec("nini", transport="core", default=True), _spec("ext"), _spec("plain")],
        {"nini": core, "ext": ext, "plain": plain},
    )
    try:
        # Owner learned from `question.requested`: only core is asked.
        router._publish(  # noqa: SLF001 - the tracking seam under test
            "nini",
            {
                "type": "question.requested",
                "session": "ses_a",
                "data": {"request": {"id": "qst_1", "session": "ses_a"}},
            },
        )
        assert router._question_agent["qst_1"] == "nini"  # noqa: SLF001
        row = await router.question_row("qst_1")
        assert row == core_row
        assert core.row_calls == ["qst_1"]
        assert ext.row_calls == []

        # Unknown id: polled, nobody owns it ⇒ None (fail closed).
        assert await router.question_row("qst_missing") is None
        # An event from a plain adapter (no question_row) answers None, no crash.
        router._publish(  # noqa: SLF001
            "plain",
            {
                "type": "question.requested",
                "session": "ses_p",
                "data": {"request": {"id": "qst_plain", "session": "ses_p"}},
            },
        )
        assert await router.question_row("qst_plain") is None
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_resolve_question_forwards_reason_and_routes_by_owner() -> None:
    core = _QuestionAgent(
        "nini",
        rows={"qst_1": {"id": "qst_1", "session": "ses_a", "tool_call_id": "call_1"}},
    )
    ext = _QuestionAgent(
        "ext",
        rows={
            "qst_1": {"id": "qst_1", "session": "ses_a", "tool_call_id": "call_1"},
            "qst_2": {"id": "qst_2", "session": "ses_b", "tool_call_id": "call_2"},
        },
    )
    router = await _build(
        [_spec("nini", transport="core", default=True), _spec("ext")],
        {"nini": core, "ext": ext},
    )
    try:
        router._publish(  # noqa: SLF001
            "nini",
            {
                "type": "question.requested",
                "session": "ses_a",
                "data": {"request": {"id": "qst_1", "session": "ses_a"}},
            },
        )
        result = await router.resolve_question("qst_1", [["src/a.py"]], "web", reason="no_channel")
        assert result["status"] == "resolved"
        assert result["reason"] == "no_channel"
        assert core.resolve_calls == [
            {
                "request_id": "qst_1",
                "answers": [["src/a.py"]],
                "by": "web",
                "reason": "no_channel",
            }
        ]
        assert ext.resolve_calls == []

        # Without the event index every live card agent is tried in turn.
        unknown = await router.resolve_question("qst_2", [["x"]], "cli")
        assert unknown["id"] == "qst_2"
        assert [call["request_id"] for call in ext.resolve_calls] == ["qst_2"]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_resolve_question_unknown_id_is_key_error() -> None:
    core = _QuestionAgent("nini")
    ext = _PlainAgent("ext")
    router = await _build(
        [_spec("nini", transport="core", default=True), _spec("ext")],
        {"nini": core, "ext": ext},
    )
    try:
        with pytest.raises(KeyError):
            await router.resolve_question("qst_missing", [["a"]], "web")
        assert core.resolve_calls == [
            {"request_id": "qst_missing", "answers": [["a"]], "by": "web", "reason": None}
        ]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_resolve_question_omits_reason_for_a_resolver_without_it() -> None:
    agent = _NoReasonAgent(
        "old", rows={"qst_1": {"id": "qst_1", "session": "ses_a", "tool_call_id": "call_1"}}
    )
    router = await _build([_spec("old", default=True)], {"old": agent})
    try:
        result = await router.resolve_question("qst_1", [["a"]], "cli", reason="no_channel")
        assert result["status"] == "resolved"
        assert agent.resolve_calls == [
            {"request_id": "qst_1", "answers": [["a"]], "by": "cli", "reason": None}
        ]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_a_pure_adapter_router_degrades_without_pretending_success() -> None:
    plain = _PlainAgent("solo")
    router = await _build([_spec("solo", default=True)], {"solo": plain})
    try:
        assert await router.list_questions() == []
        router.bindings.set("ses_1", "solo")
        assert await router.list_questions("ses_1") == []
        assert await router.question_row("qst_1") is None
        with pytest.raises(KeyError):
            await router.resolve_question("qst_1", [["a"]], "web")
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_question_events_pass_through_with_session_agent_and_owner_tracking() -> None:
    core = _QuestionAgent("nini")
    ext = _PlainAgent("ext")
    router = await _build(
        [_spec("nini", transport="core", default=True), _spec("ext")],
        {"nini": core, "ext": ext},
    )
    try:
        events, stream = await router.open_stream(0)
        assert events == []
        router._publish(  # noqa: SLF001 - the event seam under test
            "nini",
            {
                "type": "question.requested",
                "session": "ses_1",
                "data": {
                    "request": {
                        "id": "qst_1",
                        "session": "ses_1",
                        "tool_call_id": "call_q1",
                        "questions": [{"question": "Q?", "header": "h", "options": []}],
                    }
                },
            },
        )
        assert router._question_agent["qst_1"] == "nini"  # noqa: SLF001
        requested = await asyncio.wait_for(stream.__anext__(), 2)
        assert requested["type"] == "question.requested"
        assert requested["session"] == "ses_1"
        assert requested["agent"] == "nini"
        assert requested["data"]["request"]["id"] == "qst_1"
        assert requested["data"]["request"]["session"] == "ses_1"

        router._publish(  # noqa: SLF001
            "nini",
            {
                "type": "question.resolved",
                "session": "ses_1",
                "data": {
                    "request_id": "qst_1",
                    "answers": [["a"]],
                    "by": "web",
                    "tool_call_id": "call_q1",
                    "reason": None,
                },
            },
        )
        assert "qst_1" not in router._question_agent  # noqa: SLF001
        resolved = await asyncio.wait_for(stream.__anext__(), 2)
        assert resolved["type"] == "question.resolved"
        assert resolved["session"] == "ses_1"
        assert resolved["agent"] == "nini"
        assert resolved["data"]["request_id"] == "qst_1"
        assert resolved["seq"] > requested["seq"]
        close = getattr(stream, "aclose", None)
        if callable(close):
            await close()
    finally:
        await router.stop()
