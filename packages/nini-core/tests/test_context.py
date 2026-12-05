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
from nini_core import EchoProvider, MemoryRuntime, SqliteRuntime, text_turn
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


def test_context_payload_is_the_event_contract():
    _, stats = assemble_context(
        [user("x" * 100) for _ in range(6)],
        budget=ContextBudget(messages=50, chars=320, tool_output_chars=10_000),
        system_prompt="",
    )
    payload = context_payload(stats)

    assert payload == {
        "messages": stats["messages"],
        "chars": stats["chars"],
        "limit_messages": 50,
        "limit_chars": 320,
        "dropped_messages": 4,
        "dropped_by_window": 0,
        "dropped_by_chars": 4,
        "trigger": "char_count",
        "truncated_messages": 0,
    }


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
async def test_message_completed_attributes_the_trim_to_the_window(tmp_path):
    """Every step's `message.completed` says *which* budget trimmed the request.

    The insights board needs this to answer "the cache broke on the count window
    or the char budget", so the event (not just `runtime.info()`) must carry it.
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
    assert context["trigger"] == "message_count"
    assert context["dropped_by_window"] > 0
    assert context["dropped_by_chars"] == 0
    assert context["dropped_messages"] == context["dropped_by_window"]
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
