"""Contract §34 (2026-12-24): automatic segments instead of waiting for "继续".

The reported defect (RCA, session ``Nini-main``): 24 of 41 user messages were a
bare "继续" because a budget / checkpoint exhausted the turn and handed control
back to the human. These tests pin the replacement:

* a token budget, a time budget or the step interval opens the next **segment**
  in the same turn: counters reset, a deterministic progress summary is injected
  through the system directive (no new user message, no extra model call), and
  the same ``turn_id`` keeps running;
* whole-turn safety ceilings (segments / active seconds / total tokens) still
  end the turn with ``checkpoint_exhausted`` and name the cap that fired;
* ``auto_continue_on_budget=False`` restores the old stop-at-budget behaviour;
* tool execution time is excluded from the seconds budgets;
* abort / stop still take effect immediately.
"""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, Usage, call, text_turn, tool_turn
from nini_core.agent import (
    CONTINUE_DIRECTIVE,
    DEFAULT_AUTO_CONTINUE_ON_BUDGET,
    DEFAULT_MAX_AUTO_CONTINUES,
    DEFAULT_MAX_TURN_STEPS,
    DEFAULT_TURN_TOTAL_SECONDS,
    DEFAULT_TURN_TOTAL_TOKENS,
    progress_directive,
)
from nini_core.runtime import (
    resolve_auto_continue_on_budget,
    resolve_max_turn_steps,
    resolve_turn_total_seconds,
    resolve_turn_total_tokens,
)
from nini_core.tools.base import Tool, ToolResult

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash", "tick"}


class FakeClock:
    """Deterministic monotonic clock for the budget accounting."""

    def __init__(self, start: float = 1000.0) -> None:
        self.t = float(start)

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += float(seconds)


class TickTool(Tool):
    """Test tool that advances the fake clock (simulates a long command)."""

    name = "tick"
    description = "advance the test clock"
    schema = {"type": "object", "properties": {"seconds": {"type": "number"}}}

    def __init__(self, clock: FakeClock) -> None:
        self.clock = clock

    async def _run(self, args, ctx):  # noqa: ANN001 - test double
        self.clock.advance(float(args.get("seconds", 0.0)))
        return ToolResult(ok=True, output="ticked")


class TickingProvider(EchoProvider):
    """Echo provider that advances the fake clock on every model call."""

    def __init__(self, script, clock: FakeClock, tick: float) -> None:
        super().__init__(script)
        self.clock = clock
        self.tick = float(tick)

    async def stream(self, messages, tools=None, *, model=None):
        self.clock.advance(self.tick)
        async for event in super().stream(messages, tools, model=model):
            yield event


class GatedProvider(EchoProvider):
    """Echo provider that blocks on a chosen call until the test releases it."""

    def __init__(self, script, block_on: int) -> None:
        super().__init__(script)
        self.block_on = int(block_on)
        self.calls_seen = 0
        self.entered = asyncio.Event()
        self.gate = asyncio.Event()

    async def stream(self, messages, tools=None, *, model=None):
        self.calls_seen += 1
        if self.calls_seen == self.block_on:
            self.entered.set()
            await self.gate.wait()
        async for event in super().stream(messages, tools, model=model):
            yield event


async def make_runtime(tmp_path, script=None, *, provider=None, clock=None, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider if provider is not None else EchoProvider(script),
        auto_allow=AUTO_ALL,
        clock=clock,
        **kwargs,
    )
    await runtime.start()
    return runtime


async def wait_idle(runtime, session_id, timeout=30.0):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


def of_type(events, kind):
    return [event_data(event) for event in events if event_type(event) == kind]


def write_turns(count: int, *, usage: Usage | None = None, text: str = ""):
    return [
        tool_turn(
            call("write", {"path": f"f{index}.txt", "content": str(index)}, id=f"call_{index}"),
            usage=usage,
            text=text,
        )
        for index in range(count)
    ]


