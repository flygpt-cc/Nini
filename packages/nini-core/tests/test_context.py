"""Bounded context: message window, char budget, truncation, no orphan tools.

`nini_core.context` decides what is sent to the model. Everything here is
*lossy on purpose* (V1 has no summarisation), so the tests pin the exact rules:
newest messages win, the system prompt and the last user message always survive,
an assistant message is never separated from its tool results, and long tool
output is cut with a visible marker.
"""

from __future__ import annotations

import json

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, MemoryRuntime, SqliteRuntime, call, text_turn, tool_turn
from nini_core.context import (
    DEFAULT_CONTEXT_CHARS,
    DEFAULT_CONTEXT_MESSAGES,
    DEFAULT_TOOL_OUTPUT_CHARS,
    IMAGE_PART_COST,
    ContextBudget,
    TranscriptUnit,
    assemble_context,
    content_chars,
    context_payload,
    empty_stats,
    message_chars,
    truncate_text,
)

SYSTEM = "You are Nini."
MARKER = "\n…[truncated {n} chars]"


# --------------------------------------------------------------------- helpers
def user(text: str) -> TranscriptUnit:
    return TranscriptUnit(role="user", messages=[{"role": "user", "content": text}])


def assistant(text: str) -> TranscriptUnit:
    return TranscriptUnit(role="assistant", messages=[{"role": "assistant", "content": text}])


def assistant_with_tool(call_id: str, output: str) -> TranscriptUnit:
    return TranscriptUnit(
        role="assistant",
        messages=[
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": call_id,
                        "type": "function",
                        "function": {"name": "bash", "arguments": "{}"},
                    }
                ],
            },
            {"role": "tool", "tool_call_id": call_id, "content": output},
        ],
    )


def tool_roles(messages: list[dict]) -> list[str]:
    return [str(message.get("role")) for message in messages]


# ------------------------------------------------------------------ window/budget
def test_count_window_keeps_only_the_newest_messages():
    units = [user(f"u{i}") for i in range(30)]
    wire, stats = assemble_context(units, budget=ContextBudget(messages=5), system_prompt=SYSTEM)

    assert wire[0] == {"role": "system", "content": SYSTEM}
    assert [m["content"] for m in wire[1:]] == ["u25", "u26", "u27", "u28", "u29"]
    assert stats["messages"] == 6
    assert stats["dropped_messages"] == 25


def test_char_budget_trims_a_chunk_down_to_the_target():
    units = [user("x" * 100) for _ in range(6)]  # 600 chars of user content
    budget = ContextBudget(messages=50, chars=320, tool_output_chars=10_000)
    wire, stats = assemble_context(units, budget=budget, system_prompt="")

    # Over budget (600 > 320), so the oldest half goes in *one* pass: 2 units
    # (200 chars) is the first stop at or under 70 % of 320 (= 224). Trimming to
    # the brim (4 units, 400 chars) would leave no headroom and re-trim on the
    # next step, which is exactly what the prompt cache cannot afford.
    assert len(wire) == 2
    assert stats["chars"] == 200
    assert stats["chars"] <= int(320 * 0.7)
    assert stats["dropped_messages"] == 4
    assert stats["dropped_chars"] == 400


def test_char_budget_boundary_equal_is_kept_and_one_over_drops():
    units = [user("a" * 100), user("b" * 100)]
    exact = ContextBudget(messages=50, chars=200, tool_output_chars=10_000)
    wire, stats = assemble_context(units, budget=exact, system_prompt="")
    assert len(wire) == 2
    assert stats["dropped_messages"] == 0

    one_less = ContextBudget(messages=50, chars=199, tool_output_chars=10_000)
    wire, stats = assemble_context(units, budget=one_less, system_prompt="")
    # Triggered by one char, then trimmed to the target (<= 139), i.e. one unit.
    assert len(wire) == 1
    assert stats["dropped_messages"] == 1


def test_system_prompt_is_always_first_and_never_counts_as_droppable():
    units = [user("x" * 500)]
    wire, stats = assemble_context(units, budget=ContextBudget(chars=10), system_prompt=SYSTEM)

    assert wire[0] == {"role": "system", "content": SYSTEM}
    # The only message is the protected last user message: over budget, kept.
    assert len(wire) == 2
    assert stats["dropped_messages"] == 0


