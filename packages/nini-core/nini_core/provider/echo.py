"""Deterministic fake provider used by tests and by ``MemoryRuntime``.

A script is a queue of *turns*, each turn a list of provider events. Helper
builders keep the tests readable::

    script = [
        tool_turn(call("write", {"path": "hello.txt", "content": "hi"})),
        text_turn("done"),
    ]

When the script is exhausted the provider simply echoes the last user message,
so a runtime with no script still produces a complete (single-step) turn.
"""

from __future__ import annotations

import asyncio
import json
from collections import deque
from collections.abc import AsyncIterator, Iterable, Sequence
from typing import Any

from .base import (
    Done,
    ProviderEvent,
    ReasoningDelta,
    TextDelta,
    ToolCall,
    ToolCallDelta,
    Usage,
)

Turn = Sequence[ProviderEvent]
TurnSource = Iterable[Turn]


def divide(text: str, size: int) -> list[str]:
    if size <= 0:
        return [text]
    return [text[i : i + size] for i in range(0, len(text), size)] or [""]


def reasoning_turn(
    text: str,
    *,
    answer: str = "",
    chunk_size: int = 8,
    usage: Usage | None = None,
) -> list[ProviderEvent]:
    """A reasoning turn, streamed as ``reasoning`` pieces then an optional answer.

    With ``answer=""`` this is a chain-of-thought-only turn; providers that
    never emit final text make the agent report an empty turn.
    """
    events: list[ProviderEvent] = [ReasoningDelta(text=piece) for piece in divide(text, chunk_size)]
    if answer:
        events.extend(TextDelta(text=piece) for piece in divide(answer, chunk_size))
    output = max(len(text) // 4, 1) if text else 0
    output += max(len(answer) // 4, 1) if answer else 0
    events.append(
        Done(
            usage=usage
            or Usage(
                input_tokens=8,
                output_tokens=output,
                reasoning_tokens=max(len(text) // 4, 1) if text else 0,
            )
        )
    )
    return events


def text_turn(text: str, *, chunk_size: int = 8, usage: Usage | None = None) -> list[ProviderEvent]:
    """A plain text turn, streamed in ``chunk_size`` pieces."""
    events: list[ProviderEvent] = [TextDelta(text=piece) for piece in divide(text, chunk_size)]
    output = max(len(text) // 4, 1) if text else 0
    events.append(Done(usage=usage or Usage(input_tokens=8, output_tokens=output)))
    return events


def call(name: str, arguments: dict[str, Any] | None = None, *, id: str | None = None) -> ToolCall:
    return ToolCall(id=id or f"call_{name}", name=name, arguments=arguments or {})


def tool_turn(
    *calls: ToolCall,
    text: str = "",
    usage: Usage | None = None,
) -> list[ProviderEvent]:
    """A turn that optionally emits text and then requests tool calls."""
    events: list[ProviderEvent] = [TextDelta(text=piece) for piece in divide(text, 8)]
    for index, item in enumerate(calls):
        events.append(
            ToolCallDelta(
                index=index,
                id=item.id,
                name=item.name,
                arguments_delta=json.dumps(item.arguments, ensure_ascii=False),
            )
        )
    output = max(len(text) // 4, 1) if text else 0
    events.append(
        Done(
            usage=usage or Usage(input_tokens=8, output_tokens=output + len(calls)),
            tool_calls=list(calls),
        )
    )
    return events


class EchoProvider:
    """Scripted, offline, fully deterministic provider."""

    name = "echo"

    def __init__(
        self,
        script: TurnSource | None = None,
        *,
        model: str = "echo",
        delay: float = 0.0,
        chunk_size: int = 8,
        default_reply: str | None = None,
    ) -> None:
        self.model = model
        self.delay = float(delay)
        self.chunk_size = int(chunk_size)
        self.default_reply = default_reply
        self._script: deque[Turn] = deque(script or ())
        self._lock = asyncio.Lock()
        self.calls: list[list[dict[str, Any]]] = []

    def queue(self, *turns: Turn) -> None:
        self._script.extend(turns)

    async def _next_turn(self, messages: list[dict[str, Any]]) -> Turn:
        async with self._lock:
            if self._script:
                return self._script.popleft()
        return text_turn(self._default_text(messages), chunk_size=self.chunk_size)

    def _default_text(self, messages: list[dict[str, Any]]) -> str:
        if self.default_reply is not None:
            return self.default_reply
        for message in reversed(messages):
            if message.get("role") == "user":
                return str(message.get("content") or "")
        return ""

    async def stream(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        *,
        model: str | None = None,
    ) -> AsyncIterator[ProviderEvent]:
        self.calls.append(list(messages))
        turn = await self._next_turn(messages)
        for event in turn:
            if self.delay:
                await asyncio.sleep(self.delay)
            yield event


__all__ = [
    "EchoProvider",
    "call",
    "divide",
    "reasoning_turn",
    "text_turn",
    "tool_turn",
]