async def last_assistant_text(runtime, session_id) -> str:
    messages = await runtime.list_messages(session_id)
    last = [message for message in messages if str(message.role) == "assistant"][-1]
    return "".join(part.text or "" for part in last.parts if str(part.type) == "text")


# ---------------------------------------------------------------------------
# the deterministic progress summary
# ---------------------------------------------------------------------------


def test_progress_directive_is_deterministic_and_reflects_the_segment():
    kwargs = dict(
        attempt=2,
        segment=3,
        steps=70,
        segment_steps=6,
        trigger="tokens",
        tokens_used=412_000,
        segment_tokens_used=401_000,
        token_budget=400_000,
        active_seconds=125.0,
        second_budget=1800.0,
        tool_calls=5,
        tools_ok=4,
        tool_names={"write": 3, "bash": 2},
        last_text="wrote three files\nnext: run tests",
        locale="zh",
    )
    text = progress_directive(**kwargs)
    assert text == progress_directive(**kwargs), "the same inputs must render the same bytes"
    assert text.endswith(CONTINUE_DIRECTIVE)
    assert "第 3 段" in text
    assert "自动继续第 2 次" in text
    assert "token 预算耗尽" in text
    assert "本段 6 步" in text and "累计 70 步" in text
    assert "401,000/400,000" in text and "412,000" in text
    assert "2 分钟" in text and "30 分钟" in text
    assert "工具调用本段成功 4/5(write×3, bash×2)" in text
    assert "wrote three files next: run tests" in text, "last text is collapsed to one line"
    assert "继续未完成的工作" in text

    long_text = progress_directive(**{**kwargs, "last_text": "x" * 500})
    assert "x" * 500 not in long_text, "the recent-output snippet must stay bounded"
    assert long_text.endswith(CONTINUE_DIRECTIVE)

    english = progress_directive(**{**kwargs, "locale": "en"})
    assert "Auto-continue progress" in english
    assert "continue the unfinished work" in english
    assert "segment 3" in english and "auto-continue #2" in english
    assert english.endswith(CONTINUE_DIRECTIVE)


def test_defaults_and_env_config_for_auto_continue(monkeypatch, caplog):
    # 2026-12-31 stop-loss: 64 -> 8, 7200 -> 3600, 2M -> 1M, plus 160 steps.
    assert DEFAULT_MAX_AUTO_CONTINUES == 8
    assert DEFAULT_AUTO_CONTINUE_ON_BUDGET is True
    assert DEFAULT_TURN_TOTAL_SECONDS == 3600.0
    assert DEFAULT_TURN_TOTAL_TOKENS == 1_000_000
    assert DEFAULT_MAX_TURN_STEPS == 160

    monkeypatch.delenv("NINI_AUTO_CONTINUE_ON_BUDGET", raising=False)
    assert resolve_auto_continue_on_budget() is True
    for raw, expected in (
        ("0", False),
        ("1", True),
        ("false", False),
        ("true", True),
        ("OFF", False),
        ("on", True),
    ):
        monkeypatch.setenv("NINI_AUTO_CONTINUE_ON_BUDGET", raw)
        assert resolve_auto_continue_on_budget() is expected
    assert resolve_auto_continue_on_budget(False) is False, "an explicit argument wins"

    monkeypatch.setenv("NINI_AUTO_CONTINUE_ON_BUDGET", "maybe")
    with caplog.at_level("WARNING"):
        assert resolve_auto_continue_on_budget() is DEFAULT_AUTO_CONTINUE_ON_BUDGET
    assert "NINI_AUTO_CONTINUE_ON_BUDGET" in caplog.text

    monkeypatch.setenv("NINI_TURN_TOTAL_SECONDS", "-1")
    monkeypatch.setenv("NINI_TURN_TOTAL_TOKENS", "many")
    with caplog.at_level("WARNING"):
        assert resolve_turn_total_seconds() == DEFAULT_TURN_TOTAL_SECONDS
        assert resolve_turn_total_tokens() == DEFAULT_TURN_TOTAL_TOKENS
    monkeypatch.setenv("NINI_TURN_TOTAL_SECONDS", "120")
    monkeypatch.setenv("NINI_TURN_TOTAL_TOKENS", "999")
    assert resolve_turn_total_seconds() == 120.0
    assert resolve_turn_total_tokens() == 999
    assert resolve_turn_total_seconds(30) == 30.0
    assert resolve_turn_total_tokens(500) == 500

    monkeypatch.delenv("NINI_MAX_TURN_STEPS", raising=False)
    assert resolve_max_turn_steps() == DEFAULT_MAX_TURN_STEPS
    monkeypatch.setenv("NINI_MAX_TURN_STEPS", "0")
    assert resolve_max_turn_steps() == 0, "0 disables the step guard"
    monkeypatch.setenv("NINI_MAX_TURN_STEPS", "12")
    assert resolve_max_turn_steps() == 12
    monkeypatch.setenv("NINI_MAX_TURN_STEPS", "-1")
    with caplog.at_level("WARNING"):
        assert resolve_max_turn_steps() == DEFAULT_MAX_TURN_STEPS
    monkeypatch.setenv("NINI_MAX_TURN_STEPS", "many")
    with caplog.at_level("WARNING"):
        assert resolve_max_turn_steps() == DEFAULT_MAX_TURN_STEPS
    assert resolve_max_turn_steps(7) == 7, "an explicit argument wins"


