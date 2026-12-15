"""Decision cards (contract §40): the CLI's answer shape, keys and fallbacks.

These are the rules that are *not* visible from a screenshot: which key submits,
what the wire body looks like, that skipping is an empty array rather than a
missing answer, and that an unattended client answers before it ever reads.

The card is driven the way the TUI widget drives it (``press`` / ``commit_custom``
/ ``submitted``), so the same assertions protect both surfaces.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from nini_cli.i18n import CATALOG
from nini_cli.questions import (
    Outcome,
    QuestionBroker,
    QuestionCard,
    card_lines,
    empty_answers,
    list_pending,
    prompts,
    questions_capable,
    submit,
    unanswered_text,
)

pytestmark = pytest.mark.asyncio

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
                {"label": "Staging (Recommended)", "description": "safe, fast"},
                {"label": "Production", "description": "users see it"},
            ],
            "multiple": False,
        }
    ],
}

MULTI: dict[str, Any] = {
    "id": "qst_2",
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
    "id": "qst_3",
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


# --------------------------------------------------------------------- payload
async def test_prompts_keep_positional_slots() -> None:
    """`answers[i]` belongs to `questions[i]`: a broken item keeps its slot."""

    parsed = prompts({"questions": [{"header": "h", "question": "q", "options": []}, "junk"]})

    assert [item["header"] for item in parsed] == ["h", ""]
    assert empty_answers({"questions": [1, 2, 3]}) == [[], [], []]
    assert empty_answers({}) == []


async def test_labels_are_verbatim_and_never_double_recommended() -> None:
    """The model already wrote ``(Recommended)`` into the label — don't add one."""

    card = QuestionCard(REQUEST)

    labels = [row.label for row in card.rows()]
    assert labels[0] == "Staging (Recommended)"
    assert labels.count("Staging (Recommended)") == 1
    assert labels[-1] == "自己输入"  # the client appends exactly one custom row


# ------------------------------------------------------------------- single
async def test_single_choice_pick_submits_the_label() -> None:
    card = QuestionCard(REQUEST)

    action = card.press("1")  # pick = submit (§7)

    assert action == "submit"
    assert card.submitted() == [["Staging (Recommended)"]]


async def test_enter_on_a_single_choice_question_skips_it() -> None:
    """Silence is an answer: the array stays empty, it is never invented."""

    card = QuestionCard(REQUEST)

    assert card.press("enter") == "submit"
    assert card.submitted() == [[]]


# --------------------------------------------------------------------- multi
async def test_multi_choice_toggles_and_keeps_click_order() -> None:
    card = QuestionCard(MULTI)

    card.press("3")
    card.press("1")
    assert card.answer_of(0) == ["Tests", "Lint"]  # order of clicks, not of options

    card.press("3")  # toggling again removes it
    assert card.answer_of(0) == ["Lint"]

    assert card.press("enter") == "submit"
    assert card.submitted() == [["Lint"]]


async def test_multi_choice_needs_enter_to_submit() -> None:
    card = QuestionCard(MULTI)

    assert card.press("2") == "redraw"  # toggling is not submitting

    assert card.press("enter") == "submit"
    assert card.submitted() == [["Types"]]


# --------------------------------------------------------------- custom text
async def test_custom_text_is_appended_after_the_picked_labels() -> None:
    card = QuestionCard(MULTI)

    card.press("1")
    assert card.press(card.custom_key) == "editor"
    assert card.stage == "editor"

    assert card.commit_custom("  nightly too  ") == "submit"
    assert card.submitted() == [["Lint", "nightly too"]]


async def test_custom_text_replaces_a_single_choice_answer() -> None:
    card = QuestionCard(REQUEST)

    assert card.press("3") == "editor"  # 2 options → the custom row is 3
    assert card.commit_custom("a fourth option") == "submit"
    assert card.submitted() == [["a fourth option"]]


async def test_custom_key_falls_back_to_zero_past_nine_options() -> None:
    options = [{"label": f"o{index}", "description": ""} for index in range(9)]
    card = QuestionCard(
        {"id": "q", "questions": [{"header": "h", "question": "q", "options": options}]}
    )

    assert card.custom_key == "0"
    assert card.press("0") == "editor"
    assert card.cancel_editor() == "redraw"
    assert card.stage == "pick" and card.draft == ""


