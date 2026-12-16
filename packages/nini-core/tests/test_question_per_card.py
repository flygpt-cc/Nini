"""Per-card closure (T814): one card dies, the others keep waiting.

T785/T806 gave decision cards a lifecycle and a ``reason``; what was missing is
the *per-card* seam. Every existing sweep was session- or process-wide
(``expire_session``, the abort settle, the restart sweep), so closing one card
necessarily meant closing its neighbours. These tests pin the opposite:

* two pending cards in **one** session — answering / expiring A leaves B
  pending, with its waiter still alive and its row untouched;
* a per-card close is idempotent and reports what the stored row actually says
  (``resolved`` vs ``expired`` vs "no such card"), instead of raising;
* ``reason`` is an event/ledger fact only, **except T888's single whitelist**:
  a client-declared ``no_channel`` is an environment fact ("nobody was
  asked"), so it reaches the model as ``meta.reason="no_channel"`` and
  ``Unanswered (no channel)``. Every other reason (declined / timeout /
  aborted / loop) still never appears in a provider request body, a stored
  message, a tool output or the system prompt (contract §40.5/§40.6).
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.errors import QuestionNotFound
from nini_core.question import CardClose, QuestionValidationError, normalize_questions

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
OTHER = [
    {
        "question": "Which name should I use?",
        "header": "name",
        "options": [
            {"label": "alpha", "description": "the short one"},
            {"label": "beta", "description": "the descriptive one"},
        ],
        "multiple": False,
    }
]


async def _open(runtime: SqliteRuntime, session: str, questions: Any, call_id: str):
    """Open a card the way the ``question`` tool does (a live waiter on a future)."""
    task = asyncio.create_task(
        runtime.questions.request(session=session, questions=questions, tool_call_id=call_id)
    )
    return task


async def _resolved(runtime: SqliteRuntime) -> list[dict[str, Any]]:
    return [
        event_data(event)
        for event in await runtime.replay(0)
        if event_type(event) == "question.resolved"
    ]


async def _two_cards(
    tmp_path,
) -> tuple[SqliteRuntime, str, str, str, asyncio.Task, asyncio.Task]:
    """Two pending cards in **one** session, with a live waiter on each."""
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    session = await runtime.create_session("two-cards")
    first = await _open(runtime, session.id, QUESTIONS, "call_a")
    await wait_until(lambda: runtime.questions.pending_count == 1, timeout=5)
    card_a = runtime.questions.pending_ids[0]
    second = await _open(runtime, session.id, OTHER, "call_b")
    await wait_until(lambda: runtime.questions.pending_count == 2, timeout=5)
    card_b = runtime.questions.pending_ids[-1]
    assert card_a != card_b
    return runtime, session.id, card_a, card_b, first, second


# ------------------------------------------------------- two cards, one answer
async def test_two_pending_cards_resolve_independently(tmp_path):
    runtime, session, card_a, card_b, task_a, task_b = await _two_cards(tmp_path)
    try:
        assert runtime.questions.pending_ids == [card_a, card_b]

        answered = await runtime.resolve_question(card_a, [["src/a.py"]], by="web")

        # A is resolved, B is still exactly as it was.
        assert answered["status"] == "resolved"
        assert answered["reason"] is None
        row_b = await runtime.store.get_question(card_b)
        assert row_b["status"] == "pending"
        assert row_b["answers"] is None
        assert row_b["reason"] is None
        assert [item["id"] for item in await runtime.list_questions(session)] == [card_b]
        assert runtime.questions.pending_ids == [card_b]

        # The waiter of A woke; the waiter of B is still blocked.
        outcome_a = await asyncio.wait_for(task_a, timeout=5)
        assert outcome_a.answers == [["src/a.py"]]
        assert not task_b.done()

        # Exactly one resolution event, and it names A only.
        resolved = await _resolved(runtime)
        assert [item["request_id"] for item in resolved] == [card_a]
        assert resolved[0]["answers"] == [["src/a.py"]]
        assert resolved[0]["by"] == "web"

        # B still answers normally afterwards.
        await runtime.resolve_question(card_b, [["beta"]], by="cli")
        outcome_b = await asyncio.wait_for(task_b, timeout=5)
        assert outcome_b.answers == [["beta"]]
        assert [item["request_id"] for item in await _resolved(runtime)] == [card_a, card_b]
    finally:
        await runtime.stop()


# ------------------------------------------------------- two cards, one expiry
async def test_expire_one_card_leaves_the_other_pending(tmp_path):
    runtime, session, card_a, card_b, task_a, task_b = await _two_cards(tmp_path)
    try:
        closed = await runtime.expire_question(card_a, reason="timeout")

        assert isinstance(closed, CardClose)
        assert closed.applied is True
        assert closed.known is True
        assert closed.status == "expired"
        assert closed.reason == "timeout"

        row_a = await runtime.store.get_question(card_a)
        assert (row_a["status"], row_a["reason"]) == ("expired", "timeout")
        assert row_a["answers"] == [[]]
        row_b = await runtime.store.get_question(card_b)
        assert row_b["status"] == "pending"

        assert runtime.questions.pending_ids == [card_b]
        assert await runtime.list_questions(session) != []
        assert [item["id"] for item in await runtime.list_questions(session)] == [card_b]

        # A's waiter got the expiry (so the tool returns Unanswered), B's did not.
        outcome_a = await asyncio.wait_for(task_a, timeout=5)
        assert outcome_a.reason == "timeout"
        assert outcome_a.answers == [[]]
        assert not task_b.done()

        resolved = await _resolved(runtime)
        assert [item["request_id"] for item in resolved] == [card_a]
        assert resolved[0]["reason"] == "timeout"
        assert resolved[0]["by"] == "system"

        # Later expiry of B does not resurrect A.
        second = await runtime.expire_question(card_b, reason="aborted")
        assert second.applied is True
        assert second.reason == "aborted"
        assert [item["request_id"] for item in await _resolved(runtime)] == [card_a, card_b]
        assert (await runtime.store.get_question(card_a))["reason"] == "timeout"
        await asyncio.wait_for(task_b, timeout=5)
    finally:
        await runtime.stop()


# --------------------------------------------------------------- idempotence
async def test_expire_question_is_idempotent_and_reports_the_stored_state(tmp_path):
    runtime, session, card_a, card_b, task_a, _task_b = await _two_cards(tmp_path)
    try:
        first = await runtime.expire_question(card_a, reason="timeout")
        second = await runtime.expire_question(card_a, reason="aborted")

        # Second call is a no-op that tells the truth about the stored row.
        assert first.applied is True
        assert second.applied is False
        assert second.status == "expired"
        assert second.reason == "timeout"  # first writer wins, never rewritten
        assert len(await _resolved(runtime)) == 1

        # A card closed for real is reported as `resolved`, not as `expired`.
        await runtime.resolve_question(card_b, [["beta"]], by="web")
        again = await runtime.expire_question(card_b)
        assert again.applied is False
        assert again.status == "resolved"
        assert again.reason is None

        # A late answer to an expired card reads the stored row back.
        late = await runtime.resolve_question(card_a, [["src/b.py"]], by="web")
        assert late["status"] == "expired"
        assert late["answers"] == [[]]
        assert late["reason"] == "timeout"

        # And an unknown id is an outcome, not an exception (per-card API).
        ghost = await runtime.expire_question("qst_missing")
        assert ghost.applied is False
        assert ghost.known is False
        assert ghost.row is None
        assert ghost.status is None
        await asyncio.wait_for(task_a, timeout=5)
    finally:
        await runtime.stop()


async def test_unknown_id_is_404_for_resolve_and_an_outcome_for_expire(tmp_path):
    """Unknown id: resolve raises ``404 unknown_question``; expire reports ``known=False``.

    Single source of truth: ``docs/protocol/contract-v1.md`` §40.4「两种未知 id」
    — change that section whenever this test's citation or expectation changes.
    """
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    try:
        with pytest.raises(QuestionNotFound):
            await runtime.resolve_question("qst_missing", [["src/a.py"]], by="web")
        # The sweep half: same unknown id, an outcome instead of an exception.
        ghost = await runtime.expire_question("qst_missing")
        assert ghost.applied is False
        assert ghost.known is False
        assert ghost.status is None
    finally:
        await runtime.stop()


async def test_expire_question_can_close_a_card_without_a_waiter(tmp_path):
    """A row left pending by a dead process is closable by id, one at a time."""
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    try:
        session = await runtime.create_session("orphans")
        other = await runtime.create_session("untouched")
        for card_id, sid in (("qst_one", session.id), ("qst_two", other.id)):
            await runtime.store.insert_question(
                {
                    "id": card_id,
                    "session": sid,
                    "message_id": "msg_1",
                    "tool_call_id": "call_q1",
                    "questions": normalize_questions(QUESTIONS),
                    "status": "pending",
                    "created_at": "2026-12-13T00:00:00+00:00",
                    "expires_at": "2026-12-13T00:30:00+00:00",
                }
            )

        closed = await runtime.expire_question("qst_one", reason="restart")
        assert closed.applied is True
        assert (await runtime.store.get_question("qst_one"))["status"] == "expired"
        # The other session's card is untouched: this is the whole point.
        assert (await runtime.store.get_question("qst_two"))["status"] == "pending"
        assert runtime.questions.pending_count == 0

        resolved = await _resolved(runtime)
        assert [item["request_id"] for item in resolved] == ["qst_one"]
        assert resolved[0]["reason"] == "restart"
    finally:
        await runtime.stop()


# ------------------------------------------------------------- reason hygiene
async def test_client_reason_must_be_no_channel(tmp_path):
    """``resolve_question`` only accepts the caller-owned reason (§40.4)."""
    runtime, session, card_a, card_b, task_a, _task_b = await _two_cards(tmp_path)
    try:
        for forged in ("timeout", "aborted", "restart", "loop", "no_channel_ish", ""):
            with pytest.raises(QuestionValidationError):
                await runtime.resolve_question(card_a, [[]], by="cli", reason=forged)
        # A refused reason decides nothing and announces nothing.
        assert (await runtime.store.get_question(card_a))["status"] == "pending"
        assert await _resolved(runtime) == []

        closed = await runtime.resolve_question(card_a, [[]], by="cli", reason="no_channel")
        assert closed["status"] == "expired"
        assert closed["reason"] == "no_channel"
        assert closed["answers"] == [[]]
        outcome = await asyncio.wait_for(task_a, timeout=5)
        assert outcome.answers == [[]]
        # T888/§40.5: a client-declared `no_channel` is an environment fact,
        # the single whitelisted reason the model may read.
        assert outcome.reason == "no_channel"
        # The sibling card is untouched by A's closure.
        assert [item["id"] for item in await runtime.list_questions(session)] == [card_b]
    finally:
        await runtime.stop()


async def test_client_no_channel_reaches_the_model_only_as_the_whitelisted_fact(tmp_path):
    """T888 option A: ``no_channel`` is the only reason the model may read.

    Row + event keep the ledger fact; the model-facing tool result renders it as
    ``Unanswered (no channel)``; the provider request body carries that phrase.
    Declined (empty answer, no reason) and timeout never get a suffix.
    """
    provider = EchoProvider(
        [
            tool_turn(call("question", {"questions": QUESTIONS}, id="call_q1"), text="asking"),
            text_turn("carry on"),
        ]
    )
    runtime = SqliteRuntime(tmp_path / "nini.db", workspace=tmp_path / "ws", provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session("no-reason")
        await runtime.prompt(session.id, "ask me")
        await wait_until(lambda: runtime.questions.pending_count == 1, timeout=10)
        card = runtime.questions.pending_ids[0]

        await runtime.resolve_question(card, [[]], by="cli", reason="no_channel")
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)

        # 1. the reason *is* in the ledger, twice over (event + row).
        resolved = await _resolved(runtime)
        assert [item["reason"] for item in resolved] == ["no_channel"]
        assert (await runtime.store.get_question(card))["reason"] == "no_channel"

        # 2. the tool result the model saw renders the environment fact, and
        #    nothing else (no declined/timeout suffix).
        results = [
            event_data(event)
            for event in await runtime.replay(0)
            if event_type(event) == "tool.result"
        ]
        assert results and "Unanswered (no channel)" in results[-1]["output"]
        assert "(timeout)" not in results[-1]["output"]
        assert "declined" not in results[-1]["output"]

        # 3. the provider request body (system prompt, conversation, tool
        #    result) carries the whitelisted phrase; the enum spelling never
        #    leaks onto the wire.
        assert provider.calls, "the provider was never called"
        # The environment block legitimately names the workspace path, and
        # pytest's tmp_path includes the test function name (`no_channel`).
        # Normalise that one path before asserting the enum spelling never leaks.
        workspace_path = str((tmp_path / "ws").resolve())
        for messages in provider.calls:
            body = json.dumps(messages, ensure_ascii=False).replace(workspace_path, "<workspace>")
            for prefix in (str(tmp_path), str(tmp_path.resolve())):
                body = body.replace(prefix, "<tmp>")
            assert "no_channel" not in body
            system = next((m for m in messages if m.get("role") == "system"), {})
            system_text = str(system.get("content") or "").replace(workspace_path, "<workspace>")
            for prefix in (str(tmp_path), str(tmp_path.resolve())):
                system_text = system_text.replace(prefix, "<tmp>")
            assert "no_channel" not in system_text
            assert "Unanswered (no channel)" not in system_text
        body = json.dumps(provider.calls, ensure_ascii=False)
        assert "Unanswered (no channel)" in body
        assert "Unanswered (timeout)" not in body
        assert "(declined)" not in body

        # 4. stored messages/parts carry the same model-facing text (a replay
        #    renders it identically), never the enum spelling.
        for message in await runtime.store.list_messages(session.id, limit=1000):
            assert "no_channel" not in json.dumps(message, ensure_ascii=False, default=str)
        for part in await runtime.store.list_parts_for_session(session.id):
            assert "no_channel" not in json.dumps(part, ensure_ascii=False, default=str)
        parts = await runtime.store.list_parts_for_session(session.id)
        assert "Unanswered (no channel)" in json.dumps(parts, ensure_ascii=False, default=str)
    finally:
        await runtime.stop()