def test_last_user_message_survives_the_count_window():
    units = [user("the question"), *[assistant(f"a{i}") for i in range(10)]]
    wire, stats = assemble_context(units, budget=ContextBudget(messages=3), system_prompt=SYSTEM)

    contents = [m.get("content") for m in wire[1:]]
    assert "the question" in contents
    assert contents[0] == "the question"  # kept in order, not appended at the end
    assert stats["dropped_messages"] == 7  # 11 stored messages, 4 sent


def test_char_budget_never_drops_the_protected_set():
    """The system prompt and the newest user message survive even over budget."""
    units = [
        *[user(f"old question {i} " + "x" * 200) for i in range(5)],
        assistant("y" * 500),
        user("final question " + "q" * 2000),
    ]
    budget = ContextBudget(messages=50, chars=500, tool_output_chars=10_000)
    wire, stats = assemble_context(units, budget=budget, system_prompt=SYSTEM)

    assert wire[0] == {"role": "system", "content": SYSTEM}
    assert wire[-1]["role"] == "user"
    assert wire[-1]["content"] == "final question " + "q" * 2000
    # Everything before the last user was dropped, and the turn overruns the
    # budget rather than losing its question (allowed: no infinite loop).
    assert stats["dropped_messages"] == 6
    assert len(wire) == 2
    assert stats["chars"] > budget.chars


def test_last_user_message_survives_the_char_budget():
    units = [user("old question"), *[assistant("x" * 200) for _ in range(5)], user("new question")]
    budget = ContextBudget(messages=50, chars=250, tool_output_chars=10_000)
    wire, stats = assemble_context(units, budget=budget, system_prompt="")

    # The chunk trim does not stop at 250: it keeps dropping down to 175 (70 %),
    # which leaves only the newest question (12 chars). Everything older goes.
    assert wire == [{"role": "user", "content": "new question"}]
    assert stats["dropped_messages"] == 6


# --------------------------------------------------- which budget trimmed (trigger)
# These pin `assemble_context`'s *trim-only* bucket. It describes what was
# excluded, not whether the sent prefix moved — the agent overrides it with
# `resolve_trigger(window_moved=...)` before publishing (see the agent-level
# tests below and `test_context_payload_carries_window_moved`).
def test_trigger_is_none_when_the_whole_history_fits():
    units = [user("u0"), assistant("a0")]
    _, stats = assemble_context(
        units, budget=ContextBudget(messages=10, chars=10_000), system_prompt=SYSTEM
    )

    assert stats["trigger"] == "none"
    assert stats["dropped_by_window"] == 0
    assert stats["dropped_by_chars"] == 0
    assert stats["dropped_messages"] == 0
    # The limits travel with the stats so a reader never has to guess them.
    assert stats["limit_messages"] == 10
    assert stats["limit_chars"] == 10_000


def test_trigger_is_message_count_when_only_the_window_cuts():
    units = [user(f"u{i}") for i in range(10)]
    _, stats = assemble_context(
        units, budget=ContextBudget(messages=4, chars=100_000), system_prompt=SYSTEM
    )

    assert stats["trigger"] == "message_count"
    assert stats["dropped_by_window"] == 6
    assert stats["dropped_by_chars"] == 0
    assert stats["dropped_messages"] == 6


def test_trigger_is_char_count_when_only_the_budget_cuts():
    units = [user("x" * 100) for _ in range(6)]
    _, stats = assemble_context(
        units,
        budget=ContextBudget(messages=50, chars=320, tool_output_chars=10_000),
        system_prompt="",
    )

    assert stats["trigger"] == "char_count"
    assert stats["dropped_by_chars"] == 4
    assert stats["dropped_by_window"] == 0
    assert stats["dropped_messages"] == 4


def test_trigger_is_both_when_window_and_budget_each_cut():
    units = [user("x" * 100) for _ in range(20)]
    _, stats = assemble_context(
        units,
        budget=ContextBudget(messages=10, chars=320, tool_output_chars=10_000),
        system_prompt="",
    )

    assert stats["trigger"] == "both"
    assert stats["dropped_by_window"] == 10
    assert stats["dropped_by_chars"] > 0
    # `dropped_messages` stays the sum (old clients keep reading it).
    assert stats["dropped_messages"] == stats["dropped_by_window"] + stats["dropped_by_chars"]


def test_empty_stats_declare_none_and_carry_the_limits():
    stats = empty_stats(budget=ContextBudget(messages=7, chars=1234))

    assert stats["trigger"] == "none"
    assert stats["dropped_by_window"] == 0
    assert stats["dropped_by_chars"] == 0
    assert stats["limit_messages"] == 7
    assert stats["limit_chars"] == 1234


