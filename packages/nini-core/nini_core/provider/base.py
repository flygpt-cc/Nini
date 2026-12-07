"""Provider abstraction: the only way core talks to a model.

``Provider.stream(messages, tools)`` yields a stream of provider events:

* :class:`TextDelta` — incremental assistant text;
* :class:`ToolCallDelta` — incremental tool-call fragments (observability only);
* :class:`Done` — end of turn, carrying the *assembled* tool calls and usage;
* :class:`Retried` — a transport attempt died before any content was emitted and
  the provider is starting over (observability only; the agent may ignore it);
* :class:`ErrorEvent` — the provider failed; the agent publishes ``error``.

Messages are OpenAI-shaped dicts (``{"role", "content", "tool_calls",
"tool_call_id"}``) so a single transcript can be replayed to any provider.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any, Protocol, runtime_checkable


@dataclass(slots=True)
class TextDelta:
    text: str


@dataclass(slots=True)
class ToolCallDelta:
    index: int = 0
    id: str | None = None
    name: str | None = None
    arguments_delta: str = ""


@dataclass(slots=True)
class ReasoningDelta:
    """Incremental chain-of-thought produced by reasoning models.

    OpenAI-compatible APIs expose this as ``delta.reasoning_content``
    (DeepSeek) or the newer ``delta.reasoning`` / ``delta.reasoning_text``
    fields. Some providers also ship the encrypted ``delta.reasoning_details``
    array, which stays provider-private and is intentionally ignored here.
    """

    text: str


@dataclass(slots=True)
class ToolCall:
    id: str
    name: str
    arguments: dict[str, Any] = field(default_factory=dict)
    raw_arguments: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "arguments": self.arguments,
            "raw_arguments": self.raw_arguments,
        }


@dataclass(slots=True)
class Usage:
    input_tokens: int = 0
    output_tokens: int = 0
    reasoning_tokens: int = 0
    cached_tokens: int = 0

    def to_dict(self) -> dict[str, int]:
        return {
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "reasoning_tokens": self.reasoning_tokens,
            "cached_tokens": self.cached_tokens,
        }


@dataclass(slots=True)
class Done:
    usage: Usage = field(default_factory=Usage)
    finish_reason: str | None = "stop"
    tool_calls: list[ToolCall] = field(default_factory=list)


@dataclass(slots=True)
class Retried:
    """The transport died before any content reached the caller; starting over.

    Deliberately an *event* rather than a callback: only the provider knows the
    boundary ("has the model produced anything yet?"), so the decision to retry
    — and the proof that no duplicate text can appear — stays inside
    :meth:`Provider.stream`. The agent just publishes it for observability
    (``provider.retried{attempt, reason}``).
    """

    attempt: int = 1
    reason: str = ""


@dataclass(slots=True)
class ErrorEvent:
    code: str = "provider_error"
    message: str = ""
    #: Raw exception summary for diagnosis (truncated by the provider); the
    #: client renders ``code`` and this never replaces the human ``message``.
    detail: str = ""
    #: ``True`` when the failure hit *after* some of the answer had already been
    #: streamed, so the caller keeps what it got instead of pretending it is a
    #: clean failure (and never retries — that would duplicate the text).
    partial: bool = False


ProviderEvent = TextDelta | ReasoningDelta | ToolCallDelta | Done | Retried | ErrorEvent


@runtime_checkable
class Provider(Protocol):
    """Anything that can stream a turn."""

    name: str

    def stream(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        *,
        model: str | None = None,
    ) -> AsyncIterator[ProviderEvent]: ...


@dataclass(slots=True)
class ProviderConfig:
    base_url: str | None = None
    api_key: str | None = None
    model: str | None = None


__all__ = [
    "Done",
    "ErrorEvent",
    "Provider",
    "ProviderConfig",
    "ProviderEvent",
    "ReasoningDelta",
    "Retried",
    "TextDelta",
    "ToolCall",
    "ToolCallDelta",
    "Usage",
]
