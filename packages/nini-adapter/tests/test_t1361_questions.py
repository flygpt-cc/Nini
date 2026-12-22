"""T1361 — adapter question hooks, RPC validation and RemoteRuntime proxying.

The OpenCode HTTP adapter now legitimately emits ``question.requested`` (its
``question`` tool is implemented via forms). At the adapter seam this is the
``questions`` capability: ``questions.list`` / ``questions.resolve`` RPCs, the
``AdapterServer`` hooks (declared only when both are overridden) and the
``RemoteRuntime`` capability-gated hooks + announced-card attribution index.
"""

from __future__ import annotations

import sys
from typing import Any

import pytest
from helpers import FakeAgent, Harness
from nini_adapter.config import AgentSpec
from nini_adapter.errors import AdapterFailed
from nini_adapter.remote import RemoteRuntime
from nini_protocol import QuestionOption, QuestionPrompt, QuestionRequest

pytestmark = pytest.mark.asyncio

GUEST = {"kind": "guest", "id": "pair-1", "label": "甲"}


def _card(request_id: str = "qst_1", session: str = "ses_1") -> dict[str, Any]:
    return QuestionRequest(
        id=request_id,
        session=session,
        tool_call_id="call_1",
        questions=[
            QuestionPrompt(
                question="Which file?",
                header="file",
                options=[QuestionOption(label="a.py", description="the impl")],
            )
        ],
    ).model_dump(mode="json")


class _QuestionAgent(FakeAgent):
    def __init__(self) -> None:
        super().__init__()
        self.cards = [_card()]
        self.calls: list[dict[str, Any]] = []
        self.list_calls: list[str | None] = []

    async def list_questions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        self.list_calls.append(session_id)
        return [card for card in self.cards if session_id is None or card["session"] == session_id]

    async def resolve_question(
        self,
        request_id: str,
        answers: Any,
        by: str = "cli",
        *,
        reason: str | None = None,
    ) -> dict[str, Any]:
        self.calls.append(
            {"request_id": request_id, "answers": answers, "by": by, "reason": reason}
        )
        if request_id != "qst_1":
            raise KeyError(request_id)
        return {
            "id": request_id,
            "session": "ses_1",
            "status": "expired" if reason == "no_channel" else "resolved",
            "answers": answers,
            "by": by,
            "reason": reason,
        }


class _ListOnlyAgent(FakeAgent):
    async def list_questions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        return []


async def test_stock_adapter_keeps_the_questions_capability_off() -> None:
    harness = Harness(FakeAgent())
    info = await harness.result("initialize", {"protocol": 1})
    assert "questions" not in info["capabilities"]
    assert (await harness.error("questions.list", {}))["code"] == -32601
    assert (
        await harness.error(
            "questions.resolve", {"request_id": "qst_1", "answers": [["a"]], "by": "cli"}
        )
    )["code"] == -32601


async def test_questions_capability_requires_both_hooks() -> None:
    partial = Harness(_ListOnlyAgent())
    info = await partial.result("initialize", {"protocol": 1})
    assert "questions" not in info["capabilities"]

    full = Harness(_QuestionAgent())
    info = await full.result("initialize", {"protocol": 1})
    assert info["capabilities"]["questions"] is True


async def test_questions_list_rpc_passes_the_session_filter() -> None:
    agent = _QuestionAgent()
    harness = Harness(agent)
    listed = await harness.result("questions.list", {})
    assert [row["id"] for row in listed["items"]] == ["qst_1"]
    assert agent.list_calls == [None]

    scoped = await harness.result("questions.list", {"session": "ses_1"})
    assert [row["id"] for row in scoped["items"]] == ["qst_1"]
    assert agent.list_calls == [None, "ses_1"]
    assert (await harness.result("questions.list", {"session": "ses_other"}))["items"] == []


async def test_questions_resolve_rpc_validates_and_forwards() -> None:
    agent = _QuestionAgent()
    harness = Harness(agent)
    out = await harness.result(
        "questions.resolve",
        {"request_id": "qst_1", "answers": [["a.py"]], "by": "web"},
    )
    assert out["status"] == "resolved"
    assert agent.calls == [
        {"request_id": "qst_1", "answers": [["a.py"]], "by": "web", "reason": None}
    ]

    # Default by is cli; optional reason is forwarded verbatim.
    await harness.result(
        "questions.resolve",
        {"request_id": "qst_1", "answers": [[]], "reason": "no_channel"},
    )
    assert agent.calls[-1] == {
        "request_id": "qst_1",
        "answers": [[]],
        "by": "cli",
        "reason": "no_channel",
    }

    # Unknown id: adapter not-found sentinel (dispatch maps LookupError to -32010).
    unknown = await harness.error(
        "questions.resolve", {"request_id": "qst_missing", "answers": [["a"]], "by": "cli"}
    )
    assert unknown["code"] == -32010


@pytest.mark.parametrize(
    "params",
    [
        {"request_id": "qst_1", "answers": "a"},
        {"request_id": "qst_1", "answers": [["a"], "b"]},
        {"request_id": "qst_1", "answers": [[1]]},
        {"request_id": "qst_1", "answers": [["a"]], "by": "system"},
        {"request_id": "qst_1", "answers": [["a"]], "by": "bot"},
        {"request_id": "qst_1", "answers": [["a"]], "reason": 7},
        {"answers": [["a"]]},
    ],
)
async def test_questions_resolve_rejects_bad_params(params: dict[str, Any]) -> None:
    harness = Harness(_QuestionAgent())
    error = await harness.error("questions.resolve", params)
    assert error["code"] == -32602