def test_context_payload_carries_the_health_fields():
    _, stats = assemble_context(
        [user("x" * 100) for _ in range(6)],
        budget=ContextBudget(messages=50, chars=320, tool_output_chars=10_000),
        system_prompt="",
    )

    # Default: the agent did not record a move, so the char trim alone decides.
    payload = context_payload(stats)
    assert payload == {
        "messages": stats["messages"],
        "chars": stats["chars"],
        "limit_messages": 50,
        "limit_chars": 320,
        "dropped_messages": 4,
        "dropped_by_window": 0,
        "dropped_by_chars": 4,
        "window_moved": False,
        "floor_lost": False,
        "refetched": False,
        "rows_fetched": 0,
        "window_start": None,
        "trigger": "char_count",
        "truncated_messages": 0,
    }
    assert len(payload) == 14

    # A caller that knows the prefix moved overrides the bucket: chars trimmed
    # *and* the window moved is `both`.
    moved = context_payload(stats, window_moved=True)
    assert moved["window_moved"] is True
    assert moved["trigger"] == "both"

    # Health telemetry passes through untouched.
    health = context_payload(
        {
            **stats,
            "floor_lost": True,
            "refetched": True,
            "rows_fetched": 312,
            "window_start": "msg_abc",
        }
    )
    assert (health["floor_lost"], health["refetched"], health["rows_fetched"]) == (
        True,
        True,
        312,
    )
    assert health["window_start"] == "msg_abc"


# --------------------------------------------------------------- orphan tool pairs
def test_dropped_assistant_takes_its_tool_results_with_it():
    units = [
        assistant_with_tool("call_old", "old output"),
        user("next question"),
        assistant("answer"),
    ]
    wire, _ = assemble_context(units, budget=ContextBudget(messages=1), system_prompt=SYSTEM)

    # The assistant with the tool call is dropped together with its tool result;
    # the newest question stays (last-user rule) and so does the answer.
    assert "tool" not in tool_roles(wire)
    assert tool_roles(wire) == ["system", "user", "assistant"]


def test_orphan_tool_message_without_assistant_is_dropped():
    units = [
        TranscriptUnit(
            role="tool", messages=[{"role": "tool", "tool_call_id": "ghost", "content": "x"}]
        ),
        user("hello"),
    ]
    wire, _ = assemble_context(units, budget=ContextBudget(), system_prompt=SYSTEM)
    assert "tool" not in tool_roles(wire)


def test_tool_results_stay_attached_to_their_assistant():
    units = [user("run it"), assistant_with_tool("call_1", "ok")]
    wire, _ = assemble_context(units, budget=ContextBudget(), system_prompt=SYSTEM)

    assert tool_roles(wire) == ["system", "user", "assistant", "tool"]
    assert wire[2]["tool_calls"][0]["id"] == "call_1"
    assert wire[3]["tool_call_id"] == "call_1"


# -------------------------------------------------------------------- truncation
def test_long_tool_output_is_truncated_with_a_marker():
    units = [assistant_with_tool("call_1", "z" * 6000)]
    budget = ContextBudget(tool_output_chars=4000)
    wire, stats = assemble_context(units, budget=budget, system_prompt="")

    tool = wire[-1]
    assert tool["content"] == "z" * 4000 + MARKER.format(n=2000)
    assert stats["truncated_messages"] == 1
    assert stats["truncated_chars"] == 2000


def test_tool_output_at_the_limit_is_not_truncated():
    exact = "z" * DEFAULT_TOOL_OUTPUT_CHARS
    units = [assistant_with_tool("call_1", exact)]
    wire, stats = assemble_context(units, budget=ContextBudget(), system_prompt="")

    assert wire[-1]["content"] == exact
    assert stats["truncated_messages"] == 0

    over = exact + "!"
    units = [assistant_with_tool("call_1", over)]
    wire, _ = assemble_context(units, budget=ContextBudget(), system_prompt="")
    assert wire[-1]["content"] == exact + MARKER.format(n=1)


def test_long_tool_arguments_are_truncated():
    arguments = json.dumps({"blob": "q" * 3000})
    unit = TranscriptUnit(
        role="assistant",
        messages=[
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "c1",
                        "type": "function",
                        "function": {"name": "edit", "arguments": arguments},
                    }
                ],
            },
            {"role": "tool", "tool_call_id": "c1", "content": "ok"},
        ],
    )
    wire, stats = assemble_context(
        [unit], budget=ContextBudget(tool_arguments_chars=2000), system_prompt=""
    )

    truncated = wire[0]["tool_calls"][0]["function"]["arguments"]
    assert len(truncated) <= 2000
    decoded = json.loads(truncated)  # still valid JSON, never a half-cut brace
    assert decoded["_truncated"] is True
    assert decoded["_original_chars"] == len(arguments)
    assert decoded["preview"].startswith('{"blob": "qqq')
    assert stats["truncated_chars"] > 0