@pytest.mark.asyncio
async def test_default_ceiling_runs_past_the_old_twelve_continuation_limit(tmp_path):
    """Default max_auto_continues is 8 (2026-12-31 stop-loss: 64 -> 8).

    Step checkpoints no longer consume the count for a root turn (2026-12-29
    revision), so the default still carries this turn through 13 checkpoints
    to completion; the wire ceiling reports the new default (8).
    """
    runtime = await make_runtime(tmp_path, write_turns(27) + [text_turn("done")], max_iterations=2)
    session = await runtime.create_session("default-ceiling")
    await runtime.prompt(session.id, "long task")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    checkpoints = of_type(events, "turn.checkpoint")
    assert [item["attempt"] for item in checkpoints] == list(range(1, 14))
    assert all(
        item["max_auto_continues"] == DEFAULT_MAX_AUTO_CONTINUES == 8 for item in checkpoints
    )
    finished = of_type(events, "turn.finished")[-1]
    assert finished["reason"] == "completed", "the default ceiling must not stop at the old 12"
    assert finished["steps"] == 28
    await runtime.stop()


@pytest.mark.asyncio
async def test_default_budget_ceiling_stops_after_8_continuations(tmp_path):
    """Step checkpoints no longer consume the count (2026-12-29 revision), so the
    default 8 bounds **budget-triggered** segments: an exhausted budget opens the
    next segment 8 times, then wraps up with checkpoint_exhausted/budget_hit."""
    runtime = await make_runtime(
        tmp_path,
        write_turns(20) + [text_turn("summary")],
        max_iterations=8,
        turn_budget_tokens=5,  # every round exhausts the segment budget
    )
    session = await runtime.create_session("default-ceiling-stop")
    await runtime.prompt(session.id, "very long task")
    await wait_idle(runtime, session.id, timeout=120.0)

    events = await runtime.replay(0)
    checkpoints = of_type(events, "turn.checkpoint")
    assert [item["attempt"] for item in checkpoints] == list(range(1, 9))
    assert all(item["budget_hit"] == "tokens" for item in checkpoints)
    finished = of_type(events, "turn.finished")[-1]
    assert finished["reason"] == "checkpoint_exhausted"
    assert finished["budget_hit"] == "tokens"
    assert finished["checkpoints"] == 8
    await runtime.stop()


