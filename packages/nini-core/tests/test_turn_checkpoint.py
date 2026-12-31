"""Contract §34: a tool-round budget is a *checkpoint*, not the end of a turn.

The old behaviour (32 rounds, then stop and wait for a human to type "继续") is
what these tests replace:

* reaching ``max_iterations`` publishes ``turn.checkpoint`` and the **same turn**
  continues — same ``turn_id``, same user message, no re-sent context;
* the automatic continuation reaches the model as a *system* instruction, so the
  stored transcript and the provider request gain no extra ``user`` turn;
* after ``max_auto_continues`` the model must hand back a done/remaining summary
  and the turn ends as ``checkpoint_exhausted`` (never a silent stop);
* ``turn_budget_seconds`` / ``turn_budget_tokens`` end it through the same path;
* an abort or a provider error mid-turn keeps the checkpoint count honest.
"""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import event_data, event_type, seqs, types, wait_until
from nini_core import EchoProvider, SqliteRuntime, Usage, call, text_turn, tool_turn
from nini_core.agent import CONTINUE_DIRECTIVE, WRAPUP_DIRECTIVE
from nini_core.errors import AgentFailure

pytestmark = pytest.mark.asyncio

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


def write_turns(count: int):
    return [
        tool_turn(call("write", {"path": f"f{index}.txt", "content": str(index)}))
        for index in range(count)
    ]


# ---------------------------------------------------------------------------
# the checkpoint itself
# ---------------------------------------------------------------------------


async def test_checkpoint_at_the_interval_continues_the_same_turn(tmp_path):
    """32 / 64 / 96 steps → attempts 1 / 2 / 3, one turn, no extra user message."""
    runtime = await make_runtime(
        tmp_path,
        write_turns(100) + [text_turn("all done")],
        max_iterations=32,
        max_auto_continues=3,
    )
    session = await runtime.create_session("checkpoints")
    user_message_id = await runtime.prompt(session.id, "write a hundred files")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    checkpoints = of_type(events, "turn.checkpoint")
    assert [item["step"] for item in checkpoints] == [32, 64, 96]
    assert [item["attempt"] for item in checkpoints] == [1, 2, 3]
    assert {item["max_auto_continues"] for item in checkpoints} == {3}
    assert all(item["auto"] is True for item in checkpoints)
    assert all(item["message_id"] == user_message_id for item in checkpoints)
    assert all(isinstance(item["tokens_used"], int) for item in checkpoints)
    assert all(isinstance(item["elapsed_ms"], int) for item in checkpoints)

    # The turn never restarted: exactly one turn.started, one turn.finished, and
    # 100 files really were written by that single turn.
    assert len(of_type(events, "turn.started")) == 1
    finished = of_type(events, "turn.finished")
    assert len(finished) == 1
    assert finished[0]["reason"] == "completed", "checkpoints do not end a turn"
    assert finished[0]["checkpoints"] == 3
    assert finished[0]["steps"] == 101, "100 tool rounds + the final answer"
    assert (tmp_path / "ws" / "f99.txt").read_text() == "99"

    # §34 rule 1: the transcript stays one user question.
    messages = await runtime.list_messages(session.id)
    assert [message.role for message in messages].count("user") == 1
    assert seqs(events) == sorted(seqs(events)) and len(set(seqs(events))) == len(seqs(events))
    await runtime.stop()