def test_truncate_text_with_disabled_limit_is_a_noop():
    assert truncate_text("abcdef", 0) == ("abcdef", 0)
    assert truncate_text("abcdef", 6) == ("abcdef", 0)
    assert truncate_text("abcdef", 3) == ("abc" + MARKER.format(n=3), 3)


# ----------------------------------------------------------------------- env/budget
def test_env_overrides_and_invalid_values_fall_back_to_defaults():
    budget = ContextBudget.from_env(
        {
            "NINI_CONTEXT_MESSAGES": "12",
            "NINI_CONTEXT_CHARS": "5000",
            "NINI_TOOL_OUTPUT_CHARS": "321",
        }
    )
    assert (budget.messages, budget.chars, budget.tool_output_chars) == (12, 5000, 321)

    fallback = ContextBudget.from_env(
        {
            "NINI_CONTEXT_MESSAGES": "not-a-number",
            "NINI_CONTEXT_CHARS": "0",
            "NINI_TOOL_OUTPUT_CHARS": "-4",
        }
    )
    assert fallback.messages == DEFAULT_CONTEXT_MESSAGES
    assert fallback.chars == DEFAULT_CONTEXT_CHARS
    assert fallback.tool_output_chars == DEFAULT_TOOL_OUTPUT_CHARS

    empty = ContextBudget.from_env({})
    assert (empty.messages, empty.chars, empty.tool_output_chars) == (
        DEFAULT_CONTEXT_MESSAGES,
        DEFAULT_CONTEXT_CHARS,
        DEFAULT_TOOL_OUTPUT_CHARS,
    )


def test_direct_budget_with_invalid_values_is_sanitised():
    budget = ContextBudget(messages=0, chars=-1, tool_output_chars=0)
    assert budget.messages == DEFAULT_CONTEXT_MESSAGES
    assert budget.chars == DEFAULT_CONTEXT_CHARS
    assert budget.tool_output_chars == DEFAULT_TOOL_OUTPUT_CHARS


def test_message_chars_counts_content_and_tool_arguments():
    assert message_chars({"role": "user", "content": "hello"}) == 5
    with_call = {
        "role": "assistant",
        "content": "hi",
        "tool_calls": [{"id": "c", "function": {"name": "bash", "arguments": '{"a":1}'}}],
    }
    assert message_chars(with_call) == 2 + len(
        json.dumps(with_call["tool_calls"], ensure_ascii=False)
    )


