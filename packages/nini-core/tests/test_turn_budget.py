"""Contract §34 rule 4: *which* budget ended the turn, and what it counts.

The reported defect (2026-12-04, production event):

    {"reason":"checkpoint_exhausted","steps":18,"iterations":32,"duration_ms":44028}

An 18-step, 44-second turn ended as if it had hit the 32-step cap, and the TUI
told the user "本回合已自动继续 0 次（共 18 步），达到上限" — none of which was
true. Two real bugs:

* the copy never named the budget, so a token-budget stop read as a step limit;
* ``_usage_tokens`` charged ``input + output + reasoning``, but ``input_tokens``
  is the provider's ``prompt_tokens`` *including* the prompt-cache hit and
  ``output_tokens`` is ``completion_tokens`` *including* reasoning. Cached tokens
  cost ~10x less and thinking tokens were charged twice, so the 400k budget
  drained orders of magnitude early.

These tests pin the accounting, the copy and the new optional ``turn.finished``
fields (``budget_hit`` / ``tokens_used`` / ``budget``).
"""

from __future__ import annotations

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, Usage, call, text_turn, tool_turn
from nini_core.agent import _usage_tokens, checkpoint_notice
from nini_core.subagent import SUBAGENT_TURN_BUDGET_SECONDS, SUBAGENT_TURN_BUDGET_TOKENS

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}


async def make_runtime(tmp_path, script, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(script),
        auto_allow=AUTO_ALL,
        **kwargs,
    )
    await runtime.start()
    return runtime


async def wait_idle(runtime, session_id, timeout=30.0):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


def of_type(events, kind):
    return [event_data(event) for event in events if event_type(event) == kind]


def write_turns(count: int, *, usage: Usage | None = None):
    return [
        tool_turn(call("write", {"path": f"f{index}.txt", "content": str(index)}), usage=usage)
        for index in range(count)
    ]


async def last_assistant_text(runtime, session_id) -> str:
    messages = await runtime.list_messages(session_id)
    last = [message for message in messages if str(message.role) == "assistant"][-1]
    return "".join(part.text or "" for part in last.parts if str(part.type) == "text")


# ---------------------------------------------------------------------------
# accounting: only real work counts
# ---------------------------------------------------------------------------


def test_usage_tokens_without_a_cache_is_input_plus_output():
    """`output_tokens` is raw `completion_tokens`; reasoning is already inside it."""
    usage = Usage(input_tokens=1000, output_tokens=100, reasoning_tokens=50)
    assert _usage_tokens(usage) == 1100


def test_usage_tokens_subtracts_the_prompt_cache_hit():
    """`input_tokens` is `prompt_tokens` (cache included); only the miss counts."""
    usage = Usage(input_tokens=1000, output_tokens=100, reasoning_tokens=50, cached_tokens=900)
    assert _usage_tokens(usage) == 200, "100 non-cached input + 100 output"


def test_usage_tokens_is_zero_when_every_input_token_was_cached():
    usage = Usage(input_tokens=1000, output_tokens=100, cached_tokens=1000)
    assert _usage_tokens(usage) == 100


def test_usage_tokens_floors_a_broken_negative_at_zero():
    """A provider reporting `cached > input` is broken, not a negative budget."""
    assert _usage_tokens(Usage(input_tokens=10, cached_tokens=99)) == 0
    assert _usage_tokens(Usage()) == 0


# ---------------------------------------------------------------------------
# copy: name the budget, never say "auto-continued 0 times"
# ---------------------------------------------------------------------------


def test_token_notice_names_the_budget_and_the_numbers():
    text = checkpoint_notice(
        attempt=0,
        steps=18,
        budget_hit="tokens",
        tokens_used=402_113,
        token_budget=400_000,
        locale="zh",
    )
    assert "token 预算" in text
    assert "402,113/400,000" in text
    assert "18 步" in text
    assert "达到上限" not in text, "the old copy blamed a limit that was never hit"


def test_seconds_notice_names_the_minutes():
    text = checkpoint_notice(
        attempt=2,
        steps=40,
        budget_hit="seconds",
        second_budget=1800.0,
        locale="zh",
    )
    assert "时间预算" in text
    assert "30 分钟" in text
    assert "已自动继续 2 次" in text


def test_total_steps_notice_names_the_step_ceiling():
    zh = checkpoint_notice(
        attempt=0,
        steps=160,
        budget_hit="total_steps",
        step_limit=160,
        locale="zh",
    )
    assert "单回合步数保护上限" in zh
    assert "160 步" in zh
    assert "继续" in zh
    en = checkpoint_notice(
        attempt=0,
        steps=160,
        budget_hit="total_steps",
        step_limit=160,
        locale="en",
    )
    assert "step safety ceiling (160 steps)" in en