# ------------------------------------------------------------ several questions
async def test_tab_cycles_and_the_last_screen_is_a_summary() -> None:
    card = QuestionCard(TWO_QUESTIONS)

    assert card.press("1") == "redraw"  # answered "One" → moves to "Two"
    assert card.index == 1
    card.press("tab")
    assert card.index == 0
    card.press("tab")

    card.press("1")  # multi: toggles, stays put
    assert card.index == 1
    assert card.press("enter") == "redraw"  # last question answered → summary
    assert card.stage == "summary"
    assert card.press("enter") == "submit"
    assert card.submitted() == [["A"], ["C"]]

    summary = card.summary()
    assert summary[0] == (0, "One", "A")
    assert summary[1] == (1, "Two", "C")


async def test_skipping_one_question_leaves_an_empty_array() -> None:
    card = QuestionCard(TWO_QUESTIONS)

    card.press("2")  # One → B, advance
    assert card.press("enter") == "redraw"  # Two: confirm nothing → summary
    assert card.stage == "summary"
    assert card.submitted() == [["B"], []]
    assert card.summary()[1][2] == "未作答"

    assert card.press("enter") == "submit"


async def test_options_past_the_ninth_are_reachable_with_arrows() -> None:
    """Digits stop at 9; a 20-option question is still answerable."""

    options = [{"label": f"opt{index}", "description": ""} for index in range(1, 13)]
    card = QuestionCard(
        {"id": "q", "questions": [{"header": "h", "question": "q", "options": options}]}
    )

    for _ in range(10):
        card.press("down")
    assert card.cursor == 10

    assert card.press("space") == "submit"
    assert card.submitted() == [["opt11"]]


async def test_zero_only_opens_the_editor_when_it_is_the_custom_key() -> None:
    two = QuestionCard(REQUEST)  # 2 options → custom row is "3"
    assert two.custom_key == "3"
    assert two.press("0") == "none"  # no row is labelled 0
    assert two.press("3") == "editor"


async def test_escape_collapses_without_answers() -> None:
    card = QuestionCard(TWO_QUESTIONS)
    card.press("1")

    assert card.press("escape") == "cancel"
    assert card.cancelled is True

    card = QuestionCard(REQUEST)
    assert card.collapse() == "cancel"
    assert card.cancelled is True


async def test_pending_counter_is_part_of_the_title() -> None:
    card = QuestionCard(REQUEST, pending_index=0, pending_total=2)

    text = "\n".join(card_lines(card))

    assert "Deploy" in text
    assert "(1/2)" in text
    assert "Which environment" in text
    assert "Staging (Recommended)" in text


# --------------------------------------------------------------------- broker
def reader_that_fails(*_args: Any) -> Any:
    async def reader(prompt: str) -> str | None:
        raise AssertionError(f"a non-interactive broker must not read: {prompt!r}")

    return reader


async def test_unattended_answers_empty_without_reading(capsys) -> None:
    broker = QuestionBroker(interactive=False, reader=reader_that_fails())

    outcome = await broker.decide(REQUEST)

    assert outcome.answers == [[]]
    assert outcome.reason == "no_channel"
    assert outcome.delivers is True

    err = capsys.readouterr().err
    assert "本题未回答，原因：没人被问过（无人值守 / 无可用通道）" in err
    assert "Which environment should I deploy to?" in err  # the original text travels


async def test_yes_is_unattended_too(capsys) -> None:
    broker = QuestionBroker(interactive=True, allow_all=True, reader=reader_that_fails())

    outcome = await broker.decide(REQUEST)

    assert (outcome.answers, outcome.reason) == ([[]], "no_channel")
    assert "本题未回答" in capsys.readouterr().err


async def test_line_mode_reads_numbers_free_text_and_skips() -> None:
    lines = iter(["1,3", "", "my own words"])

    async def reader(prompt: str) -> str | None:
        return next(lines)

    request = {
        "id": "qst_9",
        "questions": [
            *MULTI["questions"],
            {"header": "Skip", "question": "s?", "options": [{"label": "S", "description": ""}]},
            {"header": "Free", "question": "f?", "options": [{"label": "F", "description": ""}]},
        ],
    }
    broker = QuestionBroker(interactive=True, reader=reader, notice=lambda _text: None)

    outcome = await broker.decide(request)

    assert outcome.answers == [["Lint", "Tests"], [], ["my own words"]]


