"""T813 — the CLI must say *why* a decision card went unanswered.

An empty answer and "nobody was ever asked" are different facts (contract
§40.2), and until now the CLI collapsed both into a silent empty card: the
reader saw 「空答案」 and could not tell

* 「有人被问了，但他没选」 (asked, declined), from
* 「根本没有人被问过」 (unattended / no channel at all).

The three copies are fixed by the task:

* ``no_channel`` → 「没人被问过（无人值守 / 无可用通道）」
* ``timeout``    → 「等待超时」
* declined / the reader skipped every question → 「已询问，未选择」

and a missing `reason` must say 「原因未知」 — **never** be guessed into
`no_channel` (that is the exact lie §40.3 tells clients not to render).
"""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
from nini_cli.app import app
from nini_cli.events import EventPrinter
from nini_cli.i18n import CATALOG
from nini_cli.questions import (
    MISSING,
    QuestionBroker,
    reason_text,
    unanswered_resolution_text,
    unanswered_text,
)
from nini_cli.turn import run_turn
from nini_client import NiniClient
from support import (
    FakeClient,
    UngatedFakeClient,
    env_for,
    event,
    mock_session_run,
    settle,
    tui,
)
from typer.testing import CliRunner

runner = CliRunner()

REQUEST: dict[str, Any] = {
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

PICKED = "本题未回答"
NOBODY = "没人被问过"
TIMEOUT = "等待超时"
DECLINED = "已询问，未选择"
UNKNOWN = "原因未知"
LOCAL_TIMEOUT = "本地等待超时"


# ------------------------------------------------------------------- mapping
def test_each_known_reason_has_its_own_sentence() -> None:
    assert NOBODY in reason_text("no_channel")
    assert "无人值守" in reason_text("no_channel")
    assert reason_text("timeout") == TIMEOUT
    assert reason_text("declined") == DECLINED
    # Contract §40.2 case 1: the reader looked and chose nothing.
    assert reason_text(None) == DECLINED
    # §40.5: a /loop bypass never consults a human either.
    assert NOBODY in reason_text("loop")


def test_a_missing_or_unknown_reason_is_never_guessed() -> None:
    """No field at all ≠ no_channel: say 「原因未知」 and stop there."""

    assert reason_text() == UNKNOWN  # the sentinel means "the field was absent"
    assert reason_text(MISSING) == UNKNOWN
    assert reason_text("no_channel_ish") == UNKNOWN
    assert reason_text("") == UNKNOWN
    # The unknown copy must not borrow either of the two answerable sentences.
    assert NOBODY not in reason_text() and DECLINED not in reason_text()


def test_the_unanswered_block_states_the_reason_and_keeps_the_question() -> None:
    text = unanswered_text(REQUEST, reason="no_channel")

    assert f"{PICKED}，原因：{NOBODY}" in text
    assert "Which environment should I deploy to?" in text
    assert UNKNOWN not in text


def test_the_reason_keys_are_translated() -> None:
    for key in (
        "cli.question.unanswered",
        "cli.question.reason.noChannel",
        "cli.question.reason.timeout",
        "cli.question.reason.declined",
        "cli.question.reason.unknown",
    ):
        assert key in CATALOG, key
        zh, en = CATALOG[key]
        assert zh.strip() and en.strip(), key
    assert "{reason}" in CATALOG["cli.question.unanswered"][0]


# ------------------------------------------------------- broker (line mode)
def reader_that_must_not_be_called(*_args: Any) -> Any:
    async def reader(prompt: str) -> str | None:
        raise AssertionError(f"a client without a channel must not read: {prompt!r}")

    return reader


@pytest.mark.asyncio
async def test_non_interactive_run_says_nobody_was_asked(capsys) -> None:
    broker = QuestionBroker(interactive=False, reader=reader_that_must_not_be_called())

    outcome = await broker.decide(REQUEST)

    assert (outcome.answers, outcome.reason) == ([[]], "no_channel")
    assert outcome.delivers is True  # still submitted: the exit-code path is untouched
    err = capsys.readouterr().err
    assert f"{PICKED}，原因：{NOBODY}" in err
    assert "Which environment should I deploy to?" in err  # the original text travels


@pytest.mark.asyncio
async def test_yes_is_no_channel_too_and_says_nobody_was_asked(capsys) -> None:
    broker = QuestionBroker(
        interactive=True, allow_all=True, reader=reader_that_must_not_be_called()
    )

    outcome = await broker.decide(REQUEST)

    assert (outcome.answers, outcome.reason) == ([[]], "no_channel")
    assert NOBODY in capsys.readouterr().err


@pytest.mark.asyncio
async def test_a_reader_that_skips_says_asked_but_not_chosen(capsys) -> None:
    """A TTY existed and the human pressed Enter: 「已询问，未选择」, not 「没人被问过」."""

    async def reader(prompt: str) -> str | None:
        return ""

    broker = QuestionBroker(interactive=True, reader=reader)

    outcome = await broker.decide(REQUEST)

    assert outcome.answers == [[]]
    assert outcome.reason is None  # nothing failed: this is a normal "declined"
    err = capsys.readouterr().err
    assert f"{PICKED}，原因：{DECLINED}" in err
    assert NOBODY not in err
    assert UNKNOWN not in err


@pytest.mark.asyncio
async def test_a_reader_timeout_says_local_timeout_not_declined(capsys) -> None:
    """T893: the local wait cap expiring is 「本地等待超时」, not 「已询问，未选择」.

    Both are unanswered, but one means "the human looked and picked nothing"
    and the other means "we stopped waiting before any answer arrived".
    """

    async def reader(prompt: str) -> str | None:
        return None

    broker = QuestionBroker(interactive=True, reader=reader)

    outcome = await broker.decide(REQUEST)

    assert (outcome.answers, outcome.reason) == ([[]], "local_timeout")
    assert outcome.delivers is False
    local = reason_text("local_timeout")
    assert LOCAL_TIMEOUT in local
    assert NOBODY not in local and DECLINED not in local
    err = capsys.readouterr().err
    assert f"{PICKED}，原因：{LOCAL_TIMEOUT}" in err
    assert DECLINED not in err


@pytest.mark.asyncio
async def test_cancelling_the_prompt_stays_declined_not_local_timeout(capsys) -> None:
    """Ctrl-C is the human declining, so it keeps 「已询问，未选择」."""

    import asyncio

    async def reader(prompt: str) -> str | None:
        task = asyncio.current_task()
        assert task is not None
        task.cancel()
        await asyncio.sleep(0)
        return "1"

    broker = QuestionBroker(interactive=True, reader=reader)

    outcome = await broker.decide(REQUEST)

    assert outcome.reason == "aborted"
    assert outcome.delivers is False
    err = capsys.readouterr().err
    assert f"{PICKED}，原因：{DECLINED}" in err
    assert NOBODY not in err and LOCAL_TIMEOUT not in err


@pytest.mark.asyncio
async def test_an_answered_card_says_nothing_about_being_unanswered(capsys) -> None:
    async def reader(prompt: str) -> str | None:
        return "1"

    broker = QuestionBroker(interactive=True, reader=reader)

    outcome = await broker.decide(REQUEST)

    assert outcome.answers == [["Staging (Recommended)"]]
    assert PICKED not in capsys.readouterr().err


# ------------------------------------------------------- resolution payloads
def test_a_resolution_without_a_reason_is_reported_as_unknown() -> None:
    """An absent ``reason`` key is *not* ``no_channel`` — do not guess (§40.3)."""

    text = unanswered_resolution_text({"answers": [[]], "by": "system"})

    assert text is not None
    assert UNKNOWN in text
    assert NOBODY not in text and DECLINED not in text


def test_a_resolved_event_with_a_reason_says_it() -> None:
    assert TIMEOUT in (unanswered_resolution_text({"reason": "timeout", "answers": [[]]}) or "")
    assert NOBODY in (
        unanswered_resolution_text({"reason": "no_channel", "by": "web", "answers": [[]]}) or ""
    )
    # Explicit null = the human looked and picked nothing.
    assert DECLINED in (unanswered_resolution_text({"reason": None, "answers": [[]]}) or "")


def test_a_resolution_that_carries_a_label_is_not_rendered_as_unanswered() -> None:
    """The answered path stays 「已由 web 回答」 — an answer is a different fact."""

    assert unanswered_resolution_text({"reason": "timeout", "answers": [["Production"]]}) is None


# ------------------------------------------------------------ turn-level path
def requested(request: dict[str, Any], seq: int) -> dict[str, Any]:
    return {
        "v": 1,
        "seq": seq,
        "ts": "2026-12-13T00:00:00.000Z",
        "type": "question.requested",
        "session": "ses_1",
        "data": {"request": request},
    }


def resolved(seq: int, **data: Any) -> dict[str, Any]:
    payload = {"request_id": "qst_1", "answers": [[]], "by": "system", "tool_call_id": "call_1"}
    payload.update(data)
    return {
        "v": 1,
        "seq": seq,
        "ts": "2026-12-13T00:00:01.000Z",
        "type": "question.resolved",
        "session": "ses_1",
        "data": payload,
    }


def tail(seq: int) -> list[dict[str, Any]]:
    return [
        {
            "v": 1,
            "seq": seq,
            "ts": "2026-12-13T00:00:02.000Z",
            "type": "message.completed",
            "session": "ses_1",
            "data": {"message_id": "msg_b", "usage": {"input_tokens": 1, "output_tokens": 2}},
        },
        {
            "v": 1,
            "seq": seq + 1,
            "ts": "2026-12-13T00:00:03.000Z",
            "type": "session.updated",
            "session": "ses_1",
            "data": {"session": {"id": "ses_1", "status": "idle"}},
        },
    ]


def wire(respx_mock, server) -> str:  # type: ignore[no-untyped-def]
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": {"id": "ses_1"}, "last_seq": 3})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": "msg_user"})
    )
    return base


