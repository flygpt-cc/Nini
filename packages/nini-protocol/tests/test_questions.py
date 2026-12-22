"""Decision cards (contract §40): wire shape, limits, event tolerance."""

from __future__ import annotations

import json

import pytest
from nini_protocol import (
    EVENT_DATA_MODELS,
    KNOWN_EVENT_TYPES,
    AnswerQuestionsInput,
    Event,
    EventType,
    QuestionOption,
    QuestionPrompt,
    QuestionRequest,
    QuestionRequestedData,
    QuestionResolved,
)
from pydantic import ValidationError

QUESTIONS = [
    {
        "question": "Which file?",
        "header": "file",
        "options": [
            {"label": "a.py", "description": "the impl"},
            {"label": "b.py", "description": "the copy"},
        ],
        "multiple": False,
    }
]


def _request(**overrides):
    payload = {
        "id": "qst_abc",
        "session": "ses_1",
        "tool_call_id": "call_q1",
        "questions": QUESTIONS,
        **overrides,
    }
    return QuestionRequest(**payload)


def test_event_types_are_registered():
    assert EventType.QUESTION_REQUESTED == "question.requested"
    assert EventType.QUESTION_RESOLVED == "question.resolved"
    assert {"question.requested", "question.resolved"} <= KNOWN_EVENT_TYPES
    assert EVENT_DATA_MODELS[EventType.QUESTION_REQUESTED] is QuestionRequestedData
    assert EVENT_DATA_MODELS[EventType.QUESTION_RESOLVED] is QuestionResolved


def test_question_request_round_trips_and_keeps_extra_fields():
    request = _request()
    wire = request.model_dump(mode="json")
    assert wire["tool_call_id"] == "call_q1"
    assert wire["questions"][0]["multiple"] is False
    assert wire["created_at"].endswith("Z")
    assert json.dumps(wire)  # serialisable
    restored = QuestionRequest.model_validate({**wire, "future_field": 1})
    # Forward compatibility: a newer field survives instead of being dropped.
    assert restored.future_field == 1


def test_requested_event_parses_through_payload():
    event = Event.make(
        "question.requested",
        {"request": _request().model_dump(mode="json")},
        session="ses_1",
    )
    assert event.known is True
    payload = event.payload()
    assert isinstance(payload, QuestionRequestedData)
    assert isinstance(payload.request, QuestionRequest)
    assert payload.request.questions[0].header == "file"


def test_resolved_event_parses_timeout_shape():
    event = Event.make(
        "question.resolved",
        {
            "request_id": "qst_abc",
            "answers": [[]],
            "by": "system",
            "tool_call_id": "call_q1",
            "reason": "timeout",
        },
        session="ses_1",
    )
    assert event.known is True
    payload = event.payload()
    assert isinstance(payload, QuestionResolved)
    assert payload.reason == "timeout"
    assert payload.answers == [[]]


def test_old_clients_ignore_unknown_events():
    # An old client keeps `known == False` for a type this build does not know —
    # decision cards must not change that tolerance.
    event = Event.make("something.future", {}, session="ses_1")
    assert event.known is False
    assert event.payload() is None


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("questions", [*QUESTIONS] * 9),
        ("questions", [{**QUESTIONS[0], "header": "x" * 31}]),
        ("questions", [{**QUESTIONS[0], "question": "x" * 501}]),
        (
            "questions",
            [
                {
                    **QUESTIONS[0],
                    "options": [{"label": f"l{i}", "description": "d"} for i in range(21)],
                }
            ],
        ),
        (
            "questions",
            [
                {
                    **QUESTIONS[0],
                    "options": [{"label": "x" * 121, "description": "d"}],
                }
            ],
        ),
        (
            "questions",
            [
                {
                    **QUESTIONS[0],
                    "options": [{"label": "a", "description": "d" * 301}],
                }
            ],
        ),
    ],
)
def test_frozen_limits_are_enforced_by_the_model(field, value):
    with pytest.raises(ValidationError):
        QuestionRequest(id="qst_1", session="ses_1", **{field: value})


def test_option_and_prompt_default_multiple():
    option = QuestionOption(label="A", description="")
    prompt = QuestionPrompt(question="Q", header="h", options=[option])
    assert prompt.multiple is False
    assert prompt.options[0].description == ""


def test_answer_input_restricts_by_to_connected_clients():
    body = AnswerQuestionsInput(answers=[["a"]], by="web")
    assert body.by == "web"
    with pytest.raises(ValidationError):
        AnswerQuestionsInput(answers=[["a"]], by="system")


def test_question_request_author_is_omitted_when_not_attributed() -> None:
    """T1361: a pre-T1361 / unattributed card stays byte-identical (no author key)."""
    wire = _request().model_dump(mode="json")
    assert "author" not in wire
    assert QuestionRequest.model_validate(wire).author is None


def test_question_request_author_round_trips_for_an_attributed_card() -> None:
    guest = {"kind": "guest", "id": "pair-1", "label": "甲"}
    request = _request(author=guest)
    wire = request.model_dump(mode="json")
    assert wire["author"] == guest
    assert QuestionRequest.model_validate(wire).author is not None
    assert QuestionRequest.model_validate(wire).author.kind == "guest"
    event_wire = QuestionRequestedData(request=request).model_dump(mode="json")
    assert event_wire["request"]["author"] == guest
    assert "author" in QuestionRequest.model_json_schema(mode="serialization")["properties"]


def test_question_request_author_accepts_host_and_rejects_unknown_kind() -> None:
    assert _request(author={"kind": "host"}).model_dump(mode="json")["author"] == {"kind": "host"}
    with pytest.raises(ValidationError):
        _request(author={"kind": "robot"})
