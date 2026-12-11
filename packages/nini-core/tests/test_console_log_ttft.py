"""First-token sampling: which stream events anchor `first_token_ms` (T691).

`first_token_ms` is the first **streaming delta's** distance from `started`,
measured with the same `time.monotonic()` clock as `duration_ms`. Three delta
classes count — text, reasoning and tool-call — because a DeepSeek reasoning
model streams its chain of thought first (`ReasoningDelta`) and a tool-only
response may produce neither text nor reasoning (`ToolCallDelta`). Counting
only text would turn TTFT into "time until the chain of thought finished".

The negative half matters as much: a call that never streams a single delta
(a direct `ErrorEvent`, or a failure after a retry) must persist the row with
`first_token_ms = NULL`. Writing 0 there would draw a completely failed call as
"instant first token" — a false claim, not a missing value.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from core_helpers import wait_until
from nini_core import SqliteRuntime
from nini_core.provider.base import (
    Done,
    ErrorEvent,
    ReasoningDelta,
    Retried,
    TextDelta,
    Usage,
)

pytestmark = pytest.mark.asyncio


class SlowReasoningProvider:
    """Waits 100 ms, streams reasoning, then text — the DeepSeek ordering."""

    name = "slow-reasoning"
    model = "echo"
    provider_id = "deepseek-mainland"

    def __init__(self, *, first_delay: float = 0.1) -> None:
        self.first_delay = first_delay

    async def stream(self, messages: list[dict[str, Any]], tools=None, *, model=None) -> Any:
        await asyncio.sleep(self.first_delay)
        yield ReasoningDelta(text="thinking about it")
        # The gap between the two delta classes is the part that would have been
        # measured wrongly if `ReasoningDelta` were not a sampling point.
        await asyncio.sleep(0.05)
        yield TextDelta(text="answer")
        yield Done(usage=Usage(input_tokens=12, output_tokens=64))


class FailingStreamProvider:
    """Fails with an `ErrorEvent` before emitting any delta (optionally after a retry)."""

    name = "failing-stream"
    model = "echo"

    def __init__(self, *, retried: bool = False) -> None:
        self.retried = retried

    async def stream(self, messages, tools=None, *, model=None):
        if self.retried:
            yield Retried(attempt=2, reason="transport closed before first delta")
        yield ErrorEvent(code="provider_error", message="gateway refused the request")


async def _runtime(tmp_path, provider) -> SqliteRuntime:
    runtime = SqliteRuntime(
        db_path=tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
    )
    await runtime.start()
    return runtime


async def _one_turn(runtime, session_id: str) -> None:
    await runtime.prompt(session_id, "hello")
    await wait_until(lambda: not runtime.agent.is_running(session_id))


async def _columns(runtime, session_id: str):
    cursor = await runtime.store.db.execute(
        "SELECT first_token_ms, duration_ms, error, provider FROM console_calls WHERE session=?",
        (session_id,),
    )
    return await cursor.fetchone()


async def test_a_reasoning_delta_is_the_first_token(tmp_path):
    runtime = await _runtime(tmp_path, SlowReasoningProvider())
    try:
        session = await runtime.create_session("ttft")
        await _one_turn(runtime, session.id)

        first_token_ms, duration_ms, error, provider = await _columns(runtime, session.id)
        assert error is None
        # 100 ms before the first delta; the window allows scheduling jitter.
        assert 80 <= first_token_ms <= 200, first_token_ms
        assert duration_ms >= first_token_ms
        # The provider id, not the UI label.
        assert provider == "deepseek-mainland"
    finally:
        await runtime.stop()


async def test_an_error_before_any_delta_persists_null_first_token(tmp_path):
    runtime = await _runtime(tmp_path, FailingStreamProvider())
    try:
        session = await runtime.create_session("failed")
        await _one_turn(runtime, session.id)

        first_token_ms, duration_ms, error, _provider = await _columns(runtime, session.id)
        assert first_token_ms is None, "no delta arrived — 0 would be a false 'instant'"
        assert error == "provider_error"
        # The row exists anyway: the failure is the call most worth debugging.
        assert duration_ms is not None
    finally:
        await runtime.stop()


async def test_a_failure_after_a_retry_still_has_no_first_token(tmp_path):
    runtime = await _runtime(tmp_path, FailingStreamProvider(retried=True))
    try:
        session = await runtime.create_session("retried")
        await _one_turn(runtime, session.id)

        cursor = await runtime.store.db.execute(
            "SELECT COUNT(*), MAX(first_token_ms) FROM console_calls WHERE session=?",
            (session.id,),
        )
        total, first_token_ms = await cursor.fetchone()
        # `Retried` is not a second call (same `call_id`), and it emitted nothing.
        assert total == 1
        assert first_token_ms is None
    finally:
        await runtime.stop()


async def test_a_tool_call_delta_also_anchors_the_first_token(tmp_path):
    """A pure tool-call response may have no text/reasoning at all."""

    class ToolOnlyProvider:
        name = "tool-only"
        model = "echo"

        def __init__(self) -> None:
            self.turns = 0

        async def stream(self, messages, tools=None, *, model=None):
            from nini_core.provider.base import ToolCall, ToolCallDelta

            self.turns += 1
            if self.turns == 1:
                # No text, no reasoning: the tool-call delta is the first packet.
                await asyncio.sleep(0.1)
                yield ToolCallDelta(
                    index=0,
                    id="call_x",
                    name="write",
                    arguments_delta='{"path": "a.txt", "content": "x"}',
                )
                yield Done(
                    usage=Usage(input_tokens=20, output_tokens=9),
                    tool_calls=[
                        ToolCall(
                            id="call_x",
                            name="write",
                            arguments={"path": "a.txt", "content": "x"},
                        )
                    ],
                )
                return
            # Second step of the same turn: the model answers after the tool ran.
            yield TextDelta(text="done")
            yield Done(usage=Usage(input_tokens=40, output_tokens=2))

    runtime = await _runtime(tmp_path, ToolOnlyProvider())
    try:
        session = await runtime.create_session("tool")
        await _one_turn(runtime, session.id)
        cursor = await runtime.store.db.execute(
            "SELECT first_token_ms, duration_ms FROM console_calls"
            " WHERE session=? ORDER BY rowid ASC LIMIT 1",
            (session.id,),
        )
        first_token_ms, duration_ms = await cursor.fetchone()
        assert first_token_ms is not None
        assert 80 <= first_token_ms <= 200
        assert duration_ms >= first_token_ms
        # Two steps → two rows; the tool-only one is the interesting one.
        cursor = await runtime.store.db.execute(
            "SELECT COUNT(*) FROM console_calls WHERE session=?", (session.id,)
        )
        assert (await cursor.fetchone())[0] == 2
    finally:
        await runtime.stop()