async def test_auto_continue_is_a_system_directive_not_a_user_message(tmp_path):
    runtime = await make_runtime(
        tmp_path, write_turns(5) + [text_turn("done")], max_iterations=2, max_auto_continues=3
    )
    session = await runtime.create_session("directive")
    await runtime.prompt(session.id, "five files")
    await wait_idle(runtime, session.id)

    calls = runtime.provider.calls  # type: ignore[attr-defined]
    assert len(calls) == 6
    for index, transcript in enumerate(calls):
        roles = [message["role"] for message in transcript]
        assert roles.count("user") == 1, f"call {index} re-sent a user turn"
        assert roles.count("system") == 1, f"call {index} has no single system prompt"
    # Before the first checkpoint the directive is absent, after it it is there
    # (steps 1-2 = window 1, step 3 is the first continued round).
    assert CONTINUE_DIRECTIVE not in calls[0][0]["content"]
    assert CONTINUE_DIRECTIVE in calls[2][0]["content"]

    # Stored history: one user message, and no engine directive leaked into it.
    messages = await runtime.list_messages(session.id)
    assert [message.role for message in messages].count("user") == 1
    assert all(
        "Automatic continuation" not in str(message.model_extra or {}) for message in messages
    )
    assert all("Automatic continuation" not in (message.content or "") for message in messages)
    await runtime.stop()


async def test_total_steps_ceiling_ends_the_turn_with_checkpoint_exhausted(tmp_path):
    """2026-12-31 stop-loss: `max_turn_steps` caps model rounds in one turn."""
    script = write_turns(10) + [text_turn("已完成: 前 5 个。剩余: 其余。")]
    runtime = await make_runtime(
        tmp_path,
        script,
        max_iterations=2,
        max_auto_continues=8,
        max_turn_steps=5,
    )
    session = await runtime.create_session("step-ceiling")
    await runtime.prompt(session.id, "ten files")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    checkpoints = of_type(events, "turn.checkpoint")
    assert [item["step"] for item in checkpoints] == [2, 4]
    finished = of_type(events, "turn.finished")
    assert len(finished) == 1
    assert finished[0]["reason"] == "checkpoint_exhausted"
    assert finished[0]["budget_hit"] == "total_steps"
    assert finished[0]["budget"] == 5
    # 5 tool rounds + the wrap-up round; no 6th tool round was executed.
    assert finished[0]["steps"] == 6
    assert (tmp_path / "ws" / "f4.txt").exists()
    assert not (tmp_path / "ws" / "f5.txt").exists(), "the step ceiling stopped the loop"
    completed = of_type(events, "message.completed")
    assert completed[-1]["error"] == "checkpoint_exhausted"
    await runtime.stop()


async def test_total_steps_ceiling_can_be_disabled(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        write_turns(7) + [text_turn("done")],
        max_iterations=2,
        max_auto_continues=8,
        max_turn_steps=0,
    )
    session = await runtime.create_session("step-ceiling-off")
    await runtime.prompt(session.id, "seven files")
    await wait_idle(runtime, session.id)
    finished = of_type(await runtime.replay(0), "turn.finished")
    assert finished[-1]["reason"] == "completed"
    assert finished[-1]["steps"] == 8
    assert (tmp_path / "ws" / "f6.txt").exists()
    await runtime.stop()


async def test_max_auto_continues_zero_is_the_old_stop_at_checkpoint(tmp_path):
    runtime = await make_runtime(tmp_path, write_turns(3), max_iterations=2, max_auto_continues=0)
    session = await runtime.create_session("legacy")
    await runtime.prompt(session.id, "three files")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    assert not of_type(events, "turn.checkpoint"), "0 continuations: no checkpoint marker"
    finished = of_type(events, "turn.finished")
    assert finished[-1]["reason"] == "checkpoint_exhausted"
    assert "checkpoints" not in finished[-1]
    assert not (tmp_path / "ws" / "f2.txt").exists(), "the loop really stopped at the interval"
    await runtime.stop()


# ---------------------------------------------------------------------------
# exhaustion: the model must hand back "done / remaining"
# ---------------------------------------------------------------------------