def _image_message(text: str, base64_payload: str) -> dict:
    return {
        "role": "user",
        "content": [
            {"type": "text", "text": text},
            {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{base64_payload}"}},
        ],
    }


def test_message_chars_does_not_count_base64_image_bytes():
    base64_payload = "A" * 2_000_000  # ~2 MB of inline base64
    message = _image_message("what", base64_payload)

    # text length + one fixed image cost, never the payload.
    assert message_chars(message) == len("what") + IMAGE_PART_COST
    assert content_chars(message["content"]) == len("what") + IMAGE_PART_COST


def test_two_megabyte_image_message_survives_a_small_char_budget():
    message = _image_message("what is wrong?", "A" * 2_000_000)
    unit = TranscriptUnit(role="user", messages=[message])
    budget = ContextBudget(messages=50, chars=10_000, tool_output_chars=10_000)

    wire, stats = assemble_context([unit], budget=budget, system_prompt="")

    assert len(wire) == 1
    # The part list is passed through untouched: the image is still there.
    assert wire[0]["content"] is message["content"]
    assert wire[0]["content"][1]["image_url"]["url"].endswith("A" * 32)
    assert stats["chars"] == len("what is wrong?") + IMAGE_PART_COST
    assert stats["chars"] <= budget.chars


# --------------------------------------------------------------------- agent level
async def _store_message(
    store, session: str, role: str, content: str, parts=None, *, tag=""
) -> dict:
    message = {
        "id": f"msg_{role}_{tag}_{content[:6] or 'p'}_{len(content)}",
        "session": session,
        "role": role,
        "content": content,
        "data": {},
        "created_at": "2026-12-01T00:00:00+00:00",
    }
    await store.insert_message(message)
    for idx, part in enumerate(parts or []):
        await store.upsert_part(
            {
                "id": part.get("id") or f"{message['id']}:{idx}",
                "message_id": message["id"],
                "session": session,
                "idx": idx,
                "type": part["type"],
                "text": part.get("text"),
                "tool": part.get("tool"),
                "state": part.get("state"),
                "created_at": "2026-12-01T00:00:00+00:00",
            }
        )
    return message


@pytest.mark.asyncio
async def test_reasoning_parts_never_reach_the_provider():
    provider = EchoProvider([text_turn("ok")])
    runtime = MemoryRuntime(workspace="/tmp/ws", provider=provider)
    await runtime.start()
    session = await runtime.create_session("reasoning")
    await _store_message(
        runtime.store,
        session.id,
        "assistant",
        "",
        parts=[
            {"type": "reasoning", "text": "SECRET-CHAIN-OF-THOUGHT"},
            {"type": "text", "text": "visible answer"},
        ],
    )
    await runtime.prompt(session.id, "go")
    await wait_until(lambda: bool(provider.calls))

    sent = json.dumps(provider.calls[0], ensure_ascii=False)
    assert "SECRET-CHAIN-OF-THOUGHT" not in sent
    assert "visible answer" in sent
    await runtime.stop()


@pytest.mark.asyncio
async def test_agent_applies_window_and_exposes_context_info(tmp_path):
    provider = EchoProvider([])
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        context_messages=5,
        context_chars=1000,
        tool_output_chars=100,
    )
    await runtime.start()
    session = await runtime.create_session("budget")
    for index in range(12):
        await _store_message(
            runtime.store,
            session.id,
            "user" if index % 2 == 0 else "assistant",
            f"m{index}",
            tag=str(index),
        )

    await runtime.prompt(session.id, "the last question")
    await wait_until(lambda: bool(provider.calls))
    sent = provider.calls[-1]
    assert sent[0]["role"] == "system"
    assert len(sent) - 1 <= 5  # window applied to stored messages
    assert sent[-1] == {"role": "user", "content": "the last question"}

    info = runtime.info()
    assert info["context"]["messages"] == len(sent)
    assert info["context"]["dropped_messages"] > 0
    assert info["context"]["limits"]["messages"] == 5
    assert info["context"]["limits"]["chars"] == 1000
    await runtime.stop()


@pytest.mark.asyncio
async def test_message_completed_separates_excluded_volume_from_a_prefix_move(tmp_path):
    """`dropped_by_window` is volume; the first request has no prefix to move.

    12 stored rows against a 5-row window excludes 8 messages — but the session
    had no previous request, so no prefix moved. The event must report the
    volume (`dropped_by_window > 0`) while the trigger stays `none`.
    """
    provider = EchoProvider([])
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        context_messages=5,
        context_chars=100_000,
        tool_output_chars=100,
    )
    await runtime.start()
    session = await runtime.create_session("attribution")
    for index in range(12):
        await _store_message(
            runtime.store,
            session.id,
            "user" if index % 2 == 0 else "assistant",
            f"m{index}",
            tag=str(index),
        )

    await runtime.prompt(session.id, "the last question")
    await wait_until(lambda: bool(provider.calls))
    await wait_until(lambda: not runtime.agent.is_running(session.id))

    events = [
        event
        for event in await runtime.store.events_since(0, 500)
        if event["type"] == "message.completed" and event.get("session") == session.id
    ]
    assert events, "the turn must publish message.completed"
    payload = events[-1]["data"]
    context = payload["context"]
    # The window kept 5 of the 12 stored rows; the 100k char budget never fired.
    assert context["limit_messages"] >= 5
    assert context["limit_chars"] == 100_000
    assert context["dropped_by_window"] > 0, "history was excluded by volume"
    assert context["dropped_by_chars"] == 0
    assert context["dropped_messages"] == context["dropped_by_window"]
    # ... yet the prefix did not move: this is the first request of the session.
    assert context["window_moved"] is False
    assert context["trigger"] == "none"
    await runtime.stop()


# -------------------------------- prefix move vs. excluded volume (trigger v2)
AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}


async def _make_turn_runtime(tmp_path, script, *, note="hello\n", **kwargs):
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    (workspace / "note.txt").write_text(note)
    provider = EchoProvider(script)
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=workspace,
        provider=provider,
        auto_allow=AUTO_ALL,
        **kwargs,
    )
    await runtime.start()
    return runtime, provider


