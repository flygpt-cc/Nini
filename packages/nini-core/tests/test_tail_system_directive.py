"""ADR-0010: the turn directive rides as a *trailing* wire-only system message.

Two paths, one contract (§34):

* gateway **unverified** / ``supports.mid_system_message`` not ``true`` → the
  directive stays the 3rd segment of the system prompt (pre-ADR behaviour);
* gateway **verified** → the system prompt is left alone and
  ``{"role": "system", "content": <directive>, wire_only: true}`` is appended
  after the last message.

What both paths must guarantee, and what these tests pin down:

* ``messages[0..k]`` (system + stored history) never changes *because* of a
  directive: the tail path keeps the prefix byte-identical across a checkpoint;
* nothing is persisted: one user message, unchanged content, and
  ``turn.started.message_id`` still names it;
* the ``wire_only`` marker is process bookkeeping and never reaches a provider.
"""

from __future__ import annotations

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.agent import (
    CONTINUE_DIRECTIVE,
    WIRE_ONLY,
    WRAPUP_DIRECTIVE,
    strip_wire_only,
)

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}


async def make_runtime(tmp_path, script, *, capable: bool, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(script),
        auto_allow=AUTO_ALL,
        **kwargs,
    )
    await runtime.start()
    # ADR-0010: the capability lives on the provider instance (set by the
    # catalogue factories in real runs); a fake provider gets it by hand.
    runtime.provider.mid_system_message = capable  # type: ignore[attr-defined]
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


def roles(call_messages):
    return [message["role"] for message in call_messages]


# ---------------------------------------------------------------------------
# the unverified path is the unchanged behaviour
# ---------------------------------------------------------------------------


async def test_unverified_gateway_keeps_the_directive_in_the_system_prompt(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        write_turns(5) + [text_turn("done")],
        capable=False,
        max_iterations=2,
        max_auto_continues=3,
    )
    session = await runtime.create_session("legacy-path")
    await runtime.prompt(session.id, "five files")
    await wait_idle(runtime, session.id)

    calls = runtime.provider.calls  # type: ignore[attr-defined]
    assert len(calls) == 6
    for index, messages in enumerate(calls):
        assert roles(messages).count("system") == 1, f"call {index} grew a second system message"
        assert messages[0]["role"] == "system"
        assert messages[-1]["role"] != "system", f"call {index} has a trailing system message"
    # Unchanged pre-ADR behaviour: the directive is the 3rd system segment.
    assert CONTINUE_DIRECTIVE not in calls[0][0]["content"]
    assert CONTINUE_DIRECTIVE in calls[2][0]["content"]
    await runtime.stop()


# ---------------------------------------------------------------------------
# the verified path: trailing system message, prefix untouched
# ---------------------------------------------------------------------------


async def test_verified_gateway_gets_a_trailing_wire_only_system_message(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        write_turns(5) + [text_turn("done")],
        capable=True,
        max_iterations=2,
        max_auto_continues=3,
    )
    session = await runtime.create_session("tail-path")
    user_message_id = await runtime.prompt(session.id, "five files")
    await wait_idle(runtime, session.id)

    calls = runtime.provider.calls  # type: ignore[attr-defined]
    assert len(calls) == 6
    base_system = calls[0][0]["content"]
    assert CONTINUE_DIRECTIVE not in base_system, "the system prompt must stay untouched"

    # Steps 1-2 are the first window: no directive yet, no tail message.
    for index in (0, 1):
        assert roles(calls[index]).count("system") == 1
        assert calls[index][-1]["role"] != "system"

    # Step 3 is the first continued round: the directive is the *last* message,
    # with the original system prompt still at index 0.
    for index in range(2, len(calls)):
        messages = calls[index]
        assert roles(messages).count("system") == 2, f"call {index} lost its tail directive"
        assert messages[0]["content"] == base_system, f"call {index} rewrote the system prompt"
        assert messages[-1]["role"] == "system"
        # Contract §34 (2026-12-24): the directive now carries the segment's
        # progress summary and keeps CONTINUE_DIRECTIVE verbatim at the end.
        assert CONTINUE_DIRECTIVE in messages[-1]["content"]
        assert "自动续段进度" in messages[-1]["content"]
        assert "继续未完成的工作" in messages[-1]["content"]

    # Prefix stability is the whole point: the request after the checkpoint
    # starts with the previous request, byte for byte.
    assert calls[2][: len(calls[1])] == calls[1]
    # The bookkeeping marker never leaves the process.
    assert all(WIRE_ONLY not in message for messages in calls for message in messages)

    # Nothing is persisted: one user message, untouched, still the turn identity.
    stored = await runtime.list_messages(session.id)
    assert [message.role for message in stored].count("user") == 1
    assert all(str(message.role) != "system" for message in stored)
    user_row = next(message for message in stored if str(message.role) == "user")
    assert user_row.id == user_message_id
    assert user_row.content == "five files"
    assert all("Automatic continuation" not in (message.content or "") for message in stored)
    events = await runtime.replay(0)
    started = of_type(events, "turn.started")
    assert [item["message_id"] for item in started] == [user_message_id]
    assert of_type(events, "turn.checkpoint")[0]["message_id"] == user_message_id
    await runtime.stop()