async def test_step_checkpoints_no_longer_exhaust_a_root_turn(tmp_path):
    """Contract §34 revision (2026-12-29): a step checkpoint does not count.

    Old behaviour: 2 windows × (1 + 2) = 6 rounds and the turn stopped. A busy
    root turn was cut off at 32 × 13 = 416 steps with most of the token budget
    and wall clock unspent. Now the same 2/2 settings run straight through 10
    tool rounds (5 checkpoints, attempts 1..5 — past `max_auto_continues=2`)
    and finish on the model's own answer.
    """
    script = write_turns(10) + [text_turn("all done")]
    runtime = await make_runtime(tmp_path, script, max_iterations=2, max_auto_continues=2)
    session = await runtime.create_session("unlimited-steps")
    await runtime.prompt(session.id, "ten files")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    checkpoints = of_type(events, "turn.checkpoint")
    assert [item["step"] for item in checkpoints] == [2, 4, 6, 8, 10]
    assert [item["attempt"] for item in checkpoints] == [1, 2, 3, 4, 5]
    assert all(item["budget_hit"] == "steps" for item in checkpoints)
    finished = of_type(events, "turn.finished")
    assert len(finished) == 1
    assert finished[0]["reason"] == "completed", "steps alone never end the turn"
    assert finished[0]["checkpoints"] == 5
    assert finished[0]["steps"] == 11, "10 tool rounds + the final answer"
    assert (tmp_path / "ws" / "f9.txt").exists(), "the loop ran past max_auto_continues"
    await runtime.stop()


async def test_exhausted_checkpoints_ask_for_a_summary_and_end_the_turn(tmp_path):
    """The whole-turn ceiling is what stops a step-long turn, and it wraps up cleanly.

    EchoProvider spends 9 tokens per round (8 in + 1 out), so `turn_total_tokens=20`
    is crossed at round 3: 3 tool rounds, one step checkpoint on the way (attempt 1,
    NOT a second attempt - steps no longer count), then the wrap-up round.
    """
    script = write_turns(3) + [text_turn("已完成: f0-f2。剩余: 其余文件。")]
    runtime = await make_runtime(
        tmp_path,
        script,
        max_iterations=2,
        max_auto_continues=2,
        turn_total_tokens=20,
    )
    session = await runtime.create_session("exhausted")
    await runtime.prompt(session.id, "many files")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    checkpoints = of_type(events, "turn.checkpoint")
    assert [item["attempt"] for item in checkpoints] == [1], (
        "one step checkpoint, no second attempt"
    )
    finished = of_type(events, "turn.finished")
    assert len(finished) == 1
    assert finished[0]["reason"] == "checkpoint_exhausted"
    assert finished[0]["iterations"] == 2
    assert finished[0]["steps"] == 4, "3 tool rounds + the wrap-up round"
    assert (tmp_path / "ws" / "f2.txt").exists()
    assert not (tmp_path / "ws" / "f3.txt").exists(), "the ceiling stopped the loop mid-window"

    completed = of_type(events, "message.completed")
    assert completed[-1]["error"] == "checkpoint_exhausted"
    messages = await runtime.list_messages(session.id)
    last = [message for message in messages if str(message.role) == "assistant"][-1]
    text = "".join(part.text or "" for part in last.parts if str(part.type) == "text")
    assert text == "已完成: f0-f2。剩余: 其余文件。", "the model's own summary is kept verbatim"
    # The wrap-up round reached the model as a system instruction.
    assert WRAPUP_DIRECTIVE in runtime.provider.calls[-1][0]["content"]  # type: ignore[attr-defined]
    await runtime.stop()