def _read_tool_steps(count: int) -> list[list]:
    """`count` steps that each read a file, then one closing text step."""
    return [
        tool_turn(call("read", {"path": "note.txt"}, id=f"call_{index}")) for index in range(count)
    ] + [text_turn("done")]


async def _wait_idle(runtime, session_id, timeout=30.0) -> None:
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


async def _context_events(runtime, session_id, *, since_seq=0):
    events = await runtime.store.events_since(since_seq, 10000)
    return [
        event["data"]["context"]
        for event in events
        if event["type"] == "message.completed"
        and event.get("session") == session_id
        and (event.get("data") or {}).get("context") is not None
        and (event.get("data") or {}).get("usage_scope") != "turn"
    ]


@pytest.mark.asyncio
async def test_window_moved_is_false_when_the_window_is_pinned(tmp_path):
    """A pinned window excludes history by volume but never moves the prefix."""
    runtime, _ = await _make_turn_runtime(
        tmp_path, _read_tool_steps(4), context_messages=60, context_chars=200_000
    )
    session = await runtime.create_session("pinned")
    for index in range(267):
        await _store_message(
            runtime.store,
            session.id,
            "user" if index % 2 == 0 else "assistant",
            f"history {index}",
            tag=str(index),
        )

    await runtime.prompt(session.id, "keep going")
    await _wait_idle(runtime, session.id)

    contexts = await _context_events(runtime, session.id)
    assert len(contexts) == 5, "four tool steps plus the closing text step"
    # The first request has no previous prefix; every later step keeps the same
    # pinned left edge, so none of them "moved" either.
    for context in contexts:
        assert context["window_moved"] is False
        assert context["trigger"] == "none"
        assert context["dropped_by_chars"] == 0
    for context in contexts[1:]:
        assert context["dropped_by_window"] > 0, (
            "excluded volume must stay visible even though the trigger is none"
        )
    await runtime.stop()


@pytest.mark.asyncio
async def test_floor_advance_does_not_break_tool_pairing(tmp_path):
    """After a char trim the first kept unit is an assistant, not an orphan tool."""
    runtime, provider = await _make_turn_runtime(tmp_path, _read_tool_steps(1))
    session = await runtime.create_session("pairing")
    for index in range(40):
        await _store_message(
            runtime.store,
            session.id,
            "assistant",
            "",
            parts=[
                {"type": "text", "text": f"a{index:03d} " + "z" * 3000},
                {
                    "type": "tool",
                    "tool": {"name": "bash", "input": {}, "call_id": f"h{index}"},
                    "state": {"status": "completed", "output": "o" * 3000},
                },
            ],
            tag=str(index),
        )

    await runtime.prompt(session.id, "go")
    await _wait_idle(runtime, session.id)

    contexts = await _context_events(runtime, session.id)
    trim_index = next(
        index for index, context in enumerate(contexts) if context["dropped_by_chars"] > 0
    )
    sent = provider.calls[trim_index]
    assert sent[1]["role"] == "assistant", "the trim landed on a bare tool message"
    active: set[str] = set()
    tool_ids: list[str] = []
    for message in sent[1:]:
        if message["role"] == "assistant":
            active = {call["id"] for call in (message.get("tool_calls") or [])}
        elif message["role"] == "tool":
            assert message["tool_call_id"] in active, "orphan tool message survived"
            tool_ids.append(message["tool_call_id"])
    assert tool_ids, "the paired tool results must still be sent"
    await runtime.stop()


@pytest.mark.asyncio
async def test_healthy_steps_report_floor_lost_false(tmp_path):
    """Normal pinned steps carry the health defaults and one stable window_start."""
    runtime, _ = await _make_turn_runtime(
        tmp_path, _read_tool_steps(3), context_messages=60, context_chars=200_000
    )
    session = await runtime.create_session("healthy")
    for index in range(120):
        await _store_message(
            runtime.store,
            session.id,
            "user" if index % 2 == 0 else "assistant",
            f"history {index}",
            tag=str(index),
        )

    await runtime.prompt(session.id, "keep going")
    await _wait_idle(runtime, session.id)

    contexts = await _context_events(runtime, session.id)
    assert len(contexts) == 4, "three tool steps plus the closing text step"
    for context in contexts:
        assert context["floor_lost"] is False
        assert context["refetched"] is False
        assert context["rows_fetched"] > 0
    starts = [context["window_start"] for context in contexts]
    assert None not in starts
    assert len(set(starts)) == 1, "the floor must lead every step of the turn"
    await runtime.stop()