def test_step_notice_keeps_its_existing_wording():
    text = checkpoint_notice(attempt=3, steps=96, locale="zh")
    assert text == (
        "本回合已自动继续 3 次（共 96 步），达到上限。发送「继续」可以接着做，或把任务拆小。"
    )


def test_zero_attempt_never_reads_automatic_continued_zero_times():
    zh = checkpoint_notice(attempt=0, steps=18, locale="zh")
    en = checkpoint_notice(attempt=0, steps=18, locale="en")
    assert "自动继续 0 次" not in zh
    assert "0 time(s)" not in en
    assert "18 步" in zh
    assert "18 steps" in en


@pytest.mark.parametrize(
    ("budget_hit", "needle"),
    [("tokens", "token budget (500,000/400,000)"), ("seconds", "time budget (30 min)")],
)
def test_english_copy_names_the_budget_too(budget_hit, needle):
    text = checkpoint_notice(
        attempt=1,
        steps=18,
        budget_hit=budget_hit,
        tokens_used=500_000,
        token_budget=400_000,
        second_budget=1800.0,
        locale="en",
    )
    assert needle in text
    assert "auto-continued 1 time(s) over 18 steps" in text


# ---------------------------------------------------------------------------
# integration: the token budget reports what it counted
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_token_budget_reports_used_and_budget_on_the_wire_and_in_the_notice(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        write_turns(10),
        max_iterations=8,
        max_auto_continues=3,
        auto_continue_on_budget=False,
        turn_budget_tokens=5,  # below one step's usage (8 input + 1 output)
    )
    session = await runtime.create_session("token-budget")
    await runtime.prompt(session.id, "ten files")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    finished = of_type(events, "turn.finished")[-1]
    assert finished["reason"] == "checkpoint_exhausted", "the enum is unchanged"
    assert finished["budget_hit"] == "tokens"
    assert finished["budget"] == 5
    assert finished["tokens_used"] >= 9, "the count that tripped the budget"

    text = await last_assistant_text(runtime, session.id)
    assert "token 预算" in text
    assert f"{finished['tokens_used']:,}/5" in text, "the notice cites the same numbers"
    assert "自动继续" not in text, "attempt == 0 must not claim a continuation"
    await runtime.stop()


@pytest.mark.asyncio
async def test_seconds_budget_reports_seconds_and_minutes(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        write_turns(10),
        max_iterations=8,
        max_auto_continues=3,
        auto_continue_on_budget=False,
        turn_budget_seconds=0.0001,
    )
    session = await runtime.create_session("seconds-budget")
    await runtime.prompt(session.id, "ten files")
    await wait_idle(runtime, session.id)

    finished = of_type(await runtime.replay(0), "turn.finished")[-1]
    assert finished["reason"] == "checkpoint_exhausted"
    assert finished["budget_hit"] == "seconds"
    assert finished["budget"] == pytest.approx(runtime.turn_budget_seconds)
    assert isinstance(finished["tokens_used"], int)

    text = await last_assistant_text(runtime, session.id)
    assert "时间预算" in text
    assert "1 分钟" in text, "a sub-minute ceiling still reads as 1 minute, never 0"
    await runtime.stop()


@pytest.mark.asyncio
async def test_a_child_turn_reports_its_own_budget_not_the_engines_default(tmp_path):
    """ADR-0014 §2: the 60k slice is the cap that fired, so say 60k.

    A child's caps live on the turn (``_budget_exhausted`` reads them there), but
    ``turn.finished.budget`` used to report the *engine* default instead — a
    subagent stopped at 60k told the client (and its parent) 400k.
    """
    runtime = await make_runtime(
        tmp_path,
        write_turns(2, usage=Usage(input_tokens=70_000, output_tokens=1)),
        max_iterations=8,
        max_auto_continues=3,
    )
    session = await runtime.create_session("child-like")
    runtime.agent.set_turn_budget(
        session.id,
        tokens=SUBAGENT_TURN_BUDGET_TOKENS,
        seconds=SUBAGENT_TURN_BUDGET_SECONDS,
    )
    try:
        await runtime.prompt(session.id, "work")
        await wait_idle(runtime, session.id)

        finished = of_type(await runtime.replay(0), "turn.finished")[-1]
        assert finished["reason"] == "checkpoint_exhausted"
        assert finished["budget_hit"] == "tokens"
        assert finished["budget"] == 60000, "the child's own slice, not the 400k default"
        assert runtime.turn_budget_tokens == 400_000
    finally:
        await runtime.stop()


