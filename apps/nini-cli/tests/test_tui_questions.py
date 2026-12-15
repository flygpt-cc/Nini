"""The decision card in the TUI (contract §40): keys, queue order, capability bit.

Driven through `pilot.press` exactly like a person at the keyboard, because the
two rules that break in real terminals are focus-related: a digit must pick an
option instead of being typed into the prompt, and `Esc` must collapse the card
instead of aborting the turn.
"""

from __future__ import annotations

from typing import Any

import pytest
from nini_cli.tui.widgets import PromptArea
from support import (
    UngatedFakeClient,
    settle,
    tui,
)

pytestmark = pytest.mark.asyncio


def question(id_: str = "qst_1", **overrides: Any) -> dict[str, Any]:
    request: dict[str, Any] = {
        "id": id_,
        "session": "ses_1",
        "tool_call_id": "call_1",
        "created_at": "2026-12-13T00:00:00Z",
        "expires_at": None,
        "questions": [
            {
                "header": "Deploy",
                "question": "Which environment should I deploy to?",
                "options": [
                    {"label": "Staging (Recommended)", "description": "safe, fast"},
                    {"label": "Production", "description": "users see it"},
                ],
                "multiple": False,
            }
        ],
    }
    request.update(overrides)
    return request


MULTI: dict[str, Any] = {
    "id": "qst_m",
    "session": "ses_1",
    "questions": [
        {
            "header": "Checks",
            "question": "Which checks should run?",
            "options": [
                {"label": "Lint", "description": ""},
                {"label": "Types", "description": ""},
                {"label": "Tests", "description": ""},
            ],
            "multiple": True,
        }
    ],
}

TWO_QUESTIONS: dict[str, Any] = {
    "id": "qst_two",
    "session": "ses_1",
    "questions": [
        {
            "header": "One",
            "question": "first?",
            "options": [{"label": "A", "description": ""}, {"label": "B", "description": ""}],
            "multiple": False,
        },
        {
            "header": "Two",
            "question": "second?",
            "options": [{"label": "C", "description": ""}],
            "multiple": True,
        },
    ],
}


class QuestionClient(UngatedFakeClient):
    """The protocol double plus the one route this card writes to."""

    def __init__(self, **kwargs: Any) -> None:
        kwargs.setdefault("capabilities", ["questions"])
        super().__init__(**kwargs)
        self.answered: list[tuple[str, list[list[str]]]] = []
        self.answer_fails = False

    async def resolve_question(self, request_id: str, answers: list[list[str]], *, by: str = "cli"):
        if self.answer_fails:
            raise RuntimeError("connection reset")
        self.answered.append((request_id, [list(item) for item in answers]))
        return {"ok": True, "request_id": request_id, "status": "resolved", "answers": answers}


def requested(request: dict[str, Any]) -> dict[str, Any]:
    return {"type": "question.requested", "data": {"request": request}}


async def push(fake: QuestionClient, pilot: Any, *events: dict[str, Any]) -> None:
    fake.push(*[fake.make(str(event["type"]), dict(event["data"])) for event in events])
    await settle(pilot, 0.12)


# --------------------------------------------------------------------- render
async def test_card_shows_header_question_options_and_a_custom_row() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app, pilot):
        await push(fake, pilot, requested(question()))

        bar = app.question_bar
        assert bar.visible_state is True
        text = bar.plain_text
        assert "Deploy" in text
        assert "Which environment should I deploy to?" in text
        assert "Staging (Recommended)" in text
        assert "safe, fast" in text  # the description is part of the card
        assert "1)" in text and "2)" in text
        assert "自己输入" in text  # appended by the client, never by the model
        # The card owns the keyboard, so a digit is a pick and not a draft.
        assert bar.has_focus
        assert isinstance(app.focused, PromptArea) is False