@pytest.mark.asyncio
async def test_floor_lost_is_reported_when_the_floor_is_missing(tmp_path, monkeypatch):
    """A missing floor is reported on the step that detects it, and refetched once."""
    runtime, _ = await _make_turn_runtime(
        tmp_path, _read_tool_steps(2), context_messages=60, context_chars=200_000
    )
    session = await runtime.create_session("lost")
    for index in range(80):
        await _store_message(
            runtime.store,
            session.id,
            "user" if index % 2 == 0 else "assistant",
            f"history {index}",
            tag=str(index),
        )

    async def deleted_floor(session_id, turn):
        turn["history_floor"] = "msg_deleted_floor"
        turn["history_floor_lost"] = False
        turn["history_floor_refetched"] = False
        turn["history_fetch_limit"] = None

    monkeypatch.setattr(runtime.agent, "_pin_history_floor", deleted_floor)

    await runtime.prompt(session.id, "keep going")
    await _wait_idle(runtime, session.id)

    contexts = await _context_events(runtime, session.id)
    assert len(contexts) == 3, "two tool steps plus the closing text step"
    first = contexts[0]
    assert first["floor_lost"] is True
    assert first["refetched"] is True
    assert first["rows_fetched"] > 0
    assert first["window_start"] is not None
    # Once the floor is known to be gone, later steps do not retry the full read.
    for context in contexts[1:]:
        assert context["floor_lost"] is True
        assert context["refetched"] is False
    await runtime.stop()


@pytest.mark.asyncio
async def test_window_moved_is_true_on_the_step_the_window_slides(tmp_path):
    """A new turn re-pins the floor one message later: the first step moved."""
    runtime, provider = await _make_turn_runtime(
        tmp_path, _read_tool_steps(1), context_messages=60, context_chars=200_000
    )
    session = await runtime.create_session("slides")
    for index in range(120):
        await _store_message(
            runtime.store,
            session.id,
            "user" if index % 2 == 0 else "assistant",
            f"history {index}",
            tag=str(index),
        )

    await runtime.prompt(session.id, "first question")
    await _wait_idle(runtime, session.id)
    watermark = (await runtime.store.events_since(0, 10000))[-1]["seq"]

    provider.queue(text_turn("second"))
    await runtime.prompt(session.id, "second question")
    await _wait_idle(runtime, session.id)

    turn_two = await _context_events(runtime, session.id, since_seq=watermark)
    assert turn_two, "the second turn must publish message.completed"
    first_step = turn_two[0]
    assert first_step["window_moved"] is True
    assert first_step["trigger"] == "message_count"
    assert first_step["dropped_by_chars"] == 0
    await runtime.stop()


@pytest.mark.asyncio
async def test_char_trim_without_window_move_is_char_count(tmp_path):
    """One char trim, then the advanced floor keeps the prefix stable."""
    runtime, _ = await _make_turn_runtime(
        tmp_path, _read_tool_steps(2), context_messages=60, context_chars=200_000
    )
    session = await runtime.create_session("chars")
    # 55 rows x 5000 chars = 275k: over the 200k char budget, under the 60-row
    # window, so the char budget is the only thing that excludes anything.
    for index in range(55):
        await _store_message(
            runtime.store,
            session.id,
            "user" if index % 2 == 0 else "assistant",
            f"h{index:04d} " + "z" * 4994,
            parts=[{"type": "text", "text": f"h{index:04d} " + "z" * 4994}],
            tag=str(index),
        )

    await runtime.prompt(session.id, "keep going")
    await _wait_idle(runtime, session.id, timeout=60.0)

    contexts = await _context_events(runtime, session.id)
    assert contexts
    # The trim happens once; advancing the floor means later steps no longer
    # retrim the same block (which is what kept breaking the prefix cache).
    first = contexts[0]
    assert first["dropped_by_chars"] > 0
    assert first["dropped_by_window"] == 0
    assert first["trigger"] == "char_count"
    first_start = first["window_start"]
    for context in contexts:
        assert context["window_moved"] is False
    for context in contexts[1:]:
        assert context["dropped_by_chars"] == 0
        assert context["trigger"] == "none"
        assert context["window_start"] == first_start
    await runtime.stop()