# ---------------------------------------------------------------------------
# token budget -> next segment in the same turn
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_token_budget_auto_continues_in_the_same_turn_with_progress(tmp_path):
    script = [
        tool_turn(
            call("write", {"path": "f0.txt", "content": "0"}, id="call_0"),
            text="step one output",
        ),
        tool_turn(
            call("write", {"path": "f1.txt", "content": "1"}, id="call_1"),
            text="step two output",
        ),
        tool_turn(
            call("write", {"path": "f2.txt", "content": "2"}, id="call_2"),
            text="step three output",
        ),
        text_turn("已完成: f0-f2。剩余: f3。"),
    ]
    runtime = await make_runtime(
        tmp_path,
        script,
        max_iterations=8,
        max_auto_continues=2,
        turn_budget_tokens=5,  # below one step's usage (8 input + 1 output)
    )
    session = await runtime.create_session("token-auto")
    user_message_id = await runtime.prompt(session.id, "write files")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    checkpoints = of_type(events, "turn.checkpoint")
    assert [item["attempt"] for item in checkpoints] == [1, 2]
    assert [item["segment"] for item in checkpoints] == [2, 3]
    assert [item["budget_hit"] for item in checkpoints] == ["tokens", "tokens"]
    assert [item["budget"] for item in checkpoints] == [5, 5]
    assert [item["step"] for item in checkpoints] == [1, 2]
    assert all(item["auto"] is True for item in checkpoints)
    assert all(item["auto_continue_on_budget"] is True for item in checkpoints)
    assert all(item["max_auto_continues"] == 2 for item in checkpoints)
    assert all(item["message_id"] == user_message_id for item in checkpoints)
    assert [item["segment_tokens_used"] for item in checkpoints] == [12, 12], (
        "each segment's token counter really reset (8 input + 4 output per round)"
    )
    assert checkpoints[1]["tokens_used"] > checkpoints[0]["tokens_used"], (
        "the whole-turn total keeps accumulating"
    )
    assert all(isinstance(item["elapsed_ms"], int) for item in checkpoints)

    # Same turn: one started bracket, one finished bracket, no new user message.
    assert len(of_type(events, "turn.started")) == 1
    finished = of_type(events, "turn.finished")
    assert len(finished) == 1
    assert finished[0]["reason"] == "checkpoint_exhausted"
    assert finished[0]["checkpoints"] == 2
    assert finished[0]["budget_hit"] == "tokens"
    assert finished[0]["budget"] == 5
    assert finished[0]["steps"] == 4, "3 tool rounds + the wrap-up round"

    for index in range(3):
        assert (tmp_path / "ws" / f"f{index}.txt").read_text() == str(index)
    assert not (tmp_path / "ws" / "f3.txt").exists(), "the loop stopped at max_auto_continues"

    messages = await runtime.list_messages(session.id)
    assert [message.role for message in messages].count("user") == 1
    assert all("自动续段进度" not in (message.content or "") for message in messages)

    # Every provider request keeps a single user turn; the progress summary is
    # injected as a system-level directive for the segment being started.
    calls = runtime.provider.calls  # type: ignore[attr-defined]
    assert len(calls) == 4
    for sent in calls:
        assert [message["role"] for message in sent].count("user") == 1
    assert "自动续段进度" not in calls[0][0]["content"]
    assert "第 2 段" in calls[1][0]["content"]
    assert "token 预算耗尽" in calls[1][0]["content"]
    assert "step one output" in calls[1][0]["content"]
    assert "(write×1)" in calls[1][0]["content"]
    assert CONTINUE_DIRECTIVE in calls[1][0]["content"]
    assert "第 3 段" in calls[2][0]["content"]
    assert "step two output" in calls[2][0]["content"]
    await runtime.stop()