async def test_single_choice_pick_submits_immediately() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app, pilot):
        await push(fake, pilot, requested(question()))

        await pilot.press("1")
        await settle(pilot, 0.15)

        assert fake.answered == [("qst_1", [["Staging (Recommended)"]])]
        assert app.question_bar.visible_state is False
        assert app.store.pending_question() is None


async def test_multi_choice_toggles_then_enter_confirms() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app, pilot):
        await push(fake, pilot, requested(MULTI))
        bar = app.question_bar

        await pilot.press("3")
        await settle(pilot, 0.1)
        assert fake.answered == []  # toggling is not answering
        assert "[x]" in bar.plain_text

        await pilot.press("1")
        await pilot.press("enter")
        await settle(pilot, 0.15)

        assert fake.answered == [("qst_m", [["Tests", "Lint"]])]  # click order kept


async def test_custom_text_is_typed_into_the_inline_editor() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app, pilot):
        await push(fake, pilot, requested(question()))

        await pilot.press("3")  # 2 options → 「自己输入」 is 3
        await settle(pilot, 0.1)
        editor = app.question_bar.editor
        assert editor.display is True and editor.has_focus

        await pilot.press(*"nightly")
        await pilot.press("enter")
        await settle(pilot, 0.15)

        assert fake.answered == [("qst_1", [["nightly"]])]


async def test_escape_collapses_without_answering_and_enter_reopens() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app, pilot):
        await push(fake, pilot, requested(question()))
        bar = app.question_bar

        await pilot.press("escape")
        await settle(pilot, 0.1)

        assert fake.answered == []  # nothing was sent
        assert app.store.pending_question() is not None  # the card is still pending
        assert bar.collapsed is True
        assert "个问题待回答" in bar.plain_text

        await pilot.press("enter")  # the reopen entry
        await settle(pilot, 0.1)
        assert bar.collapsed is False
        assert "Which environment" in bar.plain_text

        await pilot.press("2")
        await settle(pilot, 0.15)
        assert fake.answered == [("qst_1", [["Production"]])]


async def test_two_pending_requests_queue_in_arrival_order() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app, pilot):
        await push(
            fake,
            pilot,
            requested(
                question(
                    "qst_a",
                    questions=[
                        {
                            "header": "First",
                            "question": "first?",
                            "options": [{"label": "A", "description": ""}],
                        }
                    ],
                )
            ),
            requested(
                question(
                    "qst_b",
                    questions=[
                        {
                            "header": "Second",
                            "question": "second?",
                            "options": [{"label": "B", "description": ""}],
                        }
                    ],
                )
            ),
        )

        bar = app.question_bar
        assert "(1/2)" in bar.plain_text
        assert "first?" in bar.plain_text

        await pilot.press("1")
        await settle(pilot, 0.15)

        assert "(2/2)" in bar.plain_text
        assert "second?" in bar.plain_text

        await pilot.press("1")
        await settle(pilot, 0.15)
        assert fake.answered == [("qst_a", [["A"]]), ("qst_b", [["B"]])]
        assert bar.visible_state is False


async def test_two_questions_are_answered_then_summarised_before_submit() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app, pilot):
        await push(fake, pilot, requested(TWO_QUESTIONS))
        bar = app.question_bar

        await pilot.press("1")  # One → A, advance to Two
        await settle(pilot, 0.1)
        assert "second?" in bar.plain_text

        await pilot.press("1")  # Two (multi) toggles C
        await settle(pilot, 0.1)
        assert fake.answered == []

        await pilot.press("enter")  # confirm Two → summary screen
        await settle(pilot, 0.1)
        assert "确认答案" in bar.plain_text
        assert fake.answered == []

        await pilot.press("enter")  # confirm the summary
        await settle(pilot, 0.15)
        assert fake.answered == [("qst_two", [["A"], ["C"]])]