@pytest.mark.asyncio
async def test_both_when_window_moves_and_chars_are_trimmed(tmp_path):
    """A mid-turn char retrim also moves the prefix: `both`."""
    script = [
        tool_turn(call("read", {"path": "note.txt"}, id=f"call_{index}")) for index in range(14)
    ] + [text_turn("done")]
    runtime, _ = await _make_turn_runtime(
        tmp_path,
        script,
        note="y" * 7000,
        tool_output_chars=10_000,
        context_messages=60,
        context_chars=200_000,
    )
    session = await runtime.create_session("both")
    # 60 rows x ~4200 chars = ~252k: step 1 trims to 140k and advances the
    # floor. Each ~7k tool output then grows the kept block until it crosses the
    # budget again mid-turn; that retrim moves the floor, so `window_moved` and
    # `dropped_by_chars` are true together.
    for index in range(60):
        await _store_message(
            runtime.store,
            session.id,
            "user" if index % 2 == 0 else "assistant",
            f"h{index:03d} " + "z" * 4200,
            parts=[{"type": "text", "text": f"h{index:03d} " + "z" * 4200}],
            tag=str(index),
        )

    await runtime.prompt(session.id, "keep going")
    await _wait_idle(runtime, session.id, timeout=60.0)

    contexts = await _context_events(runtime, session.id)
    both_steps = [
        (index, context) for index, context in enumerate(contexts) if context["trigger"] == "both"
    ]
    assert both_steps, "a retrim that moves the floor must report both"
    for _, context in both_steps:
        assert context["window_moved"] is True
        assert context["dropped_by_chars"] > 0
    await runtime.stop()


@pytest.mark.asyncio
async def test_agent_truncates_tool_output_sent_to_the_provider(tmp_path):
    provider = EchoProvider([])
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        tool_output_chars=50,
    )
    await runtime.start()
    session = await runtime.create_session("tools")
    await _store_message(
        runtime.store,
        session.id,
        "assistant",
        "",
        parts=[
            {
                "type": "tool",
                "tool": {"name": "bash", "input": {"command": "ls"}, "call_id": "call_1"},
                "state": {"status": "completed", "output": "o" * 500},
            }
        ],
    )
    await runtime.prompt(session.id, "again")
    await wait_until(lambda: bool(provider.calls))
    tool_messages = [m for m in provider.calls[-1] if m.get("role") == "tool"]
    assert tool_messages and tool_messages[0]["content"].endswith(MARKER.format(n=450))
    assert len(tool_messages[0]["content"]) == 50 + len(MARKER.format(n=450))
    await runtime.stop()


@pytest.mark.asyncio
async def test_imported_style_session_request_stays_under_budget(tmp_path):
    """A 200+ message, long-tool-output session must fit the default budget."""
    provider = EchoProvider([])
    runtime = SqliteRuntime(tmp_path / "nini.db", workspace=tmp_path / "ws", provider=provider)
    await runtime.start()
    session = await runtime.create_session("imported")
    for index in range(120):
        await _store_message(
            runtime.store,
            session.id,
            "assistant",
            "",
            tag=str(index),
            parts=[
                {
                    "type": "text",
                    "text": f"step {index} " + "t" * 300,
                },
                {
                    "type": "tool",
                    "tool": {
                        "name": "bash",
                        "input": {"command": "cat big"},
                        "call_id": f"c{index}",
                    },
                    "state": {"status": "completed", "output": "x" * 2000},
                },
            ],
        )
    await runtime.prompt(session.id, "final question")
    await wait_until(lambda: bool(provider.calls), timeout=15.0)
    sent = provider.calls[-1]
    total = sum(message_chars(message) for message in sent)
    assert total <= DEFAULT_CONTEXT_CHARS
    # The window counts *stored* messages; one stored assistant message can add
    # two wire messages (the assistant itself + its tool result).
    assert len([m for m in sent if m["role"] != "system"]) <= DEFAULT_CONTEXT_MESSAGES * 2
    stats = runtime.info()["context"]
    assert stats["chars"] <= DEFAULT_CONTEXT_CHARS
    assert stats["dropped_messages"] > 0
    # No orphan tool message: every tool result follows its assistant tool_call.
    seen: set[str] = set()
    for message in sent:
        if message["role"] == "assistant":
            seen = {call["id"] for call in message.get("tool_calls") or []}
        elif message["role"] == "tool":
            assert message["tool_call_id"] in seen
    await runtime.stop()


@pytest.mark.parametrize("limit,expected", [(4000, 4000), (1, 1)])
def test_truncation_limit_edge(limit, expected):
    text = "a" * 5000
    cut, removed = truncate_text(text, limit)
    assert cut.startswith("a" * expected)
    assert removed == 5000 - limit
