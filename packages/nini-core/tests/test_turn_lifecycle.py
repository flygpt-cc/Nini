"""Contract §29: every turn reports ``turn.started`` / ``turn.finished``.

The reported defect: a session where the model called ``bash`` a few times and
then returned an *empty* assistant message simply stopped. The TUI showed
"bash · running" forever — no terminal state, no reason, no hint that the model
had answered nothing. These tests pin the fix:

* a turn always brackets itself with ``turn.started`` and ``turn.finished``;
* ``turn.finished.reason`` is one of ``completed / aborted / error /
  max_iterations / empty`` and is *true* (an empty answer is never "completed");
* ``turn.finished`` is the last event of the turn (after ``message.completed``
  and after the session went back to ``idle``);
* an empty or tool-only answer gets a visible line the user can act on.
"""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import event_data, event_seq, event_type, seqs, types, wait_for_event, wait_until
from nini_core import Done, EchoProvider, SqliteRuntime, Usage, call, text_turn, tool_turn
from nini_core.agent import turn_notice
from nini_core.errors import AgentFailure

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}

EMPTY_ZH = "模型没有返回内容（空响应）。可以重试、换个模型，或把任务拆小一点。"
TOOLS_ONLY_ZH = "本回合只执行了工具，没有文本总结。"


async def make_runtime(tmp_path, script, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(script),
        **kwargs,
    )
    await runtime.start()
    return runtime


async def wait_idle(runtime, session_id, timeout=10.0):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


def turn_events(events, **match):
    found = []
    for event in events:
        if event_type(event) not in {"turn.started", "turn.finished"}:
            continue
        data = event_data(event)
        if all(data.get(key) == value for key, value in match.items()):
            found.append(event)
    return found


def assistant_messages(messages):
    return [message for message in messages if str(message.role) == "assistant"]


async def assert_turn_finished_last(runtime, session_id):
    """``turn.finished`` is the final event and follows ``message.completed``."""
    events = await runtime.replay(0)
    kinds = types(events)
    assert kinds[-1] == "turn.finished", kinds[-6:]
    finished_seq = event_seq(events[-1])
    completed_seqs = [event_seq(item) for item in events if event_type(item) == "message.completed"]
    assert max(completed_seqs) < finished_seq
    idle_seqs = [
        event_seq(item)
        for item in events
        if event_type(item) == "session.updated"
        and event_data(item)["session"]["id"] == session_id
        and event_data(item)["session"]["status"] == "idle"
    ]
    assert idle_seqs and max(idle_seqs) < finished_seq
    assert seqs(events) == sorted(seqs(events)) and len(set(seqs(events))) == len(seqs(events))
    return events


# ---------------------------------------------------------------------------
# normal completion
# ---------------------------------------------------------------------------


async def test_text_turn_brackets_started_and_finished(tmp_path):
    runtime = await make_runtime(tmp_path, [text_turn("hello there")])
    session = await runtime.create_session("plain")
    user_message_id = await runtime.prompt(session.id, "hi")
    await wait_idle(runtime, session.id)

    events = await assert_turn_finished_last(runtime, session.id)
    started = turn_events(events, message_id=user_message_id)
    assert [event_type(item) for item in started] == ["turn.started", "turn.finished"]
    started_data = event_data(started[0])
    assert started_data["message_id"] == user_message_id
    assert started_data["started_at"]

    finished = event_data(started[1])
    assert finished["message_id"] == user_message_id
    assert finished["reason"] == "completed"
    assert finished["steps"] == 1
    assert isinstance(finished["duration_ms"], int) and finished["duration_ms"] >= 0
    assert "error" not in finished

    # turn.started is published after the user message exists.
    kinds = types(events)
    assert kinds.index("turn.started") > kinds.index("message.created")

    # The read model matches the event (cold start, contract §29 C).
    summary = runtime.last_turn(session.id)
    assert summary["reason"] == "completed"
    assert summary["steps"] == 1
    assert summary["message_id"] == user_message_id

    await runtime.stop()


async def test_tool_rounds_are_counted_as_steps_and_duration_covers_tools(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        [
            tool_turn(call("write", {"path": "a.txt", "content": "a"})),
            tool_turn(call("write", {"path": "b.txt", "content": "b"})),
            text_turn("all done"),
        ],
        auto_allow=AUTO_ALL,
    )
    session = await runtime.create_session("steps")
    await runtime.prompt(session.id, "two files")
    await wait_idle(runtime, session.id)

    events = await assert_turn_finished_last(runtime, session.id)
    finished = event_data(turn_events(events, reason="completed")[0])
    assert finished["steps"] == 3, "one step per model round"
    tool_times = sum(
        event_data(item).get("duration_ms") or 0
        for item in events
        if event_type(item) == "tool.result"
    )
    assert finished["duration_ms"] >= tool_times
    await runtime.stop()


