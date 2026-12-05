"""Bounded provider context: message window, char budget, tool-output truncation.

Why this exists
---------------
The provider transcript used to be "the last 200 stored messages, verbatim".
An imported opencode session with 200+ messages and full tool output easily
reaches 120k+ characters in a single request: gateways reject it (HTTP 422) and
every retry burns tokens for nothing.

What V1 does (**lossy on purpose**)
-----------------------------------
* **count window** — only the most recent ``context_messages`` stored messages
  are considered (default 60, ``NINI_CONTEXT_MESSAGES``);
* **char budget** — the assembled transcript is capped at ``context_chars``
  characters (default 200 000, ``NINI_CONTEXT_CHARS``). Over budget, the oldest
  messages are dropped in one chunk, down to :data:`TRIM_TARGET_RATIO` of the
  budget. Trimming to a target instead of the brim is deliberate: the next steps
  of the same turn have 30 % headroom, so the request prefix only changes on the
  step that actually trims and the provider prompt cache keeps hitting;
* **truncation** — tool output longer than ``tool_output_chars`` (default
  4 000, ``NINI_TOOL_OUTPUT_CHARS``) is cut and marked
  ``\\n…[truncated N chars]``; tool-call ``arguments`` JSON longer than
  ``tool_arguments_chars`` (default 2 000) gets the same marker;
* **protected** — the system prompt is always first and the last ``user``
  message is never dropped (a turn without its question is useless);
* **no orphans** — an assistant message and the tool results it produced are
  dropped together, so no ``tool`` message is ever sent without the assistant
  ``tool_calls`` that introduced it (and vice versa);
* **no summarisation** — V1 never asks a model to summarise. Early context is
  simply gone; callers must treat the transcript as a sliding window, not a
  complete history.

The truncation/dropping is observable: :func:`assemble_context` returns a
``stats`` dict and the agent keeps the last one for ``runtime.info()`` under
``context``.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from typing import Any

log = logging.getLogger("nini_core.context")

DEFAULT_CONTEXT_MESSAGES = 60
DEFAULT_CONTEXT_CHARS = 200_000
#: When the char budget is exceeded, drop oldest units until the request is back
#: under this fraction of the budget (not merely under the budget). The 30 %
#: headroom means a turn trims at most once per 30 % of growth, instead of on
#: every step, which is what keeps the prompt-cache prefix stable inside a turn.
TRIM_TARGET_RATIO = 0.7
DEFAULT_TOOL_OUTPUT_CHARS = 4_000
DEFAULT_TOOL_ARGUMENTS_CHARS = 2_000

#: Fixed budget cost of one image part. Base64 payloads are megabytes and are
#: useless as a size estimate (the provider does not bill them as characters),
#: so an image contributes a small constant while its text sibling counts fully.
IMAGE_PART_COST = 1_024


ENV_CONTEXT_MESSAGES = "NINI_CONTEXT_MESSAGES"
ENV_CONTEXT_CHARS = "NINI_CONTEXT_CHARS"
ENV_TOOL_OUTPUT_CHARS = "NINI_TOOL_OUTPUT_CHARS"


def truncation_marker(removed: int) -> str:
    return f"\n…[truncated {removed} chars]"


def truncate_text(text: str, limit: int) -> tuple[str, int]:
    """Cut *text* to *limit* characters; returns ``(text, removed_chars)``.

    ``limit <= 0`` disables truncation. The marker is appended after the cut so
    the model can tell the difference between "the output ended" and "we cut it".
    """
    if limit <= 0 or len(text) <= limit:
        return text, 0
    removed = len(text) - limit
    return text[:limit] + truncation_marker(removed), removed


def truncate_arguments(raw: str, limit: int) -> tuple[str, int]:
    """Truncate a tool-call ``arguments`` JSON string *without breaking JSON*.

    A tool call's ``arguments`` is a JSON *string* on the wire; cutting it in the
    middle would hand the gateway invalid JSON (some reject it, some silently
    repair it). Instead the oversized payload becomes a valid JSON object that
    keeps the head of the original::

        {"_truncated": true, "_original_chars": 12345, "preview": "{\\"path\\": ..."}
    """
    if limit <= 0 or len(raw) <= limit:
        return raw, 0
    payload: dict[str, Any] = {"_truncated": True, "_original_chars": len(raw)}
    room = max(limit - len(json.dumps(payload, ensure_ascii=False)) - 32, 0)
    preview = raw[:room]
    candidate = json.dumps({**payload, "preview": preview}, ensure_ascii=False)
    while len(candidate) > limit and preview:
        preview = preview[: max(len(preview) - 16, 0)]
        candidate = json.dumps({**payload, "preview": preview}, ensure_ascii=False)
    return candidate, len(raw) - len(preview)


def _positive(value: Any, default: int, label: str) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        log.warning("invalid %s value %r; falling back to %d", label, value, default)
        return default
    if parsed <= 0:
        log.warning("%s must be > 0, got %r; falling back to %d", label, value, default)
        return default
    return parsed


def _env_int(env: dict[str, str], name: str, default: int, label: str) -> int:
    raw = env.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    return _positive(str(raw).strip(), default, f"{label} ({name})")


@dataclass(slots=True)
class ContextBudget:
    """The three knobs that bound what a provider request may contain."""

    messages: int = DEFAULT_CONTEXT_MESSAGES
    chars: int = DEFAULT_CONTEXT_CHARS
    tool_output_chars: int = DEFAULT_TOOL_OUTPUT_CHARS
    tool_arguments_chars: int = DEFAULT_TOOL_ARGUMENTS_CHARS

    def __post_init__(self) -> None:
        # Direct construction (tests, service settings) gets the same
        # "invalid -> default + warning" treatment as the env path.
        self.messages = _positive(self.messages, DEFAULT_CONTEXT_MESSAGES, "context messages")
        self.chars = _positive(self.chars, DEFAULT_CONTEXT_CHARS, "context chars")
        self.tool_output_chars = _positive(
            self.tool_output_chars, DEFAULT_TOOL_OUTPUT_CHARS, "tool output chars"
        )
        self.tool_arguments_chars = _positive(
            self.tool_arguments_chars, DEFAULT_TOOL_ARGUMENTS_CHARS, "tool arguments chars"
        )

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> ContextBudget:
        """Read ``NINI_CONTEXT_*`` / ``NINI_TOOL_OUTPUT_CHARS`` falling back to defaults."""
        source = dict(env if env is not None else _environ())
        return cls(
            messages=_env_int(
                source, ENV_CONTEXT_MESSAGES, DEFAULT_CONTEXT_MESSAGES, "context messages"
            ),
            chars=_env_int(source, ENV_CONTEXT_CHARS, DEFAULT_CONTEXT_CHARS, "context chars"),
            tool_output_chars=_env_int(
                source, ENV_TOOL_OUTPUT_CHARS, DEFAULT_TOOL_OUTPUT_CHARS, "tool output chars"
            ),
        )

    def as_dict(self) -> dict[str, int]:
        return {
            "messages": self.messages,
            "chars": self.chars,
            "tool_output_chars": self.tool_output_chars,
            "tool_arguments_chars": self.tool_arguments_chars,
        }


def _environ() -> dict[str, str]:
    import os

    return dict(os.environ)


@dataclass(slots=True)
class TranscriptUnit:
    """One stored message expanded to the wire messages it contributes.

    An assistant message that requested tools keeps its ``tool`` results in the
    same unit, which is what makes "no orphan tool messages" structural rather
    than something we have to repair afterwards.
    """

    role: str
    messages: list[dict[str, Any]]


def content_chars(content: Any) -> int:
    """Estimated wire cost of a ``content`` value (string or part list).

    A part list is *not* JSON-dumped: an ``image_url`` carries megabytes of
    base64 that the provider does not count as characters, so it costs a fixed
    :data:`IMAGE_PART_COST`; a ``text`` part counts its own length. This is what
    keeps a prompt with one screenshot inside the character budget.
    """
    if isinstance(content, str):
        return len(content)
    if isinstance(content, list):
        size = 0
        for part in content:
            if isinstance(part, dict):
                kind = part.get("type")
                if kind == "text":
                    size += len(str(part.get("text") or ""))
                elif kind == "image_url":
                    size += IMAGE_PART_COST
                else:
                    size += len(json.dumps(part, ensure_ascii=False, default=str))
            else:
                size += len(str(part))
        return size
    return len(json.dumps(content, ensure_ascii=False, default=str))


def message_chars(message: dict[str, Any]) -> int:
    """Approximate wire size of one message (content + tool call arguments)."""
    size = content_chars(message.get("content"))
    calls = message.get("tool_calls")
    if calls:
        size += len(json.dumps(calls, ensure_ascii=False, default=str))
    return size


def unit_chars(unit: TranscriptUnit) -> int:
    return sum(message_chars(message) for message in unit.messages)


def _truncate_message(message: dict[str, Any], budget: ContextBudget) -> tuple[dict[str, Any], int]:
    """Return a truncated copy of *message* plus how many characters were removed."""
    copy = dict(message)
    removed = 0
    content = copy.get("content")
    if isinstance(content, list):
        # A content-part list may carry base64 images: they are left exactly as
        # built (never JSON-dumped, never cut) so a screenshot survives the
        # budget pass. Text parts are not truncated either, matching the
        # long-standing "user text is sent verbatim" rule.
        pass
    elif copy.get("role") == "tool" and isinstance(content, str):
        copy["content"], cut = truncate_text(content, budget.tool_output_chars)
        removed += cut
    calls = copy.get("tool_calls")
    if isinstance(calls, list):
        new_calls: list[Any] = []
        changed = False
        for item in calls:
            if not isinstance(item, dict):
                new_calls.append(item)
                continue
            function = item.get("function")
            if not isinstance(function, dict) or not isinstance(function.get("arguments"), str):
                new_calls.append(item)
                continue
            new_function = dict(function)
            new_function["arguments"], cut = truncate_arguments(
                function["arguments"], budget.tool_arguments_chars
            )
            if cut:
                removed += cut
                changed = True
                new_calls.append({**item, "function": new_function})
            else:
                new_calls.append(item)
        if changed:
            copy["tool_calls"] = new_calls
    return copy, removed


def _truncate_unit(unit: TranscriptUnit, budget: ContextBudget) -> tuple[TranscriptUnit, int]:
    messages: list[dict[str, Any]] = []
    removed = 0
    hits = 0
    for message in unit.messages:
        new_message, cut = _truncate_message(message, budget)
        if cut:
            hits += 1
            removed += cut
        messages.append(new_message)
    if not hits:
        return unit, 0
    return TranscriptUnit(role=unit.role, messages=messages), removed


def empty_stats(*, budget: ContextBudget, system_prompt: str = "") -> dict[str, int]:
    return {
        "messages": 0,
        "chars": len(system_prompt),
        "dropped_messages": 0,
        "dropped_chars": 0,
        "truncated_messages": 0,
        "truncated_chars": 0,
    }


def _drop_orphan_tools(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Enforce the "no orphan tool messages" rule on an assembled transcript.

    An assistant message and its tool results are grouped into one unit, so the
    window/budget cannot normally split them. This pass is the safety net for
    hand-built units and imported rows: a ``tool`` message is only sent when an
    earlier assistant message in the same transcript declared its ``tool_call_id``.
    """
    kept: list[dict[str, Any]] = []
    active: set[str] = set()
    for message in messages:
        role = message.get("role")
        if role == "assistant":
            calls = message.get("tool_calls")
            active = {
                str(call.get("id"))
                for call in (calls if isinstance(calls, list) else [])
                if isinstance(call, dict) and call.get("id") is not None
            }
            kept.append(message)
        elif role == "tool":
            if str(message.get("tool_call_id")) in active:
                kept.append(message)
        else:
            kept.append(message)
    return kept