# ---------------------------------------------------------------------------
# seconds budget -> next segment (injected clock, no long sleeps)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_seconds_budget_auto_continues_with_a_fake_clock(tmp_path):
    clock = FakeClock()
    provider = TickingProvider(write_turns(2) + [text_turn("done summary")], clock, tick=11.0)
    runtime = await make_runtime(
        tmp_path,
        provider=provider,
        clock=clock,
        max_iterations=8,
        max_auto_continues=1,
        turn_budget_seconds=10.0,
        turn_total_seconds=3600.0,
    )
    session = await runtime.create_session("seconds-auto")
    await runtime.prompt(session.id, "two files")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    checkpoints = of_type(events, "turn.checkpoint")
    assert len(checkpoints) == 1
    assert checkpoints[0]["budget_hit"] == "seconds"
    assert checkpoints[0]["budget"] == 10.0
    assert checkpoints[0]["attempt"] == 1
    assert checkpoints[0]["segment"] == 2
    assert checkpoints[0]["step"] == 1

    finished = of_type(events, "turn.finished")[-1]
    assert finished["reason"] == "checkpoint_exhausted"
    assert finished["checkpoints"] == 1
    assert finished["budget_hit"] == "seconds"
    assert finished["budget"] == 10.0
    assert finished["steps"] == 3  # two tool rounds + the wrap-up round

    assert (tmp_path / "ws" / "f0.txt").exists()
    assert (tmp_path / "ws" / "f1.txt").exists(), "the second segment really ran"
    assert not (tmp_path / "ws" / "f2.txt").exists()
    messages = await runtime.list_messages(session.id)
    assert [message.role for message in messages].count("user") == 1
    assert await last_assistant_text(runtime, session.id) == "done summary"
    await runtime.stop()


# ---------------------------------------------------------------------------
# step interval -> next segment with progress summary
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_step_interval_auto_continue_resets_window_and_injects_progress(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        write_turns(5) + [text_turn("all done")],
        max_iterations=2,
        max_auto_continues=2,
    )
    session = await runtime.create_session("steps-auto")
    await runtime.prompt(session.id, "five files")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    checkpoints = of_type(events, "turn.checkpoint")
    assert [item["attempt"] for item in checkpoints] == [1, 2]
    assert [item["step"] for item in checkpoints] == [2, 4]
    assert [item["segment"] for item in checkpoints] == [2, 3]
    assert [item["budget_hit"] for item in checkpoints] == ["steps", "steps"]
    assert [item["budget"] for item in checkpoints] == [2, 2]
    assert all(item["auto"] is True for item in checkpoints)

    finished = of_type(events, "turn.finished")
    assert len(finished) == 1
    assert finished[0]["reason"] == "completed"
    assert finished[0]["checkpoints"] == 2
    assert finished[0]["steps"] == 6, "5 tool rounds + the final answer"
    assert (tmp_path / "ws" / "f4.txt").read_text() == "4"

    messages = await runtime.list_messages(session.id)
    assert [message.role for message in messages].count("user") == 1
    calls = runtime.provider.calls  # type: ignore[attr-defined]
    assert "第 2 段" in calls[2][0]["content"]
    assert "步数检查点" in calls[2][0]["content"]
    assert "第 3 段" in calls[4][0]["content"]
    for sent in calls:
        assert [message["role"] for message in sent].count("user") == 1
    await runtime.stop()


# ---------------------------------------------------------------------------
# whole-turn safety ceilings
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_total_token_ceiling_stops_auto_continue_chain_with_reason(tmp_path):
    script = [
        tool_turn(
            call("write", {"path": "f0.txt", "content": "0"}, id="call_0"),
            usage=Usage(input_tokens=80),
        ),
        tool_turn(
            call("write", {"path": "f1.txt", "content": "1"}, id="call_1"),
            usage=Usage(input_tokens=80),
        ),
        [],  # silent wrap-up -> the engine notice names the cap
    ]
    runtime = await make_runtime(
        tmp_path,
        script,
        max_iterations=8,
        max_auto_continues=5,
        turn_budget_tokens=100,
        turn_total_tokens=150,
    )
    session = await runtime.create_session("total-tokens")
    await runtime.prompt(session.id, "work")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    assert not of_type(events, "turn.checkpoint"), "a safety ceiling never opens a new segment"
    finished = of_type(events, "turn.finished")[-1]
    assert finished["reason"] == "checkpoint_exhausted"
    assert finished["budget_hit"] == "total_tokens"
    assert finished["budget"] == 150
    assert finished["tokens_used"] >= 160
    assert "checkpoints" not in finished
    assert finished["steps"] == 3  # two tool rounds + the wrap-up round

    text = await last_assistant_text(runtime, session.id)
    assert "总 token 保护上限" in text
    assert "/150" in text
    await runtime.stop()