# ---------------------------------------------------------------------------
# empty response (the reported defect)
# ---------------------------------------------------------------------------


async def test_empty_response_is_visible_and_turn_ends_idle(tmp_path):
    runtime = await make_runtime(tmp_path, [[]])  # provider yields nothing at all
    session = await runtime.create_session("empty")
    message_id = await runtime.prompt(session.id, "do something")
    await wait_idle(runtime, session.id)

    events = await assert_turn_finished_last(runtime, session.id)
    finished = event_data(turn_events(events, reason="empty")[0])
    assert finished["message_id"] == message_id
    assert finished["steps"] == 1

    completed = [event_data(item) for item in events if event_type(item) == "message.completed"]
    assert completed[-1].get("notice") == "empty"

    messages = await runtime.list_messages(session.id)
    assistant = assistant_messages(messages)[-1]
    text = "".join(part.text or "" for part in assistant.parts if str(part.type) == "text")
    assert text == EMPTY_ZH, "the empty answer must be visible, not silent"
    assert assistant.parts, "an assistant message with the notice is not empty"
    assert (assistant.data or {}).get("notice") == "empty"

    assert str((await runtime.get_session(session.id)).status) == "idle"
    assert runtime.agent.is_running(session.id) is False
    assert runtime.last_turn(session.id)["reason"] == "empty"

    # A `done` chunk with no text (a real gateway answering an empty choice) is
    # empty too — and whitespace-only text must not pass as "completed".
    runtime.provider.queue([Done(usage=Usage())])
    await runtime.prompt(session.id, "again")
    await wait_idle(runtime, session.id)
    reasons = [
        event_data(item)["reason"]
        for item in await runtime.replay(0)
        if event_type(item) == "turn.finished"
    ]
    assert reasons == ["empty", "empty"]
    await runtime.stop()


async def test_empty_notice_follows_nini_locale(tmp_path, monkeypatch):
    monkeypatch.setenv("NINI_LOCALE", "unknown")
    assert turn_notice("empty") == EMPTY_ZH, "unset/unknown falls back to Chinese"
    monkeypatch.setenv("NINI_LOCALE", "en")
    assert turn_notice("empty").startswith("The model returned an empty response.")
    runtime = await make_runtime(tmp_path, [[]])
    session = await runtime.create_session("locale")
    await runtime.prompt(session.id, "hi")
    await wait_idle(runtime, session.id)
    messages = await runtime.list_messages(session.id)
    assistant = assistant_messages(messages)[-1]
    text = "".join(part.text or "" for part in assistant.parts if str(part.type) == "text")
    assert text.startswith("The model returned an empty response.")
    await runtime.stop()


# ---------------------------------------------------------------------------
# tool-only turn
# ---------------------------------------------------------------------------


async def test_tools_only_turn_is_completed_with_a_hint(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        [tool_turn(call("write", {"path": "x.txt", "content": "x"})), []],
        auto_allow=AUTO_ALL,
    )
    session = await runtime.create_session("tools")
    await runtime.prompt(session.id, "write and say nothing")
    await wait_idle(runtime, session.id)

    events = await assert_turn_finished_last(runtime, session.id)
    finished = event_data(turn_events(events, reason="completed")[0])
    assert finished["steps"] == 2
    assert "error" not in finished

    messages = await runtime.list_messages(session.id)
    assistant = assistant_messages(messages)[-1]
    text = "".join(part.text or "" for part in assistant.parts if str(part.type) == "text")
    assert text == TOOLS_ONLY_ZH
    assert (assistant.data or {}).get("notice") == "tools_only"
    assert (tmp_path / "ws" / "x.txt").read_text() == "x"
    await runtime.stop()


# ---------------------------------------------------------------------------
# max_iterations
# ---------------------------------------------------------------------------


async def test_exhausted_budget_reports_checkpoint_exhausted_with_a_visible_line(tmp_path):
    """§34: with auto-continue off, a checkpoint ends the turn — visibly."""
    runtime = await make_runtime(
        tmp_path,
        [
            tool_turn(call("write", {"path": f"g{index}.txt", "content": str(index)}))
            for index in range(3)
        ],
        auto_allow=AUTO_ALL,
        max_iterations=2,
        max_auto_continues=0,
    )
    session = await runtime.create_session("budget")
    await runtime.prompt(session.id, "three files, two rounds")
    await wait_idle(runtime, session.id)

    events = await assert_turn_finished_last(runtime, session.id)
    finished = event_data(turn_events(events, reason="checkpoint_exhausted")[0])
    assert finished["iterations"] == 2
    # 2 tool rounds + the engine's wrap-up round ("done / remaining").
    assert finished["steps"] == 3
    assert "checkpoints" not in finished

    completed = [event_data(item) for item in events if event_type(item) == "message.completed"]
    assert completed[-1]["error"] == "checkpoint_exhausted"
    assert not [item for item in events if event_type(item) == "error"], (
        "an exhausted budget is not a crash"
    )

    messages = await runtime.list_messages(session.id)
    assistant = assistant_messages(messages)[-1]
    text = "".join(part.text or "" for part in assistant.parts if str(part.type) == "text")
    # Contract §34: no automatic continuation happened (`attempt == 0`), so the
    # notice states the step count instead of "已自动继续 0 次".
    assert "本回合共 3 步" in text
    assert "自动继续" not in text
    assert "继续" in text
    assert not (tmp_path / "ws" / "g2.txt").exists(), "the budget really stops the loop"
    await runtime.stop()