def assemble_context(
    units: list[TranscriptUnit],
    *,
    budget: ContextBudget,
    system_prompt: str,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Apply truncation, the count window and the char budget.

    Returns ``(wire_messages, stats)`` where ``stats`` is::

        {"messages": int,          # messages sent (including the system prompt)
         "chars": int,             # characters sent (including the system prompt)
         "dropped_messages": int,  # stored messages removed by window/budget
         "dropped_chars": int,     # their characters
         "truncated_messages": int,# stored messages whose payload was cut
         "truncated_chars": int}   # characters removed by truncation
    """
    # 1. Truncate long tool output / arguments first, so the budget is measured
    #    on what will actually be sent.
    prepared: list[TranscriptUnit] = []
    truncated_messages = 0
    truncated_chars = 0
    for unit in units:
        new_unit, removed = _truncate_unit(unit, budget)
        if removed:
            truncated_messages += 1
            truncated_chars += removed
        prepared.append(new_unit)

    total_messages = len(prepared)

    # 2. Count window: keep the newest `messages` stored messages.
    window_start = max(total_messages - budget.messages, 0) if budget.messages > 0 else 0
    kept = prepared[window_start:]
    window_dropped = prepared[:window_start]

    # 3. The last user message survives the window: a turn whose question was
    #    dropped is worse than a slightly larger request.
    last_user = next(
        (index for index in range(total_messages - 1, -1, -1) if prepared[index].role == "user"),
        None,
    )
    if last_user is not None and last_user < window_start:
        kept = [prepared[last_user], *kept]
        window_dropped = [unit for index, unit in enumerate(window_dropped) if index != last_user]

    # 4. Char budget: drop from the oldest end, but never past the last user
    #    message (and never drop the final unit either). Once we start dropping,
    #    keep going until the request is under TRIM_TARGET_RATIO of the budget:
    #    the freed 30 % is the headroom that lets the rest of the turn grow
    #    without touching the prefix again (prompt cache).
    protected_from = len(kept) - 1
    for index, unit in enumerate(kept):
        if unit.role == "user":
            protected_from = index
    kept_chars = sum(unit_chars(unit) for unit in kept)
    trim_target = int(budget.chars * TRIM_TARGET_RATIO)
    dropped: list[TranscriptUnit] = [*window_dropped]
    over = kept_chars + len(system_prompt) > budget.chars
    while over and protected_from > 0:
        dropped.append(kept.pop(0))
        kept_chars -= unit_chars(dropped[-1])
        protected_from -= 1
        over = kept_chars + len(system_prompt) > trim_target

    dropped_chars = sum(unit_chars(unit) for unit in dropped)
    wire: list[dict[str, Any]] = []
    if system_prompt:
        wire.append({"role": "system", "content": system_prompt})
    for unit in kept:
        wire.extend(unit.messages)
    wire = _drop_orphan_tools(wire)

    stats = {
        "messages": len(wire),
        "chars": sum(message_chars(message) for message in wire),
        "dropped_messages": len(dropped),
        "dropped_chars": dropped_chars,
        "truncated_messages": truncated_messages,
        "truncated_chars": truncated_chars,
    }
    return wire, stats


__all__ = [
    "DEFAULT_CONTEXT_CHARS",
    "DEFAULT_CONTEXT_MESSAGES",
    "DEFAULT_TOOL_ARGUMENTS_CHARS",
    "DEFAULT_TOOL_OUTPUT_CHARS",
    "ENV_CONTEXT_CHARS",
    "ENV_CONTEXT_MESSAGES",
    "ENV_TOOL_OUTPUT_CHARS",
    "IMAGE_PART_COST",
    "TRIM_TARGET_RATIO",
    "ContextBudget",
    "TranscriptUnit",
    "assemble_context",
    "content_chars",
    "empty_stats",
    "message_chars",
    "truncate_arguments",
    "truncate_text",
    "truncation_marker",
    "unit_chars",
]