@pytest.mark.asyncio
async def test_a_clean_turn_carries_no_budget_fields(tmp_path):
    """All three fields are additive: absent unless a budget really fired."""
    runtime = await make_runtime(tmp_path, [text_turn("done")])
    session = await runtime.create_session("plain")
    await runtime.prompt(session.id, "hi")
    await wait_idle(runtime, session.id)

    finished = of_type(await runtime.replay(0), "turn.finished")[-1]
    assert finished["reason"] == "completed"
    for key in ("budget_hit", "tokens_used", "budget", "checkpoints"):
        assert key not in finished
    await runtime.stop()


@pytest.mark.asyncio
async def test_cached_prompt_tokens_do_not_drain_the_token_budget(tmp_path):
    """The production defect: 500k cache hits per round killed a 44 s turn.

    Every round reports 500,000 prompt tokens of which 499,990 are cache hits, so
    the *real* work is 10 tokens per round. A 100-token budget must survive four
    rounds (old formula: 500k per round → stopped at round 1).
    """
    cached_heavy = Usage(input_tokens=500_000, cached_tokens=499_990)
    runtime = await make_runtime(
        tmp_path,
        write_turns(4, usage=cached_heavy) + [text_turn("all four done")],
        max_iterations=32,
        max_auto_continues=3,
        turn_budget_tokens=100,
    )
    session = await runtime.create_session("cached")
    await runtime.prompt(session.id, "four files")
    await wait_idle(runtime, session.id)

    finished = of_type(await runtime.replay(0), "turn.finished")[-1]
    assert finished["reason"] == "completed", "cache hits are not budgeted work"
    assert "budget_hit" not in finished
    for index in range(4):
        assert (tmp_path / "ws" / f"f{index}.txt").read_text() == str(index)
    await runtime.stop()


# ---------------------------------------------------------------------------
# the closing row reports the whole turn, not the (empty) wrap-up round
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_closing_row_carries_the_whole_turns_raw_usage(tmp_path):
    """The reported ``0 → 0 tokens`` row (production, 2026-12-04).

    The turn stops on the token budget after one step, then the wrap-up round
    reports *nothing* (a failed / usage-less stream, or engine-synthesized text).
    Persisting only that round left a real transcript row whose ``usage`` was all
    zeroes, which the console rendered verbatim as ``0 → 0 tokens``. The closing
    row must carry the accumulated **raw** counters of the whole turn — raw, so it
    stays comparable with historical rows (`input_tokens` keeps the cache hit).
    """
    step = Usage(input_tokens=5000, output_tokens=100, reasoning_tokens=40, cached_tokens=4000)
    runtime = await make_runtime(
        tmp_path,
        write_turns(1, usage=step) + [text_turn("wrapped up", usage=Usage())],
        auto_continue_on_budget=False,
        turn_budget_tokens=1,
    )
    session = await runtime.create_session("closing-row")
    await runtime.prompt(session.id, "one file")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    finished = of_type(events, "turn.finished")[-1]
    assert finished["reason"] == "checkpoint_exhausted"
    assert finished["budget_hit"] == "tokens"

    completed = of_type(events, "message.completed")
    closing = completed[-1]
    assert closing["usage"] == {
        "input_tokens": 5000,
        "output_tokens": 100,
        "reasoning_tokens": 40,
        "cached_tokens": 4000,
    }, "the closing row reports the whole turn; its own round said nothing"
    assert finished["tokens_used"] == 1100, "the budget keeps the non-cached view"
    await runtime.stop()


@pytest.mark.asyncio
async def test_the_closing_row_sums_every_round_including_the_wrap_up(tmp_path):
    """Rounds are added as they happen; the wrap-up round is not dropped."""
    first = Usage(input_tokens=100, output_tokens=10)
    wrap = Usage(input_tokens=20, output_tokens=5, reasoning_tokens=3, cached_tokens=10)
    runtime = await make_runtime(
        tmp_path,
        write_turns(1, usage=first) + [text_turn("wrapped up", usage=wrap)],
        auto_continue_on_budget=False,
        turn_budget_tokens=1,
    )
    session = await runtime.create_session("closing-sum")
    await runtime.prompt(session.id, "one file")
    await wait_idle(runtime, session.id)

    completed = of_type(await runtime.replay(0), "message.completed")
    assert completed[-1]["usage"] == {
        "input_tokens": 120,
        "output_tokens": 15,
        "reasoning_tokens": 3,
        "cached_tokens": 10,
    }
    await runtime.stop()
