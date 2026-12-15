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