@pytest.mark.asyncio
async def test_total_seconds_ceiling_stops_auto_continue_chain_with_reason(tmp_path):
    clock = FakeClock()
    provider = TickingProvider(write_turns(2) + [text_turn("unused")], clock, tick=11.0)
    runtime = await make_runtime(
        tmp_path,
        provider=provider,
        clock=clock,
        max_iterations=8,
        max_auto_continues=5,
        turn_budget_seconds=10.0,
        turn_total_seconds=15.0,
    )
    session = await runtime.create_session("total-seconds")
    await runtime.prompt(session.id, "work")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    checkpoints = of_type(events, "turn.checkpoint")
    assert len(checkpoints) == 1, "one segment was opened before the total ceiling fired"
    assert checkpoints[0]["budget_hit"] == "seconds"
    finished = of_type(events, "turn.finished")[-1]
    assert finished["reason"] == "checkpoint_exhausted"
    assert finished["budget_hit"] == "total_seconds"
    assert finished["budget"] == 15.0
    assert finished["checkpoints"] == 1
    assert finished["steps"] == 3
    await runtime.stop()


# ---------------------------------------------------------------------------
# auto_continue_on_budget=False keeps the old contract
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_auto_continue_on_budget_false_keeps_the_old_stop(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        write_turns(3) + [text_turn("summary")],
        max_iterations=8,
        max_auto_continues=3,
        auto_continue_on_budget=False,
        turn_budget_tokens=5,
    )
    assert runtime.info()["auto_continue_on_budget"] is False
    session = await runtime.create_session("legacy-budget")
    await runtime.prompt(session.id, "three files")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    assert not of_type(events, "turn.checkpoint")
    finished = of_type(events, "turn.finished")[-1]
    assert finished["reason"] == "checkpoint_exhausted"
    assert finished["budget_hit"] == "tokens"
    assert finished["steps"] == 2, "one tool round + the wrap-up round"
    assert not (tmp_path / "ws" / "f1.txt").exists()
    await runtime.stop()


@pytest.mark.asyncio
async def test_info_exposes_auto_continue_knobs_and_keeps_budget_fields(tmp_path, monkeypatch):
    monkeypatch.setenv("NINI_AUTO_CONTINUE_ON_BUDGET", "off")
    monkeypatch.setenv("NINI_TURN_TOTAL_SECONDS", "300")
    monkeypatch.setenv("NINI_TURN_TOTAL_TOKENS", "700")
    runtime = await make_runtime(tmp_path, [text_turn("hi")])
    info = runtime.info()
    assert info["auto_continue_on_budget"] is False
    assert info["turn_total_seconds"] == 300.0
    assert info["turn_total_tokens"] == 700
    for key in (
        "max_iterations",
        "max_auto_continues",
        "turn_budget_seconds",
        "turn_budget_tokens",
    ):
        assert key in info, f"existing budget field {key} must stay exposed"
    await runtime.stop()