@pytest.mark.asyncio
@pytest.mark.respx(assert_all_called=False)
async def test_a_timeout_event_says_it_timed_out(respx_mock, ws_server, capsys) -> None:
    server = ws_server([resolved(4, reason="timeout"), *tail(5)])
    base = wire(respx_mock, server)

    async with NiniClient(base, token="tok") as client:
        result = await run_turn(client, "ses_1", "hi", EventPrinter(mode="live"))

    assert result.status == "done"
    assert TIMEOUT in capsys.readouterr().out


@pytest.mark.asyncio
@pytest.mark.respx(assert_all_called=False)
async def test_no_channel_from_another_client_is_not_called_an_answer(
    respx_mock, ws_server, capsys
) -> None:
    """§40.3: render by reason, not by `by` — an expired card is not 「被别人答了」."""

    server = ws_server([resolved(4, reason="no_channel", by="web"), *tail(5)])
    base = wire(respx_mock, server)

    async with NiniClient(base, token="tok") as client:
        await run_turn(client, "ses_1", "hi", EventPrinter(mode="live"))

    out = capsys.readouterr().out
    assert NOBODY in out
    assert "问题已由 web 回答" not in out


@pytest.mark.asyncio
@pytest.mark.respx(assert_all_called=False)
async def test_a_resolution_with_no_reason_field_says_unknown(
    respx_mock, ws_server, capsys
) -> None:
    server = ws_server([resolved(4), *tail(5)])  # no `reason` key at all
    base = wire(respx_mock, server)

    async with NiniClient(base, token="tok") as client:
        await run_turn(client, "ses_1", "hi", EventPrinter(mode="live"))

    out = capsys.readouterr().out
    assert UNKNOWN in out
    assert NOBODY not in out


