"""The `/consolelog` dev window's in-memory model-call records (2026-12-08).

The window needs what the engine always threw away: one honest record per
provider request — request shape, response counts, usage, and the prompt-cache
hit rate. These tests pin the properties the UI relies on:

1. a successful call records the provider's own numbers, and
   ``cache_hit_rate == cached / input`` (no rounding in the engine);
2. ``input == 0`` yields ``None``, never a division by zero;
3. a failed request is recorded too (otherwise the one request worth debugging
   is the one the window cannot show);
4. the ring keeps only the newest 50 records per session;
5. the record holds **metrics only** — no preview, no message text, no tool
   arguments; the response text is joined from the transcript by `turn`.
"""

from __future__ import annotations

import json

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, text_turn
from nini_core.errors import AgentFailure
from nini_core.provider.base import Usage

pytestmark = pytest.mark.asyncio


async def make_runtime(tmp_path, provider=None):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider or EchoProvider(delay=0),
    )
    await runtime.start()
    return runtime


async def run_turn(runtime, session_id, text="hello"):
    message_id = await runtime.prompt(session_id, text)
    await wait_until(lambda: not runtime.agent.is_running(session_id))
    return message_id


class FailingProvider:
    """Raises inside the stream, before emitting anything."""

    name = "failing"
    # Matches no `providers.json` entry, so the turn cannot leave the machine
    # through the router (a real ref here would make this test hit the network).
    model = "echo"

    async def stream(self, messages, tools=None, *, model=None):
        raise AgentFailure("gateway refused the request", code="provider_error")
        yield  # pragma: no cover - makes this an async generator


async def test_a_successful_call_records_usage_and_cache_hit_rate(tmp_path):
    usage = Usage(input_tokens=12_345, output_tokens=678, cached_tokens=9_000)
    provider = EchoProvider([text_turn("done", usage=usage)])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("console log")

    await run_turn(runtime, session.id)

    items = runtime.console_log(session.id)
    assert len(items) == 1
    record = items[0]
    assert record["usage"] == {
        "input": 12_345,
        "output": 678,
        "cached": 9_000,
        "reasoning": 0,
    }
    # Exact ratio, not a rounded display value: the web formats it.
    assert record["cache_hit_rate"] == 9_000 / 12_345
    assert record["turn"].startswith("turn_")
    assert record["model"] == "echo"
    assert record["status"] == "done"
    assert record["prefix"]["reason"] == "first_call"
    await runtime.stop()


async def test_zero_input_tokens_reports_a_null_rate(tmp_path):
    provider = EchoProvider([text_turn("no usage", usage=Usage(input_tokens=0, output_tokens=4))])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("zero input")

    await run_turn(runtime, session.id)

    record = runtime.console_log(session.id)[0]
    assert record["usage"]["input"] == 0
    assert record["cache_hit_rate"] is None
    await runtime.stop()


async def test_a_failed_call_is_recorded_with_its_error_code(tmp_path):
    runtime = await make_runtime(tmp_path, FailingProvider())
    session = await runtime.create_session("failing")

    await run_turn(runtime, session.id)

    items = runtime.console_log(session.id)
    assert len(items) == 1, "a failed request must not vanish from the window"
    record = items[0]
    assert record["error"] == "provider_error"
    assert record["response"]["text_chars"] == 0
    assert record["cache_hit_rate"] is None
    await runtime.stop()


async def test_the_ring_keeps_only_the_newest_fifty(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("ring")

    seen: list[str] = []
    for index in range(51):
        await run_turn(runtime, session.id, f"turn {index}")
        seen.append(runtime.console_log(session.id, limit=1)[0]["id"])

    items = runtime.console_log(session.id)
    assert len(items) == 50
    ids = [item["id"] for item in items]
    assert len(set(ids)) == 50, "every call id is unique"
    # Newest first; the very first call has been dropped.
    assert ids[0] == seen[-1]
    assert ids[1] == seen[-2]
    assert seen[0] not in ids
    # `limit` narrows to the newest page, never the oldest.
    assert [item["id"] for item in runtime.console_log(session.id, limit=2)] == ids[:2]
    await runtime.stop()


async def test_the_record_is_a_summary_not_the_payload(tmp_path):
    reply = "x" * 500
    provider = EchoProvider([text_turn(reply)])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("preview")

    await run_turn(runtime, session.id)

    record = runtime.console_log(session.id)[0]
    assert set(record) == {
        "id",
        "at",
        "started_at",
        "turn",
        "model",
        "status",
        "request",
        "prefix",
        "response",
        "usage",
        "cache_hit_rate",
        "duration_ms",
    }
    assert set(record["request"]) == {"messages", "chars", "tools", "roles"}
    assert set(record["response"]) == {"text_chars", "tool_calls"}
    assert set(record["usage"]) == {"input", "output", "cached", "reasoning"}
    assert record["response"]["text_chars"] == 500
    # No content, no preview, no tool arguments anywhere in the record.
    blob = json.dumps(record, ensure_ascii=False)
    assert "x" * 300 not in blob
    assert "preview" not in record["response"]
    assert "arguments" not in blob
    await runtime.stop()
