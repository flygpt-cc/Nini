"""Decision cards (contract §40): schema, selection, timeout, abort, restart.

The happy path is the least interesting part: these tests pin the ways a card
must NOT harm a turn — nobody answers, the turn is aborted, the daemon restarts,
a subagent has no client — and the idempotence of a repeated submission.
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.errors import ResolveWithoutWrite
from nini_core.permission import DEFAULT_AUTO_ALLOW, PermissionManager
from nini_core.question import (
    QuestionManager,
    normalize_questions,
    unanswered_answers,
)
from nini_core.tools import QuestionTool, ToolContext

pytestmark = pytest.mark.asyncio

QUESTIONS = [
    {
        "question": "Which file should I edit?",
        "header": "file",
        "options": [
            {"label": "src/a.py", "description": "the implementation"},
            {"label": "src/b.py", "description": "the older copy"},
        ],
        "multiple": False,
    }
]
MULTI = [
    {
        "question": "Which checks should I run?",
        "header": "checks",
        "options": [
            {"label": "pytest", "description": "unit tests"},
            {"label": "ruff", "description": "lint"},
        ],
        "multiple": True,
    }
]


# ---------------------------------------------------------------- tool schema
def _ctx(tmp_path: Path, manager: QuestionManager | None) -> ToolContext:
    return ToolContext(
        workspace=tmp_path / "ws",
        session_id="ses_tool",
        message_id="msg_1",
        tool_call_id="call_q1",
        questions=manager,
    )


async def test_schema_limits_are_rejected_before_a_card_opens(tmp_path):
    published: list[tuple[str, dict]] = []

    async def publish(kind, session, data):
        published.append((kind, data))
        return 0

    manager = QuestionManager(publish=publish)
    tool = QuestionTool()

    def one(**overrides):
        item = {
            "question": "Q?",
            "header": "h",
            "options": [{"label": "A", "description": "a"}],
            **overrides,
        }
        return item

    invalid = [
        # 9 questions
        {"questions": [one() for _ in range(9)]},
        # 21 options
        {"questions": [one(options=[{"label": f"l{i}", "description": "d"} for i in range(21)])]},
        # header 31 chars
        {"questions": [one(header="x" * 31)]},
        # label 121 chars
        {"questions": [one(options=[{"label": "x" * 121, "description": "d"}])]},
    ]
    for args in invalid:
        result = await tool.run(args, _ctx(tmp_path, manager))
        assert result.ok is False
        assert result.code == "bad_arguments", result.error
    # Nothing was ever asked: a bad payload must not publish a card.
    assert published == []
    assert manager.pending_count == 0


async def test_question_is_auto_allowed_not_a_permission_dialog():
    assert "question" in DEFAULT_AUTO_ALLOW
    manager = PermissionManager()
    assert manager.needs_approval("question") is False


async def test_tool_without_manager_answers_question_unavailable(tmp_path):
    result = await QuestionTool().run({"questions": QUESTIONS}, _ctx(tmp_path, None))
    assert result.ok is False
    assert result.code == "question_unavailable"


# ------------------------------------------------------- single vs multiple
async def test_single_and_multiple_answers_reach_the_model():
    published: list[tuple[str, str | None, dict]] = []

    async def publish(kind, session, data):
        published.append((kind, session, data))
        return 0

    manager = QuestionManager(publish=publish)
    task = asyncio.create_task(
        manager.request(
            session="ses_1",
            questions=[*QUESTIONS, *MULTI],
            tool_call_id="call_q1",
        )
    )
    await wait_until(lambda: manager.pending_count == 1)
    request_id = manager.pending_ids[0]

    # Single-select = one label; multi-select = several labels in one list.
    assert await manager.resolve(request_id, [["src/b.py"], ["pytest", "ruff"]], by="web") is True
    outcome = await asyncio.wait_for(task, timeout=5)

    assert outcome.reason is None
    assert outcome.answers == [["src/b.py"], ["pytest", "ruff"]]
    assert outcome.tool_call_id == "call_q1"
    # The manager announces the card; the *runtime* announces a user answer
    # (single publisher per outcome, covered end-to-end below).
    assert [kind for kind, _, _ in published] == ["question.requested"]
    request = published[0][2]["request"]
    assert request["tool_call_id"] == "call_q1"
    assert request["questions"][1]["multiple"] is True
    # Contract §6: the exact wording the model reads.
    from nini_core.question import format_answer_output

    assert format_answer_output([*QUESTIONS, *MULTI], outcome.answers) == (
        'User has answered your questions: "Which file should I edit?"="src/b.py", '
        '"Which checks should I run?"="pytest, ruff". '
        "You can now continue with the user's answers in mind."
    )


async def test_typed_text_is_an_extra_entry_not_an_other_option():
    manager = QuestionManager()
    task = asyncio.create_task(manager.request(session="ses_1", questions=QUESTIONS))
    await wait_until(lambda: manager.pending_count == 1)
    request_id = manager.pending_ids[0]
    assert await manager.resolve(request_id, [["src/a.py", "actually use src/c.py"]]) is True
    outcome = await asyncio.wait_for(task, timeout=5)
    # The hand-typed reply travels verbatim next to the label (contract §2).
    assert outcome.answers == [["src/a.py", "actually use src/c.py"]]


# ------------------------------------------------------------------ timeout
async def test_timeout_returns_unanswered_and_never_denies(tmp_path):
    published: list[tuple[str, dict]] = []
    persisted: list[tuple] = []

    async def publish(kind, session, data):
        published.append((kind, data))
        return 0

    async def persist_resolved(request_id, answers, by, reason, status):
        persisted.append((request_id, answers, by, reason, status))
        return True

    manager = QuestionManager(publish=publish, persist_resolved=persist_resolved, timeout=0.05)
    tool = QuestionTool()
    result = await tool.run({"questions": QUESTIONS}, _ctx(tmp_path, manager))

    # Contract §6: not answering is not an error — the turn must stay green.
    assert result.ok is True
    assert result.meta["reason"] == "timeout"
    assert result.meta["answers"] == [[]]
    assert '"Which file should I edit?"="Unanswered"' in result.output
    assert "(timeout)" not in result.output
    assert "Unanswered (no channel)" not in result.output
    assert persisted and persisted[-1][2:] == ("system", "timeout", "expired")
    assert published[-1][1]["reason"] == "timeout"
    assert manager.pending_count == 0


async def test_only_no_channel_reason_reaches_the_model_text(tmp_path):
    """T888 option A: only ``no_channel`` is whitelisted; declined/timeout stay plain.

    A declined submission (empty answers, no reason) and a non-whitelisted
    reason passed to the manager must not gain a suffix or a meta.reason; only
    ``no_channel`` renders ``Unanswered (no channel)`` + ``meta.reason``.
    """
    manager = QuestionManager()
    tool = QuestionTool()

    async def ask_then_resolve(*, answers, reason: str | None = None, by: str = "cli"):
        task = asyncio.create_task(tool.run({"questions": QUESTIONS}, _ctx(tmp_path, manager)))
        await wait_until(lambda: manager.pending_count == 1)
        request_id = manager.pending_ids[0]
        assert await manager.resolve(request_id, answers, by=by, reason=reason) is True
        return await asyncio.wait_for(task, timeout=5)

    declined = await ask_then_resolve(answers=[[]], by="web")
    assert declined.meta["reason"] is None
    assert '"Which file should I edit?"="Unanswered"' in declined.output
    assert "(no channel)" not in declined.output

    forged = await ask_then_resolve(answers=[[]], reason="timeout", by="web")
    assert forged.meta["reason"] is None
    assert "Unanswered (no channel)" not in forged.output
    assert "(timeout)" not in forged.output

    no_channel = await ask_then_resolve(answers=[[]], reason="no_channel", by="cli")
    assert no_channel.meta["reason"] == "no_channel"
    assert '"Which file should I edit?"="Unanswered (no channel)"' in no_channel.output
    assert "declined" not in no_channel.output
    assert "(timeout)" not in no_channel.output


async def test_runtime_timeout_closes_the_row_and_the_turn_continues(tmp_path):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(
            [
                tool_turn(call("question", {"questions": QUESTIONS}, id="call_q1"), text="ask"),
                text_turn("continued"),
            ]
        ),
        question_timeout=0.05,
    )
    await runtime.start()
    try:
        session = await runtime.create_session("timeout")
        await runtime.prompt(session.id, "ask me")
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)

        events = await runtime.replay(0)
        kinds = [event_type(item) for item in events]
        assert "question.resolved" in kinds
        resolved = [event_data(item) for item in events if event_type(item) == "question.resolved"]
        assert len(resolved) == 1  # exactly one resolution, even at the deadline
        assert resolved[-1]["reason"] == "timeout"
        assert resolved[-1]["answers"] == [[]]
        assert resolved[-1]["tool_call_id"] == "call_q1"
        # The tool part completed normally (not an error) and the turn finished.
        results = [event_data(item) for item in events if event_type(item) == "tool.result"]
        assert results[-1]["status"] == "completed"
        assert "Unanswered" in results[-1]["output"]
        finished = [event_data(item) for item in events if event_type(item) == "turn.finished"]
        assert finished and finished[-1]["reason"] == "completed"
        # The row is expired, and a late submission reads it back unchanged.
        questions = await runtime.list_questions(session.id)
        assert questions == []
        assert resolved[-1]["request_id"]
        late = await runtime.resolve_question(resolved[-1]["request_id"], [["src/a.py"]])
        assert late["status"] == "expired"
        assert late["answers"] == [[]]
    finally:
        await runtime.stop()


# -------------------------------------------------------------------- abort
async def test_abort_closes_pending_cards_as_aborted(tmp_path):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(
            [
                tool_turn(call("question", {"questions": QUESTIONS}, id="call_q1")),
                text_turn("after"),
            ]
        ),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("abort")
        await runtime.prompt(session.id, "hang here")
        await wait_until(lambda: runtime.questions.pending_count == 1, timeout=10)
        await runtime.abort(session.id)
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)

        rows = await runtime.store.list_questions(session=session.id)
        assert rows and rows[-1]["status"] == "expired"
        assert rows[-1]["reason"] == "aborted"
        events = await runtime.replay(0)
        resolved = [event_data(item) for item in events if event_type(item) == "question.resolved"]
        # Abort is exactly-once even when the waiter is killed mid-wake.
        assert len(resolved) == 1
        assert resolved[-1]["reason"] == "aborted"
        assert resolved[-1]["answers"] == [[]]
        assert runtime.questions.pending_count == 0
    finally:
        await runtime.stop()


async def test_abort_converges_the_pending_question_tool_part(tmp_path):
    """T1293 / EVAL-20261215-033: abort must not leave a tool row running forever."""
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(
            [
                tool_turn(call("question", {"questions": QUESTIONS}, id="call_abort")),
                text_turn("after"),
            ]
        ),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("abort-part")
        await runtime.prompt(session.id, "hang here")
        await wait_until(lambda: runtime.questions.pending_count == 1, timeout=10)
        await runtime.abort(session.id)
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)

        parts = await runtime.store.list_parts_for_session(session.id)
        tool_parts = [part for part in parts if part.get("type") == "tool"]
        assert len(tool_parts) == 1
        part = tool_parts[0]
        assert part["state"]["status"] == "error"
        assert part["state"]["error"] == "interrupted"
        assert part["state"]["reason"] == "aborted"
        assert await runtime.store.list_pending_tool_parts() == []

        events = await runtime.replay(0)
        results = [
            event_data(item)
            for item in events
            if event_type(item) == "tool.result" and event_data(item).get("part_id") == part["id"]
        ]
        assert results, "a tool.result must close the aborted tool row"
        assert results[-1]["status"] == "error"
        assert results[-1]["error"] == "interrupted"
    finally:
        await runtime.stop()


# --------------------------------------------------------------- attendance
async def test_unattended_and_loop_return_immediately():
    published: list[dict] = []

    async def publish(kind, session, data):
        published.append(data)
        return 0

    subagent = QuestionManager(publish=publish, unattended=lambda session: True)
    outcome = await subagent.request(session="ses_child", questions=QUESTIONS)
    assert outcome.reason == "no_channel"
    assert outcome.answers == [[]]
    assert published[-1]["reason"] == "no_channel"

    looping = QuestionManager(publish=publish, bypassed=lambda session: True)
    outcome = await looping.request(session="ses_loop", questions=QUESTIONS)
    assert outcome.reason == "loop"
    assert published[-1]["reason"] == "loop"

    assert subagent.pending_count == 0 and looping.pending_count == 0


async def test_abort_message_from_manager_expires_waiters():
    manager = QuestionManager()
    task = asyncio.create_task(manager.request(session="ses_1", questions=QUESTIONS))
    await wait_until(lambda: manager.pending_count == 1)
    assert manager.expire_session("ses_1", reason="aborted") == manager.pending_ids
    outcome = await asyncio.wait_for(task, timeout=5)
    assert outcome.reason == "aborted"


# --------------------------------------------------------------- idempotent
async def test_second_submission_does_not_rewrite_the_first(tmp_path):
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    try:
        session = await runtime.create_session("idem")
        task = asyncio.create_task(
            runtime.questions.request(
                session=session.id, questions=QUESTIONS, tool_call_id="call_q1"
            )
        )
        await wait_until(lambda: runtime.questions.pending_count == 1, timeout=5)
        request_id = runtime.questions.pending_ids[0]

        first = await runtime.resolve_question(request_id, [["src/a.py"]], by="web")
        second = await runtime.resolve_question(request_id, [["src/b.py"]], by="cli")
        outcome = await asyncio.wait_for(task, timeout=5)

        # First writer wins: the second submission reads the stored answer back.
        assert first["status"] == "resolved" and first["by"] == "web"
        assert second["status"] == "resolved" and second["by"] == "web"
        assert second["answers"] == [["src/a.py"]]
        assert outcome.answers == [["src/a.py"]]
        resolved = [
            event_data(item)
            for item in await runtime.replay(0)
            if event_type(item) == "question.resolved"
        ]
        assert resolved == [
            {
                "request_id": request_id,
                "answers": [["src/a.py"]],
                "by": "web",
                "tool_call_id": "call_q1",
                "reason": None,
            }
        ]
    finally:
        await runtime.stop()


async def test_restart_marks_pending_expired(tmp_path):
    db = tmp_path / "nini.db"
    first = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([]))
    await first.start()
    try:
        session = await first.create_session("restart")
        await first.store.insert_question(
            {
                "id": "qst_dead",
                "session": session.id,
                "message_id": "msg_1",
                "tool_call_id": "call_q1",
                "questions": normalize_questions(QUESTIONS),
                "status": "pending",
                "created_at": "2026-12-13T00:00:00+00:00",
                "expires_at": "2026-12-13T00:30:00+00:00",
            }
        )
    finally:
        await first.stop()

    second = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([]))
    await second.start()
    try:
        row = await second.store.get_question("qst_dead")
        assert row["status"] == "expired"
        assert row["reason"] == "restart"
        resolved = [
            event_data(item)
            for item in await second.replay(0)
            if event_type(item) == "question.resolved"
        ]
        assert resolved and resolved[-1]["reason"] == "restart"
        assert resolved[-1]["tool_call_id"] == "call_q1"
        assert resolved[-1]["answers"] == [[]]
        assert await second.list_questions(session.id) == []
    finally:
        await second.stop()


# --------------------------------------------------- tool_call_id and events
async def test_question_does_not_raise_a_permission_dialog(tmp_path):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(
            [tool_turn(call("question", {"questions": QUESTIONS}, id="call_q1")), text_turn("done")]
        ),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("no-perm")
        await runtime.prompt(session.id, "ask")
        await wait_until(lambda: runtime.questions.pending_count == 1, timeout=10)
        rows = await runtime.list_questions(session.id)
        assert rows and rows[0]["tool_call_id"] == "call_q1"
        await runtime.resolve_question(rows[0]["id"], [["src/a.py"]], by="web")
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)

        events = await runtime.replay(0)
        kinds = [event_type(item) for item in events]
        assert "question.requested" in kinds
        assert "question.resolved" in kinds
        # Asking the user is not a privileged operation (contract §40).
        assert "permission.requested" not in kinds
        requested = [
            event_data(item) for item in events if event_type(item) == "question.requested"
        ]
        assert requested[-1]["request"]["tool_call_id"] == "call_q1"
    finally:
        await runtime.stop()


async def test_answers_survive_validation_shapes():
    # Short answer lists are padded, a longer one is rejected.
    from nini_core.question import QuestionValidationError, normalize_answers

    prompts = normalize_questions([*QUESTIONS, *MULTI])
    assert normalize_answers([["a"]], prompts) == [["a"], []]
    with pytest.raises(QuestionValidationError):
        normalize_answers([["a"], ["b"], ["c"]], prompts)
    with pytest.raises(QuestionValidationError):
        normalize_answers([["a"], "b"], prompts)
    assert unanswered_answers(prompts) == [[], []]


async def test_question_resolve_before_the_row_is_closed_raises_a_named_error():
    """T923: the card manager rejects resolve() while the ledger says pending."""
    published: list[dict] = []

    async def publish(kind, session, data):
        published.append(data)
        return 0

    async def get_question(question_id):
        return {"id": question_id, "status": "pending"}

    manager = QuestionManager(publish=publish, get_question=get_question, timeout=5.0)
    task = asyncio.create_task(manager.request(session="ses_1", questions=QUESTIONS))
    await wait_until(lambda: manager.pending_count == 1)
    with pytest.raises(ResolveWithoutWrite):
        await manager.resolve(manager.pending_ids[0], [["src/a.py"]], by="web")
    # Only the opening `question.requested`; no resolution was announced.
    assert len(published) == 1 and "request" in published[0]
    assert manager.pending_count == 1
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