@pytest.mark.asyncio
@pytest.mark.respx(assert_all_called=False)
async def test_an_answered_resolution_still_names_the_other_client(
    respx_mock, ws_server, capsys
) -> None:
    server = ws_server(
        [
            requested(REQUEST, 4),
            {"$gate": True},
            resolved(5, answers=[["Production"]], by="web"),
            *tail(6),
        ]
    )
    base = wire(respx_mock, server)
    respx_mock.post(f"{base}/api/questions/qst_1").mock(
        side_effect=lambda request: (
            server.release() or httpx.Response(200, json={"ok": True, "status": "resolved"})
        )
    )

    async def reader(prompt: str) -> str | None:
        return "1"

    async with NiniClient(base, token="tok") as client:
        await run_turn(
            client,
            "ses_1",
            "hi",
            EventPrinter(mode="live"),
            questions=QuestionBroker(interactive=True, reader=reader, notice=lambda _t: None),
        )

    out = capsys.readouterr().out
    assert "问题已由 web 回答" in out
    assert UNKNOWN not in out


# ------------------------------------------------------------- end to end
def question_turn_events() -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    seq = 0

    def add(type_: str, data: dict[str, Any]) -> None:
        nonlocal seq
        seq += 1
        events.append(event(seq, type_, data=data))

    add("message.created", {"message": {"id": "msg_a", "session": "ses_1", "role": "assistant"}})
    add("part.delta", {"message_id": "msg_a", "part_id": "prt_1", "delta": "checking"})
    add(
        "message.completed",
        {"message_id": "msg_a", "usage": {"input_tokens": 3, "output_tokens": 4}},
    )
    add("question.requested", {"request": REQUEST})
    events.append({"$gate": True})
    add(
        "message.completed",
        {"message_id": "msg_b", "usage": {"input_tokens": 1, "output_tokens": 2}},
    )
    add("session.updated", {"session": {"id": "ses_1", "status": "idle"}})
    return events