def _runtime(
    capabilities: dict[str, Any] | None = None,
) -> tuple[RemoteRuntime, list[tuple[str, Any]]]:
    spec = AgentSpec(command=[sys.executable, "-c", "pass"], id="fake", restart=False)
    runtime = RemoteRuntime(spec, capabilities=capabilities or {})
    calls: list[tuple[str, Any]] = []

    async def fake_rpc(method: str, params: dict | None = None) -> Any:
        calls.append((method, dict(params or {})))
        if method == "questions.list":
            return {"items": []}
        if method == "questions.resolve":
            if params and params.get("request_id") == "qst_missing":
                raise KeyError("qst_missing")
            return {"id": params["request_id"], "status": "resolved"}
        raise AssertionError(f"unexpected RPC {method}")

    runtime._rpc = fake_rpc  # type: ignore[method-assign]
    return runtime, calls


async def test_remote_runtime_hides_question_hooks_without_the_capability() -> None:
    hidden, _ = _runtime({})
    assert getattr(hidden, "list_questions", None) is None
    assert getattr(hidden, "question_row", None) is None
    assert getattr(hidden, "resolve_question", None) is None
    with pytest.raises(AdapterFailed):
        await hidden._list_questions()  # noqa: SLF001 - typed capability refusal
    with pytest.raises(AdapterFailed):
        await hidden._resolve_question("qst_1", [["a"]], "cli")  # noqa: SLF001

    shown, _ = _runtime({"questions": True})
    assert callable(shown.list_questions)
    assert callable(shown.question_row)
    assert callable(shown.resolve_question)


async def test_remote_runtime_question_row_tracks_announced_author() -> None:
    runtime, _ = _runtime({"questions": True})
    runtime._publish(  # noqa: SLF001 - the event seam under test
        "question.requested",
        "ses_1",
        {
            "request": {
                "id": "qst_1",
                "session": "ses_1",
                "tool_call_id": "call_1",
                "author": GUEST,
            }
        },
    )
    row = await runtime.question_row("qst_1")
    assert row is not None
    assert row["id"] == "qst_1" and row["session"] == "ses_1"
    assert row["author"] == GUEST
    assert row["attributed"] is True

    # Absent author stays None (never invented as unknown) and is not attributed.
    runtime._publish(  # noqa: SLF001
        "question.requested",
        "ses_2",
        {"request": {"id": "qst_2", "session": "ses_2", "tool_call_id": "call_2"}},
    )
    absent = await runtime.question_row("qst_2")
    assert absent is not None and absent["author"] is None and absent["attributed"] is False

    # `unknown` is the agent saying it could not tell — still not an attribution.
    runtime._publish(  # noqa: SLF001
        "question.requested",
        "ses_3",
        {
            "request": {
                "id": "qst_3",
                "session": "ses_3",
                "author": {"kind": "unknown"},
            }
        },
    )
    unknown = await runtime.question_row("qst_3")
    assert unknown is not None and unknown["attributed"] is False

    runtime._publish("question.resolved", "ses_1", {"request_id": "qst_1", "answers": [["a"]]})
    assert await runtime.question_row("qst_1") is None
    assert await runtime.question_row("qst_never") is None


async def test_remote_runtime_list_questions_enriches_author_and_scopes_rpc() -> None:
    runtime, calls = _runtime({"questions": True})
    runtime._publish(  # noqa: SLF001
        "question.requested",
        "ses_1",
        {
            "request": {
                "id": "qst_1",
                "session": "ses_1",
                "tool_call_id": "call_1",
                "author": GUEST,
            }
        },
    )
    rows = [_card()]
    rows[0]["author"] = None

    async def fake_rpc(method: str, params: dict | None = None) -> Any:
        calls.append((method, dict(params or {})))
        return {"items": rows}

    runtime._rpc = fake_rpc  # type: ignore[method-assign]
    listed = await runtime.list_questions()
    assert calls[-1] == ("questions.list", {})
    assert listed[0]["id"] == "qst_1"
    assert listed[0]["author"] == GUEST
    assert listed[0]["tool_call_id"] == "call_1"

    listed = await runtime.list_questions("ses_1")
    assert calls[-1] == ("questions.list", {"session": "ses_1"})
    assert [row["id"] for row in listed] == ["qst_1"]


async def test_remote_runtime_resolve_question_forwards_and_propagates_keyerror() -> None:
    runtime, calls = _runtime({"questions": True})
    out = await runtime.resolve_question("qst_1", [["a.py"]], "web")
    assert out == {"id": "qst_1", "status": "resolved"}
    assert calls[-1] == (
        "questions.resolve",
        {"request_id": "qst_1", "answers": [["a.py"]], "by": "web"},
    )
    await runtime.resolve_question("qst_1", [[]], "cli", reason="no_channel")
    assert calls[-1] == (
        "questions.resolve",
        {"request_id": "qst_1", "answers": [[]], "by": "cli", "reason": "no_channel"},
    )
    with pytest.raises(KeyError):
        await runtime.resolve_question("qst_missing", [["a"]], "cli")


async def test_questions_hooks_are_not_part_of_the_frozen_nine() -> None:
    from nini_adapter import protocol

    assert len(protocol.METHODS) == 9
    assert "questions.list" in protocol.OPTIONAL_METHODS
    assert "questions.resolve" in protocol.OPTIONAL_METHODS