async def test_wrap_up_request_never_ends_with_an_assistant_message(tmp_path):
    """The wrap-up round must not send a wire that ends on an assistant message.

    `_finish_checkpoint_exhausted` creates the wrap-up assistant row and *then*
    builds the transcript, so the request used to end with that empty assistant
    row. DeepSeek thinking mode rejects such a request with 400 "The
    `reasoning_content` in the thinking mode must be passed back to the API"
    (replayed against the live API 2026-12-28: same wire = 200, same wire plus a
    trailing assistant message = 400), so every wrap-up round failed silently and
    the model never got to report done/remaining.
    """
    runtime = await make_runtime(
        tmp_path,
        write_turns(2) + [text_turn("已完成: f0-f1。剩余: 无。")],
        max_iterations=2,
        max_auto_continues=0,
    )
    session = await runtime.create_session("wrapup-tail")
    await runtime.prompt(session.id, "two files")
    await wait_idle(runtime, session.id)

    wrap_up = runtime.provider.calls[-1]  # type: ignore[attr-defined]
    messages = await runtime.list_messages(session.id)
    await runtime.stop()

    assert wrap_up[-1]["role"] != "assistant", "a request may not end on an assistant message"
    assert any(WRAPUP_DIRECTIVE in str(message.get("content") or "") for message in wrap_up), (
        "this is the wrap-up round"
    )
    assert not [
        message
        for message in wrap_up
        if message["role"] == "assistant"
        and not message.get("tool_calls")
        and not str(message.get("content") or "").strip()
    ], "the just-created empty assistant row must stay off the wire"
    # The model's summary still lands in the transcript.
    last = [message for message in messages if str(message.role) == "assistant"][-1]
    text = "".join(part.text or "" for part in last.parts if str(part.type) == "text")
    assert text == "已完成: f0-f1。剩余: 无。"


async def test_a_persisted_trailing_assistant_row_is_not_sent_as_the_last_message(tmp_path):
    """Second guard: a stored assistant row at the tail is trimmed off the wire."""
    runtime = await make_runtime(tmp_path, [text_turn("done")])
    session = await runtime.create_session("tail-guard")
    await runtime.prompt(session.id, "hello")
    await wait_idle(runtime, session.id)

    messages = await runtime.list_messages(session.id)
    wire, _stats = await runtime.agent._transcript(session.id)
    await runtime.stop()

    assert str(messages[-1].role) == "assistant", "the session ends on the reply"
    assert wire[-1]["role"] != "assistant", "but the wire never ends on an assistant message"


async def test_silent_wrap_up_still_leaves_a_visible_line(tmp_path):
    """A model that answers nothing must not end the turn silently (§29 + §34)."""
    runtime = await make_runtime(
        tmp_path, write_turns(2) + [[]], max_iterations=1, max_auto_continues=0
    )
    session = await runtime.create_session("silent-wrapup")
    await runtime.prompt(session.id, "one file")
    await wait_idle(runtime, session.id)

    messages = await runtime.list_messages(session.id)
    last = [message for message in messages if str(message.role) == "assistant"][-1]
    text = "".join(part.text or "" for part in last.parts if str(part.type) == "text")
    # Contract §34: `attempt == 0` must state the step count, never "已自动继续 0 次".
    assert "本回合共 2 步" in text
    assert "自动继续" not in text
    assert "继续" in text
    assert (last.data or {}).get("notice") == "checkpoint_exhausted"
    await runtime.stop()


# ---------------------------------------------------------------------------
# hard budgets
# ---------------------------------------------------------------------------


async def test_token_budget_ends_the_turn_through_the_same_path(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        write_turns(10) + [text_turn("done")],
        max_iterations=8,
        max_auto_continues=3,
        auto_continue_on_budget=False,
        turn_budget_tokens=5,  # below one step's usage (8 input + 1 output)
    )
    session = await runtime.create_session("tokens")
    await runtime.prompt(session.id, "ten files")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    finished = of_type(events, "turn.finished")
    assert finished[-1]["reason"] == "checkpoint_exhausted"
    assert finished[-1]["steps"] == 2, "one tool round + the wrap-up round"
    assert not of_type(events, "turn.checkpoint")
    assert not (tmp_path / "ws" / "f1.txt").exists()
    assert of_type(events, "message.completed")[-1]["error"] == "checkpoint_exhausted"
    await runtime.stop()