@pytest.mark.respx(assert_all_called=False)
def test_run_yes_submits_no_channel_and_keeps_its_exit_code(
    respx_mock, ws_server, tmp_path
) -> None:
    server = ws_server(question_turn_events())
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)
    bodies: list[dict[str, Any]] = []

    def answer(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        server.release()
        return httpx.Response(200, json={"ok": True, "status": "expired"})

    respx_mock.post(f"{base}/api/questions/qst_1").mock(side_effect=answer)

    result = runner.invoke(
        app, ["run", "hi", "--session", "ses_1", "--yes"], env=env_for(tmp_path, base)
    )

    assert result.exit_code == 0, result.stdout + result.stderr
    # §40.4: the client declares why — the row becomes `expired`, not "resolved".
    assert bodies == [{"answers": [[]], "by": "cli", "reason": "no_channel"}]
    combined = result.stdout + result.stderr
    assert f"{PICKED}，原因：{NOBODY}" in combined


@pytest.mark.respx(assert_all_called=False)
def test_run_json_keeps_stdout_parseable_and_carries_the_reason(
    respx_mock, ws_server, tmp_path
) -> None:
    server = ws_server(question_turn_events())
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)
    respx_mock.post(f"{base}/api/questions/qst_1").mock(
        side_effect=lambda request: (
            server.release() or httpx.Response(200, json={"ok": True, "status": "expired"})
        )
    )

    result = runner.invoke(
        app, ["run", "hi", "--session", "ses_1", "--json"], env=env_for(tmp_path, base)
    )

    assert result.exit_code == 0, result.stdout + result.stderr
    records = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
    record = next(item for item in records if item["type"] == "nini.question")
    assert record["data"]["reason"] == "no_channel"
    assert record["data"]["answers"] == [[]]
    # The human sentence stays on stderr: stdout is NDJSON and only NDJSON.
    assert NOBODY not in result.stdout
    assert NOBODY in result.stderr


# ------------------------------------------------------------------- TUI half
class QuestionClient(UngatedFakeClient):
    def __init__(self, **kwargs: Any) -> None:
        kwargs.setdefault("capabilities", ["questions"])
        super().__init__(**kwargs)


def requested_event(request: dict[str, Any]) -> dict[str, Any]:
    return {"type": "question.requested", "data": {"request": request}}


def resolved_event(**data: Any) -> dict[str, Any]:
    payload = {
        "request_id": "qst_1",
        "answers": [[]],
        "by": "system",
        "tool_call_id": "call_1",
    }
    payload.update(data)
    return {"type": "question.resolved", "data": payload}


async def push(fake: FakeClient, pilot: Any, *events: dict[str, Any]) -> None:
    fake.push(*[fake.make(str(item["type"]), dict(item["data"])) for item in events])
    await settle(pilot, 0.12)


@pytest.mark.asyncio
async def test_tui_says_nobody_was_asked_when_the_card_expires_without_a_channel() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app_, pilot):
        await push(fake, pilot, requested_event(REQUEST))
        assert app_.question_bar.visible_state is True

        await push(fake, pilot, resolved_event(reason="no_channel"))

        assert app_.question_bar.visible_state is False
        text = app_.transcript.visible_text(40)
        assert NOBODY in text


@pytest.mark.asyncio
async def test_tui_says_timeout_instead_of_silently_emptying_the_card() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app_, pilot):
        await push(fake, pilot, requested_event(REQUEST))

        await push(fake, pilot, resolved_event(reason="timeout"))

        assert TIMEOUT in app_.transcript.visible_text(40)


@pytest.mark.asyncio
async def test_tui_says_declined_when_the_card_is_resolved_with_empty_answers() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app_, pilot):
        await push(fake, pilot, requested_event(REQUEST))

        await push(fake, pilot, resolved_event(reason=None, by="web"))

        text = app_.transcript.visible_text(40)
        assert DECLINED in text