# ---------------------------------------------------------------------------
# tool time is not charged to the seconds budgets
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_tool_time_is_excluded_from_the_seconds_budget(tmp_path):
    clock = FakeClock()
    runtime = await make_runtime(
        tmp_path,
        [tool_turn(call("tick", {"seconds": 100}, id="call_0")), text_turn("done")],
        clock=clock,
        max_iterations=8,
        max_auto_continues=0,
        turn_budget_seconds=10.0,
        turn_total_seconds=1000.0,
    )
    runtime.tools.register(TickTool(clock))
    session = await runtime.create_session("tool-time")
    await runtime.prompt(session.id, "run a long command")
    await wait_idle(runtime, session.id)

    finished = of_type(await runtime.replay(0), "turn.finished")[-1]
    assert finished["reason"] == "completed", "tool execution time must not burn the budget"
    assert "budget_hit" not in finished
    assert clock() >= 1100.0, "the fake tool really consumed 100 s of wall clock"

    # The accounting seams the loop uses, in isolation:
    agent = runtime.agent
    turn = {
        "started_monotonic": 1000.0,
        "segment_started_monotonic": 1000.0,
        "tool_seconds": 100.0,
        "total_tool_seconds": 100.0,
        "budget_tokens": None,
        "budget_seconds": None,
    }
    assert agent._active_seconds(turn) == pytest.approx(0.0)
    assert agent._active_seconds(turn, whole_turn=True) == pytest.approx(0.0)
    assert agent._budget_exhausted(turn, 0) is None
    assert agent._total_budget_exhausted(turn, 0) is None
    turn["tool_seconds"] = 0.0
    turn["total_tool_seconds"] = 0.0
    assert agent._budget_exhausted(turn, 0) == "seconds"
    await runtime.stop()


# ---------------------------------------------------------------------------
# pinned child slice stays hard (ADR-0014)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_pinned_child_budget_stays_hard_with_auto_continue_on(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        write_turns(3) + [text_turn("summary")],
        max_iterations=8,
        max_auto_continues=5,
        turn_budget_tokens=5,
    )
    session = await runtime.create_session("child-like")
    runtime.agent.set_turn_budget(session.id, tokens=5, seconds=1800.0)
    await runtime.prompt(session.id, "work")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    assert not of_type(events, "turn.checkpoint")
    finished = of_type(events, "turn.finished")[-1]
    assert finished["reason"] == "checkpoint_exhausted"
    assert finished["budget_hit"] == "tokens"
    assert finished["budget"] == 5
    await runtime.stop()


# ---------------------------------------------------------------------------
# explicit abort / stop
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_abort_during_a_budget_auto_continued_turn_stops_immediately(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        write_turns(40) + [text_turn("done")],
        max_iterations=1000,
        max_auto_continues=100,
        turn_budget_tokens=5,
    )
    runtime.provider.delay = 0.01  # type: ignore[attr-defined]
    session = await runtime.create_session("abort-auto")
    await runtime.prompt(session.id, "many files")
    loop = asyncio.get_running_loop()
    deadline = loop.time() + 30
    while loop.time() < deadline:
        events = await runtime.replay(0)
        if any(event_type(item) == "turn.checkpoint" for item in events):
            break
        await asyncio.sleep(0.01)
    else:  # pragma: no cover - the loop never reached the budget
        raise AssertionError("no checkpoint was published before the abort")
    await asyncio.wait_for(runtime.abort(session.id), timeout=20)
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    checkpoints = of_type(events, "turn.checkpoint")
    finished = of_type(events, "turn.finished")
    assert len(finished) == 1, "abort must not publish a second turn.finished"
    assert finished[0]["reason"] == "aborted"
    assert finished[0]["checkpoints"] == len(checkpoints) >= 1
    assert event_type(events[-1]) == "turn.finished"
    assert not [item for item in events if event_type(item) == "error"]
    await runtime.stop()


@pytest.mark.asyncio
async def test_runtime_stop_interrupts_a_running_auto_continued_turn(tmp_path):
    provider = GatedProvider(write_turns(10) + [text_turn("done")], block_on=2)
    runtime = await make_runtime(
        tmp_path, provider=provider, max_iterations=1, max_auto_continues=5
    )
    session = await runtime.create_session("stop-auto")
    await runtime.prompt(session.id, "many files")
    await asyncio.wait_for(provider.entered.wait(), timeout=10)

    events = await runtime.replay(0)
    assert len(of_type(events, "turn.checkpoint")) == 1
    assert not of_type(events, "turn.finished"), "the auto-continued turn is still running"

    await asyncio.wait_for(runtime.stop(), timeout=15)
    assert not runtime.agent.is_running(session.id)
    assert provider.calls_seen == 2, "no further segment was started after stop()"