async def test_seconds_budget_ends_the_turn_through_the_same_path(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        write_turns(10) + [text_turn("done")],
        max_iterations=8,
        max_auto_continues=3,
        auto_continue_on_budget=False,
        turn_budget_seconds=0.0001,
    )
    session = await runtime.create_session("seconds")
    await runtime.prompt(session.id, "ten files")
    await wait_idle(runtime, session.id)

    finished = of_type(await runtime.replay(0), "turn.finished")
    assert finished[-1]["reason"] == "checkpoint_exhausted"
    assert not (tmp_path / "ws" / "f1.txt").exists()
    await runtime.stop()


# ---------------------------------------------------------------------------
# abort / error mid-turn
# ---------------------------------------------------------------------------


async def test_abort_mid_turn_keeps_the_checkpoint_count(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        write_turns(40) + [text_turn("done")],
        max_iterations=2,
        max_auto_continues=5,
    )
    runtime.provider.delay = 0.01  # type: ignore[attr-defined]
    session = await runtime.create_session("abort")
    await runtime.prompt(session.id, "many files")
    # Wait for a real checkpoint (then let one more window start), so the abort
    # lands in the middle of an auto-continued turn.
    loop = asyncio.get_running_loop()
    deadline = loop.time() + 30
    while loop.time() < deadline:
        events = await runtime.replay(0)
        if any(event_type(item) == "turn.checkpoint" for item in events):
            break
        await asyncio.sleep(0.01)
    else:  # pragma: no cover - the loop never reached the first interval
        raise AssertionError("no checkpoint was published before the abort")
    await asyncio.wait_for(runtime.abort(session.id), timeout=20)
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    checkpoints = of_type(events, "turn.checkpoint")
    finished = of_type(events, "turn.finished")
    assert len(finished) == 1, "abort must not publish a second turn.finished"
    assert finished[0]["reason"] == "aborted"
    assert finished[0]["checkpoints"] == len(checkpoints) >= 1, (
        "the count must match the events actually published"
    )
    assert not [item for item in events if event_type(item) == "error"]
    await runtime.stop()


async def test_provider_error_after_a_checkpoint_keeps_the_count(tmp_path):
    class HalfBrokenProvider(EchoProvider):
        """Live for two windows (4 rounds), then the gateway dies on round 5."""

        def __init__(self, script):
            super().__init__(script)
            self.rounds = 0

        async def stream(self, messages, tools=None, *, model=None):
            self.rounds += 1
            if self.rounds > 4:
                raise AgentFailure("gateway exploded", code="provider_error")
            async for event in super().stream(messages, tools, model=model):
                yield event

    script = write_turns(10) + [text_turn("done")]
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=HalfBrokenProvider(script),
        auto_allow=AUTO_ALL,
        max_iterations=2,
        max_auto_continues=4,
    )
    await runtime.start()
    try:
        session = await runtime.create_session("broken")
        await runtime.prompt(session.id, "many files")
        await wait_idle(runtime, session.id)

        events = await runtime.replay(0)
        checkpoints = of_type(events, "turn.checkpoint")
        finished = of_type(events, "turn.finished")
        assert len(finished) == 1
        assert finished[0]["reason"] == "error"
        assert len(checkpoints) == 2, "two windows completed before the provider died"
        assert finished[0]["checkpoints"] == 2
        # No message.completed with the engine's exhaustion error: this was a crash.
        assert not [
            item
            for item in of_type(events, "message.completed")
            if item.get("error") == "checkpoint_exhausted"
        ]
    finally:
        await runtime.stop()


# ---------------------------------------------------------------------------
# info()
# ---------------------------------------------------------------------------


async def test_info_exposes_the_checkpoint_knobs(tmp_path, monkeypatch):
    monkeypatch.setenv("NINI_MAX_AUTO_CONTINUES", "0")
    monkeypatch.setenv("NINI_MAX_TURN_STEPS", "55")
    monkeypatch.setenv("NINI_TURN_BUDGET_SECONDS", "60")
    monkeypatch.setenv("NINI_TURN_BUDGET_TOKENS", "12345")
    runtime = await make_runtime(tmp_path, [text_turn("hi")])
    info = runtime.info()
    assert info["max_iterations"] == 32
    assert info["max_auto_continues"] == 0
    assert info["max_turn_steps"] == 55
    assert info["turn_budget_seconds"] == 60.0
    assert info["turn_budget_tokens"] == 12345
    assert "turn.checkpoint" in info["capabilities"]
    assert runtime.agent.max_auto_continues == 0
    assert runtime.agent.max_turn_steps == 55
    await runtime.stop()