# ---------------------------------------------------------------------------
# abort
# ---------------------------------------------------------------------------


async def test_abort_finishes_once_as_aborted(tmp_path):
    runtime = await make_runtime(
        tmp_path, [text_turn("y" * 400, chunk_size=1)], auto_allow=AUTO_ALL
    )
    runtime.provider.delay = 0.01  # type: ignore[attr-defined]
    session = await runtime.create_session("abort")
    await runtime.prompt(session.id, "talk")
    await wait_for_event(runtime, "part.delta")

    await asyncio.wait_for(runtime.abort(session.id), timeout=10)
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    kinds = types(events)
    assert kinds[-1] == "turn.finished"
    finished = [item for item in events if event_type(item) == "turn.finished"]
    assert len(finished) == 1, "abort must not publish a second turn.finished"
    data = event_data(finished[0])
    assert data["reason"] == "aborted"
    assert "error" not in data

    completed = [item for item in events if event_type(item) == "message.completed"]
    assert completed and event_data(completed[-1]).get("aborted") is True
    assert event_seq(completed[-1]) < event_seq(finished[0])
    assert str((await runtime.get_session(session.id)).status) == "idle"
    assert runtime.last_turn(session.id)["reason"] == "aborted"
    await runtime.stop()


async def test_two_turns_each_bracket_themselves(tmp_path):
    runtime = await make_runtime(tmp_path, [text_turn("one"), text_turn("two")])
    session = await runtime.create_session("twice")
    first = await runtime.prompt(session.id, "first")
    await wait_idle(runtime, session.id)
    second = await runtime.prompt(session.id, "second")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    started = [event_data(item) for item in events if event_type(item) == "turn.started"]
    finished = [event_data(item) for item in events if event_type(item) == "turn.finished"]
    assert [item["message_id"] for item in started] == [first, second]
    assert [item["message_id"] for item in finished] == [first, second]
    assert [item["reason"] for item in finished] == ["completed", "completed"]
    await runtime.stop()


# ---------------------------------------------------------------------------
# error turn
# ---------------------------------------------------------------------------


class ExplodingProvider:
    """A provider that fails the way a gateway does (readable, one line)."""

    name = "boom"
    model = "boom-model"
    provider_id = "boom"

    def __init__(self, message: str = "gateway exploded\n" + "x" * 500) -> None:
        self.message = message

    async def stream(self, messages, tools=None, *, model=None):  # noqa: ANN001
        raise AgentFailure(self.message, code="provider_error")
        yield  # pragma: no cover - makes this an async generator


async def test_error_turn_finishes_with_a_readable_summary(tmp_path):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=ExplodingProvider(),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("boom")
        message_id = await runtime.prompt(session.id, "explode")
        await wait_idle(runtime, session.id)

        events = await assert_turn_finished_last(runtime, session.id)
        assert any(event_type(item) == "error" for item in events)
        finished = event_data(turn_events(events, reason="error")[0])
        assert finished["message_id"] == message_id
        summary = finished["error"]
        assert summary.startswith("provider_error:")
        assert "\n" not in summary, "a one-line summary, not a traceback"
        assert len(summary) <= 320
        assert str((await runtime.get_session(session.id)).status) == "idle"
        assert runtime.agent.is_running(session.id) is False
    finally:
        await runtime.stop()


async def test_abort_before_the_first_step_still_brackets_the_turn(tmp_path):
    """An abort may land before ``_run`` ever awaited: still start → finish.

    White-box on purpose: the window (cancel between task creation and the
    first `await` of `_turn`) is not reproducible from outside, but a client must
    never receive a `turn.finished` with no `turn.started` before it.
    """
    runtime = await make_runtime(tmp_path, [])
    session = await runtime.create_session("early-abort")
    turn = runtime.agent._begin_turn(session.id)  # noqa: SLF001 - see docstring
    turn["reason"] = "aborted"
    await runtime.agent._publish_turn_finished(session.id, turn)  # noqa: SLF001

    events = await runtime.replay(0)
    kinds = [kind for kind in types(events) if kind.startswith("turn.")]
    assert kinds == ["turn.started", "turn.finished"]
    assert event_data(events[-1])["reason"] == "aborted"
    await runtime.stop()
