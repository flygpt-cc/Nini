"""``question.requested`` inside the turn loop (``nini run`` / ``nini attach``).

The event must be answered from the CLI exactly once, must keep the turn alive
(like ``permission.requested`` does), and — the rule that is easiest to get
wrong — an unattended client must answer **immediately** instead of waiting for
input nobody can provide.
"""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
from nini_cli.events import EventPrinter
from nini_cli.questions import QuestionBroker
from nini_cli.turn import run_turn
from nini_client import NiniClient

pytestmark = [pytest.mark.asyncio, pytest.mark.respx(assert_all_called=False)]

SESSION: dict[str, Any] = {"id": "ses_1", "title": "t", "status": "idle"}

QUESTION: dict[str, Any] = {
    "id": "qst_1",
    "session": "ses_1",
    "tool_call_id": "call_1",
    "created_at": "2026-12-13T00:00:00Z",
    "expires_at": None,
    "questions": [
        {
            "header": "Deploy",
            "question": "Which environment should I deploy to?",
            "options": [
                {"label": "Staging (Recommended)", "description": "safe"},
                {"label": "Production", "description": "users see it"},
            ],
            "multiple": False,
        }
    ],
}


def requested(request: dict[str, Any], seq: int) -> dict[str, Any]:
    return {
        "v": 1,
        "seq": seq,
        "ts": "2026-12-13T00:00:00.000Z",
        "type": "question.requested",
        "session": "ses_1",
        "data": {"request": request},
    }


def tail(seq: int) -> list[dict[str, Any]]:
    """The rest of the turn after the tool ran."""

    return [
        {
            "v": 1,
            "seq": seq,
            "ts": "2026-12-13T00:00:01.000Z",
            "type": "message.completed",
            "session": "ses_1",
            "data": {"message_id": "msg_b", "usage": {"input_tokens": 1, "output_tokens": 5}},
        },
        {
            "v": 1,
            "seq": seq + 1,
            "ts": "2026-12-13T00:00:02.000Z",
            "type": "session.updated",
            "session": "ses_1",
            "data": {"session": {"id": "ses_1", "status": "idle"}},
        },
    ]


def wire(respx_mock, server) -> None:  # type: ignore[no-untyped-def]
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 5})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": "msg_user"})
    )
    return base