async def test_question_resolved_elsewhere_closes_the_card() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app, pilot):
        await push(fake, pilot, requested(question()))
        assert app.question_bar.visible_state is True

        await push(
            fake,
            pilot,
            {
                "type": "question.resolved",
                "data": {
                    "request_id": "qst_1",
                    "answers": [["Production"]],
                    "by": "web",
                    "tool_call_id": "call_1",
                    "reason": None,
                },
            },
        )

        assert app.question_bar.visible_state is False
        assert app.store.pending_question() is None


async def test_answered_elsewhere_parses_the_labels_and_names_the_other_device() -> None:
    """T789 / EVAL-20261215-032: a real answer must not read as unanswered."""

    fake = QuestionClient()
    async with tui(fake) as (app, pilot):
        await push(fake, pilot, requested(question()))
        await push(
            fake,
            pilot,
            {
                "type": "question.resolved",
                "data": {
                    "request_id": "qst_1",
                    "answers": [["Production"]],
                    "by": "web",
                    "tool_call_id": "call_1",
                    "reason": None,
                },
            },
        )

        entry = next(item for item in app.store.questions if item.id == "qst_1")
        assert entry.answers == [["Production"]]
        assert entry.by == "web"
        text = app.transcript.visible_text(80)
        assert "已在其它设备回答（web）" in text
        assert "本题未回答" not in text
        assert "systemsystem" not in text


async def test_escape_closes_the_editor_not_the_card() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app, pilot):
        await push(fake, pilot, requested(question()))
        bar = app.question_bar

        await pilot.press("3")
        await settle(pilot, 0.1)
        assert bar.editor.display is True

        await pilot.press("escape")
        await settle(pilot, 0.1)

        assert bar.card is not None and bar.card.stage == "pick"
        assert bar.editor.display is False
        assert bar.collapsed is False  # the card is still open
        assert fake.answered == []


async def test_escape_twice_aborts_the_turn_and_never_answers() -> None:
    """First Esc collapses (nothing sent); the second is the normal abort."""

    fake = QuestionClient(auto_reply=False)
    async with tui(fake) as (app, pilot):
        app.submit_text("run something")
        await settle(pilot, 0.1)
        assert app.store.turn_running is True

        await push(fake, pilot, requested(question()))

        await pilot.press("escape")
        await settle(pilot, 0.1)
        assert fake.aborts == []  # collapsed only: the turn is still alive
        assert fake.answered == []

        await pilot.press("escape")
        await settle(pilot, 0.15)
        assert fake.aborts == ["ses_1"]  # §5: abort closes the pending card
        assert fake.answered == []


async def test_a_timeout_resolution_hides_the_card_without_a_second_answer() -> None:
    fake = QuestionClient()
    async with tui(fake) as (app, pilot):
        await push(fake, pilot, requested(question()))

        await push(
            fake,
            pilot,
            {
                "type": "question.resolved",
                "data": {
                    "request_id": "qst_1",
                    "answers": [[]],
                    "by": "system",
                    "tool_call_id": "call_1",
                    "reason": "timeout",
                },
            },
        )

        assert app.question_bar.visible_state is False
        assert fake.answered == []


async def test_an_old_daemon_renders_no_card_and_does_not_crash() -> None:
    fake = QuestionClient(capabilities=["sessions.pin"])
    async with tui(fake) as (app, pilot):
        await push(fake, pilot, requested(question()))

        assert app.store.questions_enabled is False
        assert app.store.pending_question() is None
        assert app.question_bar.visible_state is False
        # Treated as an unknown event: no error surfaced anywhere.
        assert "Failed" not in app.transcript.visible_text(60)
        assert fake.answered == []


async def test_a_failed_submission_keeps_the_card_answerable() -> None:
    fake = QuestionClient()
    fake.answer_fails = True
    async with tui(fake) as (app, pilot):
        await push(fake, pilot, requested(question()))

        await pilot.press("1")
        await settle(pilot, 0.2)

        assert app.question_bar.visible_state is True  # not thrown away
        assert app.store.pending_question() is not None
        assert "提交失败" in app.transcript.visible_text(80)