async def test_bad_env_values_fall_back_to_defaults(tmp_path, monkeypatch):
    from nini_core.agent import (
        DEFAULT_MAX_AUTO_CONTINUES,
        DEFAULT_TURN_BUDGET_SECONDS,
        DEFAULT_TURN_BUDGET_TOKENS,
    )
    from nini_core.runtime import (
        resolve_max_auto_continues,
        resolve_turn_budget_seconds,
        resolve_turn_budget_tokens,
    )

    monkeypatch.setenv("NINI_MAX_AUTO_CONTINUES", "many")
    monkeypatch.setenv("NINI_TURN_BUDGET_SECONDS", "soon")
    monkeypatch.setenv("NINI_TURN_BUDGET_TOKENS", "-5")
    assert resolve_max_auto_continues() == DEFAULT_MAX_AUTO_CONTINUES
    assert resolve_turn_budget_seconds() == DEFAULT_TURN_BUDGET_SECONDS
    assert resolve_turn_budget_tokens() == DEFAULT_TURN_BUDGET_TOKENS

    monkeypatch.setenv("NINI_MAX_AUTO_CONTINUES", "-1")
    assert resolve_max_auto_continues() == DEFAULT_MAX_AUTO_CONTINUES
    monkeypatch.setenv("NINI_MAX_AUTO_CONTINUES", "0")
    assert resolve_max_auto_continues() == 0, "0 is legal and means 'old behaviour'"
    monkeypatch.delenv("NINI_MAX_AUTO_CONTINUES")
    assert resolve_max_auto_continues(7) == 7, "an explicit argument wins over the env"
    assert resolve_turn_budget_tokens(1000) == 1000


async def test_usage_accumulates_across_a_checkpoint(tmp_path):
    """`tokens_used` in the checkpoint is the whole turn, not just this window."""
    runtime = await make_runtime(
        tmp_path,
        [
            tool_turn(
                call("write", {"path": "a.txt", "content": "a"}),
                usage=Usage(input_tokens=10),
            )
        ]
        * 4
        + [text_turn("done")],
        max_iterations=2,
        max_auto_continues=2,
    )
    session = await runtime.create_session("tokens-used")
    await runtime.prompt(session.id, "four writes")
    await wait_idle(runtime, session.id)
    checkpoints = of_type(await runtime.replay(0), "turn.checkpoint")
    assert len(checkpoints) == 2
    # Each tool round reports 10 input tokens + 1 output (from `tool_turn`).
    assert checkpoints[0]["tokens_used"] >= 11
    assert checkpoints[1]["tokens_used"] > checkpoints[0]["tokens_used"], (
        "the total must accumulate over windows"
    )
    await runtime.stop()


async def test_checkpoint_events_are_ordered_between_the_turn_brackets(tmp_path):
    runtime = await make_runtime(
        tmp_path, write_turns(3) + [text_turn("done")], max_iterations=1, max_auto_continues=3
    )
    session = await runtime.create_session("order")
    await runtime.prompt(session.id, "three files")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    kinds = types(events)
    assert kinds[0] == "session.created" or kinds[0] == "session.updated"
    assert kinds.count("turn.checkpoint") == 3
    assert kinds.index("turn.started") < kinds.index("turn.checkpoint")
    assert kinds[-1] == "turn.finished"
    # One turn.started … one turn.finished, checkpoints in between.
    assert kinds.count("turn.started") == 1
    assert kinds.count("turn.finished") == 1
    assert seqs(events) == sorted(seqs(events))
    await runtime.stop()