async def test_question_is_answered_and_the_turn_continues(respx_mock, ws_server) -> None:
    server = ws_server([requested(QUESTION, 6), {"$gate": True}, *tail(7)])
    base = wire(respx_mock, server)
    bodies: list[dict[str, Any]] = []

    def answer(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        server.release()
        return httpx.Response(200, json={"ok": True, "status": "resolved"})

    route = respx_mock.post(f"{base}/api/questions/qst_1").mock(side_effect=answer)

    async def reader(prompt: str) -> str | None:
        return "1"  # pick the first option

    async with NiniClient(base, token="tok") as client:
        result = await run_turn(
            client,
            "ses_1",
            "hi",
            EventPrinter(mode="live"),
            questions=QuestionBroker(interactive=True, reader=reader, notice=lambda _t: None),
        )

    assert bodies == [{"answers": [["Staging (Recommended)"]], "by": "cli"}]
    assert route.called
    assert result.status == "done"
    assert result.questions == [
        {"request_id": "qst_1", "answers": [["Staging (Recommended)"]], "reason": None}
    ]


async def test_unattended_answers_immediately_without_waiting(
    respx_mock, ws_server, capsys
) -> None:
    """No TTY → empty answers, request ``no_channel``, and never block the turn."""

    server = ws_server([requested(QUESTION, 6), *tail(7)])
    base = wire(respx_mock, server)
    bodies: list[dict[str, Any]] = []
    respx_mock.post(f"{base}/api/questions/qst_1").mock(
        side_effect=lambda request: (
            bodies.append(json.loads(request.content))
            or httpx.Response(200, json={"ok": True, "status": "resolved"})
        )
    )

    async with NiniClient(base, token="tok") as client:
        result = await run_turn(
            client,
            "ses_1",
            "hi",
            EventPrinter(mode="live"),
            questions=QuestionBroker(interactive=False),
        )

    # §40.4 (T813): the submission declares why the answers are empty, so the
    # row is stored `expired` instead of "the user picked nothing".
    assert bodies == [{"answers": [[]], "by": "cli", "reason": "no_channel"}]
    assert result.status == "done"
    assert result.elapsed < 3.0  # no 30 s prompt, no 1800 s wait
    assert result.questions == [{"request_id": "qst_1", "answers": [[]], "reason": "no_channel"}]
    err = capsys.readouterr().err
    assert "本题未回答，原因：没人被问过（无人值守 / 无可用通道）" in err
    assert "Which environment should I deploy to?" in err


async def test_a_replayed_request_is_answered_once(respx_mock, ws_server) -> None:
    server = ws_server([requested(QUESTION, 6), requested(QUESTION, 7), *tail(8)])
    base = wire(respx_mock, server)
    posts: list[dict[str, Any]] = []
    respx_mock.post(f"{base}/api/questions/qst_1").mock(
        side_effect=lambda request: (
            posts.append(json.loads(request.content))
            or httpx.Response(200, json={"ok": True, "status": "resolved"})
        )
    )

    async with NiniClient(base, token="tok") as client:
        result = await run_turn(client, "ses_1", "hi", EventPrinter(mode="live"))

    assert len(posts) == 1  # 幂等 on our side too: one answer per request id
    assert result.status == "done"


async def test_cancelled_card_sends_nothing_and_the_turn_survives(respx_mock, ws_server) -> None:
    """Ctrl-C while the card is up = 「收起」, not an answer and not a refusal."""

    import asyncio

    server = ws_server([requested(QUESTION, 6), {"$gate": True}, *tail(7)])
    base = wire(respx_mock, server)
    sent: list[dict[str, Any]] = []
    respx_mock.post(f"{base}/api/questions/qst_1").mock(
        side_effect=lambda request: (
            sent.append(json.loads(request.content))
            or httpx.Response(200, json={"ok": True, "status": "resolved"})
        )
    )

    async def reader(prompt: str) -> str | None:
        task = asyncio.current_task()
        assert task is not None
        task.cancel()
        await asyncio.sleep(0)
        return "1"

    async with NiniClient(base, token="tok") as client:
        result = await run_turn(
            client,
            "ses_1",
            "hi",
            EventPrinter(mode="live"),
            questions=QuestionBroker(interactive=True, reader=reader, notice=lambda _t: None),
        )

    assert sent == []  # nothing was submitted
    assert [item["reason"] for item in result.questions] == ["aborted"]
    assert result.status == "done"  # and the turn was not torn down


async def test_question_resolved_closes_the_card_without_a_second_answer(
    respx_mock, ws_server
) -> None:
    """Another client answered first: the CLI must not answer on top of it."""

    events = [
        requested(QUESTION, 6),
        {
            "v": 1,
            "seq": 7,
            "ts": "2026-12-13T00:00:01.000Z",
            "type": "question.resolved",
            "session": "ses_1",
            "data": {
                "request_id": "qst_1",
                "answers": [["Production"]],
                "by": "web",
                "tool_call_id": "call_1",
                "reason": None,
            },
        },
        *tail(8),
    ]
    server = ws_server(events)
    base = wire(respx_mock, server)
    posts: list[dict[str, Any]] = []
    respx_mock.post(f"{base}/api/questions/qst_1").mock(
        side_effect=lambda request: (
            posts.append(json.loads(request.content))
            or httpx.Response(200, json={"ok": True, "status": "resolved"})
        )
    )

    async def reader(prompt: str) -> str | None:
        return "1"

    async with NiniClient(base, token="tok") as client:
        result = await run_turn(
            client,
            "ses_1",
            "hi",
            EventPrinter(mode="live"),
            questions=QuestionBroker(interactive=True, reader=reader, notice=lambda _t: None),
        )

    # The CLI answered once (its own card) and the resolution is recorded; the
    # important part is that `question.resolved` never re-sends anything.
    assert len(posts) == 1
    assert result.status == "done"
