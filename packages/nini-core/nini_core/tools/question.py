"""The ``question`` tool (contract §40): ask the user, then keep working.

This is the model's door to a decision card. It is deliberately thin: schema +
validation live in :mod:`nini_core.question` (shared with the REST layer), the
waiting/publishing handshake lives in :class:`~nini_core.question.QuestionManager`,
and the tool only formats what came back.

The return value is a *normal* tool result even when nobody answered: a person
declining to answer, a timeout or an unattended child is not a failed tool call —
marking it ``ok=false`` would paint the turn red and teach the model to avoid
asking again.
"""

from __future__ import annotations

from typing import Any

from ..question import (
    UNANSWERED,
    QuestionValidationError,
    format_answer_output,
    normalize_questions,
)
from .base import Tool, ToolContext, ToolError, ToolResult

_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "questions": {
            "type": "array",
            "minItems": 1,
            "maxItems": 8,
            "items": {
                "type": "object",
                "properties": {
                    "question": {"type": "string", "maxLength": 500},
                    "header": {"type": "string", "maxLength": 30},
                    "options": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 20,
                        "items": {
                            "type": "object",
                            "properties": {
                                "label": {"type": "string", "maxLength": 120},
                                "description": {"type": "string", "maxLength": 300},
                            },
                            "required": ["label", "description"],
                        },
                    },
                    "multiple": {"type": "boolean"},
                },
                "required": ["question", "header", "options"],
            },
        }
    },
    "required": ["questions"],
}


class QuestionTool(Tool):
    name = "question"
    # Waiting for a person is not a stuck tool: the manager owns the 1800s
    # timeout and turns expiry into an `Unanswered` answer. The generic 300s
    # guard would otherwise cut every honest "think about it" short.
    deadline_s = None
    description = (
        "Ask the user to decide something only they can decide: which of several "
        "approaches to take, a name, a preference, missing information. Do NOT use "
        "it to ask permission to run an operation (the permission system already "
        "does that). `header` is a very short label (≤30 chars). Give 1–5 words per "
        '`label` and put the option you recommend first, with "(Recommended)" in '
        'its label. The client adds a "type your own" entry automatically — never '
        "add an Other/custom option yourself. The answer arrives as a normal tool "
        "result; if the user does not answer, the turn simply continues."
    )
    schema = _SCHEMA

    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        manager = ctx.questions
        if manager is None or not ctx.session_id:
            # A runtime built without the manager (or a bare Agent in a test)
            # has no channel to a person. Say so instead of pretending to ask.
            return ToolResult(
                ok=False,
                error="decision cards are not available in this runtime",
                code="question_unavailable",
            )
        try:
            questions = normalize_questions(args.get("questions"))
        except QuestionValidationError as exc:
            raise ToolError(str(exc), code="bad_arguments") from None
        # T1124: who was asked travels onto the card (never onto the wire). The
        # ctx callback is optional so a bare Agent with a hand-built context —
        # and every tool that does not care — keeps working unchanged.
        initiator = getattr(ctx, "initiator", None)
        author = initiator() if callable(initiator) else None
        outcome = await manager.request(
            session=ctx.session_id,
            questions=questions,
            tool_call_id=ctx.tool_call_id,
            message_id=ctx.message_id,
            author=author,
        )
        answers = outcome.answers
        # Defensive: the manager always returns one list per question, but a
        # future reason path must not make the model read `""` as an answer.
        if len(answers) < len(questions):
            answers = answers + [[] for _ in range(len(questions) - len(answers))]
        output = format_answer_output(questions, answers, reason=outcome.reason)
        return ToolResult(
            ok=True,
            output=output,
            meta={
                "answers": answers,
                "reason": outcome.reason,
            },
        )


__all__ = ["QuestionTool", "UNANSWERED"]