async def test_cancelling_the_prompt_does_not_deliver() -> None:
    """Ctrl-C closes the card; the request stays pending (§7)."""

    async def reader(prompt: str) -> str | None:
        task = asyncio.current_task()
        assert task is not None
        task.cancel()
        await asyncio.sleep(0)  # let the cancellation land
        return "1"

    broker = QuestionBroker(interactive=True, reader=reader, notice=lambda _text: None)

    outcome = await broker.decide(REQUEST)

    assert outcome.reason == "aborted"
    assert outcome.delivers is False
    assert asyncio.current_task().cancelling() == 0  # the turn survives the Ctrl-C


async def test_a_reader_that_gives_up_does_not_fabricate_an_answer() -> None:
    async def reader(prompt: str) -> str | None:
        return None

    broker = QuestionBroker(interactive=True, reader=reader, notice=lambda _text: None)

    outcome = await broker.decide(REQUEST)

    # T893: a local reader timeout is not "the human declined".
    assert outcome.reason == "local_timeout" and outcome.delivers is False


async def test_an_empty_questions_array_is_never_sent_as_bad_answers() -> None:
    """A malformed request gets no POST at all (an empty answers[] is a 400)."""

    broker = QuestionBroker(interactive=False, reader=reader_that_fails())

    outcome = await broker.decide({"id": "qst_bad", "questions": []})

    assert outcome.answers == []
    assert outcome.delivers is False  # the service's timeout closes it instead


async def test_unanswered_text_names_every_question() -> None:
    text = unanswered_text(TWO_QUESTIONS, reason="no_channel")

    assert "本题未回答，原因：没人被问过（无人值守 / 无可用通道）" in text
    assert "first?" in text and "second?" in text


# ------------------------------------------------------------------ transport
class FakeClient:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict[str, Any]]] = []

    async def _request(self, method: str, path: str, *, json_body: Any = None, params=None):
        self.calls.append((method, path, dict(json_body or {})))
        return {"ok": True, "status": "resolved", "answers": json_body.get("answers")}


async def test_submit_body_is_exactly_answers_and_by() -> None:
    client = FakeClient()

    await submit(client, "qst_1", [["Staging (Recommended)"]])

    assert client.calls == [
        ("POST", "/api/questions/qst_1", {"answers": [["Staging (Recommended)"]], "by": "cli"})
    ]


async def test_submit_prefers_the_typed_sdk_call_when_it_exists() -> None:
    seen: list[tuple[str, Any, str]] = []

    class Typed:
        async def resolve_question(self, request_id: str, answers: Any, *, by: str = "cli"):
            seen.append((request_id, answers, by))
            return {"ok": True}

        async def _request(self, *args: Any, **kwargs: Any):  # pragma: no cover
            raise AssertionError("the typed call must win")

    await submit(Typed(), "qst_1", [["A"]])

    assert seen == [("qst_1", [["A"]], "cli")]


async def test_list_pending_reads_the_session_query() -> None:
    class Client:
        def __init__(self) -> None:
            self.params: Any = None

        async def _request(self, method: str, path: str, *, params: Any = None):
            self.params = (method, path, params)
            return {"questions": [REQUEST, "junk"]}

    client = Client()

    pending = await list_pending(client, "ses_1")

    assert client.params == ("GET", "/api/questions", {"session": "ses_1"})
    assert pending == [REQUEST]


# ---------------------------------------------------------------- capability
async def test_capability_bit_gates_the_whole_feature() -> None:
    assert questions_capable(["questions", "prompt.steer"]) is True
    assert questions_capable({"questions": True}) is True
    # An older daemon: no bit → no card UI (a stray event is not an error).
    assert questions_capable(["sessions.pin"]) is False
    assert questions_capable([]) is False
    assert questions_capable(None) is False


async def test_outcome_is_the_only_thing_that_can_stop_a_delivery() -> None:
    assert Outcome([[]]).delivers is True
    assert Outcome([["?"]], reason="aborted").delivers is False


async def test_unattended_copy_exists_in_both_languages() -> None:
    """The unattended sentence is a gate, not decoration — it must be translated."""

    zh, en = CATALOG["cli.question.reason.noChannel"]
    assert "没人被问过" in zh and "无人值守" in zh
    assert en.strip()
    for key in ("cli.question.custom", "cli.question.hint.multi", "cli.question.summaryHint"):
        assert key in CATALOG, key