async def test_verified_gateway_gets_the_wrap_up_directive_in_the_tail(tmp_path):
    # Step checkpoints no longer end a turn (§34 revision), so the wrap-up is
    # driven by the whole-turn token ceiling instead: 9 tokens per round, 20 is
    # crossed at round 3.
    script = write_turns(3) + [text_turn("已完成: f0-f2。剩余: 其余文件。")]
    runtime = await make_runtime(
        tmp_path,
        script,
        capable=True,
        max_iterations=2,
        max_auto_continues=2,
        turn_total_tokens=20,
    )
    session = await runtime.create_session("tail-wrapup")
    await runtime.prompt(session.id, "many files")
    await wait_idle(runtime, session.id)

    calls = runtime.provider.calls  # type: ignore[attr-defined]
    last = calls[-1]
    assert last[0]["content"] == calls[0][0]["content"], (
        "the wrap-up round rewrote the system prompt"
    )
    assert last[-1] == {"role": "system", "content": WRAPUP_DIRECTIVE}
    finished = of_type(await runtime.replay(0), "turn.finished")
    assert finished[-1]["reason"] == "checkpoint_exhausted"
    await runtime.stop()


async def test_verified_gateway_keeps_skill_bodies_in_the_system_and_the_directive_in_the_tail(
    tmp_path,
):
    """ADR-0010 §3: the two kinds of volatile text deliberately go different ways.

    A `@skill` body is the *user's* intent expanded, so it belongs on the user
    side (here: appended to the system prompt by `set_turn_system`, unchanged
    behaviour). The engine directive is a system-level constraint and rides at
    the very end. Mixing them up is what ADR-0010 rejected.
    """
    runtime = await make_runtime(
        tmp_path,
        write_turns(4) + [text_turn("done")],
        capable=True,
        max_iterations=2,
        max_auto_continues=2,
    )
    session = await runtime.create_session("skill-and-directive")
    runtime.agent.set_turn_system(session.id, "SKILL BODY: use the project template.")
    await runtime.prompt(session.id, "four files")
    await wait_idle(runtime, session.id)

    calls = runtime.provider.calls  # type: ignore[attr-defined]
    continued = next(messages for messages in calls if messages[-1]["role"] == "system")
    assert "SKILL BODY" in continued[0]["content"]
    assert CONTINUE_DIRECTIVE not in continued[0]["content"]
    assert CONTINUE_DIRECTIVE in continued[-1]["content"]
    assert "自动续段进度" in continued[-1]["content"]
    assert WIRE_ONLY not in continued[-1]
    await runtime.stop()


async def test_a_capable_provider_without_a_directive_sends_no_tail_message(tmp_path):
    runtime = await make_runtime(tmp_path, [text_turn("hi")], capable=True)
    session = await runtime.create_session("no-directive")
    await runtime.prompt(session.id, "hello")
    await wait_idle(runtime, session.id)

    calls = runtime.provider.calls  # type: ignore[attr-defined]
    assert len(calls) == 1
    assert roles(calls[0]) == ["system", "user"]
    await runtime.stop()


async def test_an_unverified_provider_after_a_checkpoint_is_byte_identical_to_before(tmp_path):
    """The regression guard: on the fallback path the *system* does change, which
    is exactly the cache cost ADR-0010 removes on a verified gateway."""
    runtime = await make_runtime(
        tmp_path,
        write_turns(3) + [text_turn("done")],
        capable=False,
        max_iterations=2,
        max_auto_continues=3,
    )
    session = await runtime.create_session("fallback-prefix")
    await runtime.prompt(session.id, "three files")
    await wait_idle(runtime, session.id)

    calls = runtime.provider.calls  # type: ignore[attr-defined]
    assert calls[1][0]["content"] != calls[2][0]["content"]
    assert calls[2][0]["content"].endswith(CONTINUE_DIRECTIVE)
    await runtime.stop()


# ---------------------------------------------------------------------------
# the marker helper
# ---------------------------------------------------------------------------


async def test_strip_wire_only_removes_only_the_marker():
    messages = [
        {"role": "system", "content": "base"},
        {"role": "user", "content": "hi", "images": ["x"]},
        {"role": "system", "content": "directive", WIRE_ONLY: True},
    ]
    stripped = strip_wire_only(messages)
    assert stripped[-1] == {"role": "system", "content": "directive"}
    assert stripped[1] == messages[1], "unrelated keys survive"
    # No marker anywhere → the same list object (no needless copying per step).
    plain = [{"role": "user", "content": "hi"}]
    assert strip_wire_only(plain) is plain
