"""`console.call.started` / `console.call.finished` (2026-12-08).

The window follows the live turn from two additive frames: `started` goes out
*before* the request, `finished` completes the same `call_id` with usage and the
settled prefix attribution. Both are registered in `nini-protocol`, so a client
can tell a known event from a future one (`Event.known`), and an older client
simply ignores them.
"""

from __future__ import annotations

import pytest
from core_helpers import event_data, event_seq, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, text_turn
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


async def test_started_precedes_finished_and_carries_the_same_call_id(tmp_path):
    provider = EchoProvider(
        [text_turn("hello", usage=Usage(input_tokens=100, output_tokens=5, cached_tokens=80))],
        delay=0.01,
    )
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("events")

    await runtime.prompt(session.id, "hi")
    await wait_until(lambda: not runtime.agent.is_running(session.id))

    events = [e for e in await runtime.replay(0) if event_type(e).startswith("console.call.")]
    assert [event_type(e) for e in events] == [
        "console.call.started",
        "console.call.finished",
    ]
    started, finished = events
    assert event_seq(started) < event_seq(finished)
    start = event_data(started)
    end = event_data(finished)
    assert start["call_id"] == end["call_id"]
    assert start["call_id"].startswith("call_")
    assert start["session"] == session.id
    assert start["turn"].startswith("turn_")
    assert start["request"]["messages"] >= 2
    assert start["prefix"]["reason"] == "first_call"
    assert end["usage"] == {"input": 100, "output": 5, "cached": 80, "reasoning": 0}
    assert end["cache_hit_rate"] == 0.8
    assert end["duration_ms"] >= 0
    assert set(end["response"]) == {"text_chars", "tool_calls"}
    assert "preview" not in end["response"]
    assert end["error"] is None
    # The final attribution travels on `finished`: a provider cache miss can
    # only be known once the usage arrived.
    assert end["prefix"]["reason"] == "first_call"
    await runtime.stop()


async def test_a_live_placeholder_is_in_the_ring_before_the_call_finishes(tmp_path):
    provider = EchoProvider(
        [text_turn("slow", usage=Usage(input_tokens=10, output_tokens=1))], delay=0.2
    )
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("live")

    await runtime.prompt(session.id, "hi")
    await wait_until(
        lambda: (
            bool(runtime.agent.console_log(session.id))
            and runtime.agent.console_log(session.id)[0].get("status") == "running"
        )
    )
    running = runtime.agent.console_log(session.id)[0]
    assert running["status"] == "running"
    assert running["usage"]["input"] == 0, "usage is not known yet"
    assert running["cache_hit_rate"] is None

    await wait_until(lambda: not runtime.agent.is_running(session.id))
    done = runtime.agent.console_log(session.id)[0]
    assert done["id"] == running["id"], "the placeholder is completed in place"
    assert done["status"] == "done"
    assert done["usage"]["input"] == 10
    await runtime.stop()
