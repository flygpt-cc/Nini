"""T931 — a publish failure must never strand a question waiter.

``resolve_question`` and ``_close_card`` used to order the write, the
``question.resolved`` publish, and the waiter wake as::

    write -> await bus.publish(...) -> questions.resolve()/expire()

so the event store throwing (a closed bus, a busy/full event table) skipped the
wake entirely: the row was already closed, but the tool call stayed parked
until the 1800 s deadline and the model then saw ``Unanswered/timeout`` for a
card the ledger said was answered. The contract (§40.3/§40.5) promises exactly
one event, not that the event is a precondition for waking the waiter; the
write is the single-shot authority and the wake only reads that decision.
"""

from __future__ import annotations

import asyncio
import logging

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime
from nini_core.question import QUESTION_SETTLE_TOTALS, QuestionManager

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
ANSWER = [["src/a.py"]]


class _BrokenPublish(RuntimeError):
    """What a closed / refusing event bus throws from ``publish``."""


async def _open_card(runtime: SqliteRuntime):
    session = await runtime.create_session("publish-resilience")
    task = asyncio.create_task(
        runtime.questions.request(
            session=session.id,
            questions=QUESTIONS,
            tool_call_id="call_publish",
            timeout=1800.0,
        )
    )
    await wait_until(lambda: runtime.questions.pending_count == 1)
    return runtime.questions.pending_ids[0], task


async def _break_question_publish(runtime: SqliteRuntime, monkeypatch: pytest.MonkeyPatch):
    real = runtime.bus.publish
    attempts: list[str] = []

    async def publish(kind, session=None, data=None, **kwargs):
        if kind == "question.resolved":
            attempts.append(kind)
            raise _BrokenPublish("event store refused question.resolved")
        return await real(kind, session, data, **kwargs)

    monkeypatch.setattr(runtime.bus, "publish", publish)
    return attempts


async def test_resolve_question_wakes_the_waiter_even_when_publish_raises(
    tmp_path, monkeypatch, caplog
):
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    try:
        card, task = await _open_card(runtime)
        attempts = await _break_question_publish(runtime, monkeypatch)

        with caplog.at_level(logging.WARNING, logger="nini_core.runtime"):
            row = await runtime.resolve_question(card, ANSWER, by="web")

        # The row write is authoritative; the failed publish is logged, not fatal.
        assert (row["status"], row["by"], row["answers"]) == ("resolved", "web", ANSWER)
        assert attempts == ["question.resolved"]
        assert "question.resolved" in caplog.text

        outcome = await asyncio.wait_for(task, timeout=5)
        assert (outcome.by, outcome.answers, outcome.reason) == ("web", ANSWER, None)
        assert runtime.questions.pending_count == 0
    finally:
        await runtime.stop()


async def test_expire_question_wakes_the_waiter_even_when_publish_raises(
    tmp_path, monkeypatch, caplog
):
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    try:
        card, task = await _open_card(runtime)
        attempts = await _break_question_publish(runtime, monkeypatch)

        with caplog.at_level(logging.WARNING, logger="nini_core.runtime"):
            closed = await runtime.expire_question(card, reason="timeout")

        assert closed.applied is True
        assert closed.status == "expired"
        assert attempts == ["question.resolved"]
        assert "question.resolved" in caplog.text

        outcome = await asyncio.wait_for(task, timeout=5)
        assert (outcome.by, outcome.reason, outcome.answers) == ("system", "timeout", [[]])
        assert runtime.questions.pending_count == 0
    finally:
        await runtime.stop()


# ----------------------------------------- T914/T921 read-back failure counter
async def test_a_failed_write_with_a_failed_read_back_is_counted_not_silent(caplog):
    """T921 (option B): T914's UNKNOWN branch stays silent, but is observable.

    Write raises *and* the read-back raises, so ``settle_conditionally`` cannot
    tell whether the row is still open (``UNKNOWN``). It still must not announce
    (a second event is unrepairable), but it now increments
    ``QUESTION_SETTLE_TOTALS["question.settle_unwritten"]`` and emits a
    grep-able ``question.settle_unwritten{...}`` warning so operators can see
    cards left for the next sweep without a daemon restart.
    """
    published: list[tuple[str, dict]] = []

    async def publish(kind, session, data):
        published.append((kind, data))
        return 0

    async def persist_resolved(request_id, answers, by, reason, status):
        raise _BrokenPublish("database is locked (simulated write failure)")

    async def get_question(question_id):
        raise _BrokenPublish("database is locked (simulated read-back failure)")

    manager = QuestionManager(
        publish=publish,
        persist_resolved=persist_resolved,
        get_question=get_question,
        timeout=0.05,
    )
    before = QUESTION_SETTLE_TOTALS["question.settle_unwritten"]
    with caplog.at_level(logging.WARNING, logger="nini_core.question"):
        outcome = await asyncio.wait_for(
            manager.request(session="ses_unwritten", questions=QUESTIONS, tool_call_id="call_u"),
            timeout=5,
        )

    assert outcome.reason == "timeout"
    assert QUESTION_SETTLE_TOTALS["question.settle_unwritten"] == before + 1
    assert "question.settle_unwritten" in caplog.text
    # Silence on the event ledger: one request event, no false resolution.
    assert [kind for kind, _ in published] == ["question.requested"]
    assert manager.pending_count == 0
