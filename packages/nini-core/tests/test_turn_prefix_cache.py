"""Prompt-cache stability: the history prefix must not change *inside* a turn.

Reported defect (2026-12-06, session ``ses_001a244cb19f80c173221``): an 18-step
turn sent ~20 559 -> 28 375 input tokens per step but reported
``cached_tokens == 1024`` on every step — only the system prompt ever hit the
cache. Cumulative ``tokens_used`` reached 419 316 and tripped the 400k budget at
step 17. Replaying the same gateway showed the cache itself is fine: a repeated
identical prefix reported ``cached_tokens = 7424/7612``.

Cause: ``ContextBudget.messages`` (60) is a *sliding* window recomputed on every
provider call, so each step dropped the oldest message from the front of the
request. A prefix cache matches on the longest identical prefix, so removing one
message at the front invalidates everything after it. The session had more than
60 messages and its last 60 were only ~37k chars — far under the 120k char
budget — so the count window, not the char budget, was at fault.

Fix: pin the window's left edge (the "history floor") when the turn starts and
hold it for the whole turn. The window may slide again at the next turn
boundary, the one cache miss that cannot be avoided.

These tests capture what ``provider.stream`` actually receives, step by step.
"""

from __future__ import annotations

import json
import logging

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.context import (
    DEFAULT_CONTEXT_CHARS,
    DEFAULT_CONTEXT_MESSAGES,
    message_chars,
)

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}


async def make_runtime(tmp_path, script, **kwargs):
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    (workspace / "note.txt").write_text("hello\n")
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


async def store_message(store, session: str, role: str, content: str, *, index: int) -> dict:
    """Persist one history message *and* a text part, so both roles carry text."""
    message = {
        "id": f"msg_hist_{index:04d}",
        "session": session,
        "role": role,
        "content": content,
        "data": {},
        "created_at": "2026-12-01T00:00:00+00:00",
    }
    await store.insert_message(message)
    await store.upsert_part(
        {
            "id": f"{message['id']}:0",
            "message_id": message["id"],
            "session": session,
            "idx": 0,
            "type": "text",
            "text": content,
            "tool": None,
            "state": None,
            "created_at": "2026-12-01T00:00:00+00:00",
        }
    )
    return message


def tool_steps(count: int) -> list[list]:
    """`count` steps that each ask for a `read`, then one closing text step."""
    return [
        tool_turn(call("read", {"path": "note.txt"}, id=f"call_{index}")) for index in range(count)
    ] + [text_turn("done")]


async def wait_idle(runtime, session_id, timeout=30.0) -> None:
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


def assert_prefix(stable: list[dict], grown: list[dict]) -> None:
    """`stable` must be an exact (element-wise JSON) prefix of `grown`."""
    assert len(grown) >= len(stable)
    for position, expected in enumerate(stable):
        assert json.dumps(grown[position], sort_keys=True) == json.dumps(
            expected, sort_keys=True
        ), f"message {position} changed inside the turn"


async def test_history_prefix_is_stable_across_the_steps_of_one_turn(tmp_path):
    """Steps 2..N keep step 1's whole list as a prefix and drop no history."""
    runtime, provider = await make_runtime(tmp_path, tool_steps(3))
    session = await runtime.create_session("prefix")
    for index in range(120):
        role = "user" if index % 2 == 0 else "assistant"
        await store_message(runtime.store, session.id, role, f"history {index}", index=index)

    await runtime.prompt(session.id, "keep going")
    await wait_idle(runtime, session.id)

    assert len(provider.calls) == 4, "one provider call per step"
    first = provider.calls[0]
    # The window holds the newest 60 stored rows: rows[61:] of 120 history rows
    # plus the prompt that opened the turn.
    assert first[0]["role"] == "system"
    assert len(first) == DEFAULT_CONTEXT_MESSAGES + 1
    assert first[1] == {"role": "assistant", "content": "history 61"}
    assert first[-1] == {"role": "user", "content": "keep going"}

    for step in provider.calls[1:]:
        assert_prefix(first, step)

    # The oldest message the turn agreed to send is still there at the end: the
    # window never slid, so nothing was silently dropped mid-turn.
    assert provider.calls[-1][1] == {"role": "assistant", "content": "history 61"}
    await runtime.stop()


async def test_window_floor_is_persisted_and_reused_across_turns(tmp_path):
    """P0-1: the pinned floor survives the turn boundary while it still fits."""
    runtime, provider = await make_runtime(tmp_path, tool_steps(3))
    session = await runtime.create_session("boundary")
    for index in range(120):
        role = "user" if index % 2 == 0 else "assistant"
        await store_message(runtime.store, session.id, role, f"history {index}", index=index)

    await runtime.prompt(session.id, "first question")
    await wait_idle(runtime, session.id)
    first = provider.calls[0]
    # Turn 1: no persisted floor yet → rows[-60] of 121 rows = "history 61".
    assert first[1] == {"role": "assistant", "content": "history 61"}
    meta = json.loads((await runtime.store.get_session(session.id))["metadata"])
    assert meta["context"]["floor"] == "msg_hist_0061"

    # Turn 2: turn 1 appended 4 rows; 126 − 61 = 65 > 60 → the floor slides in
    # one chunk to rows[-42], i.e. "history 84" (user role).
    provider.queue(text_turn("second"))
    await runtime.prompt(session.id, "second question")
    await wait_idle(runtime, session.id)
    second = provider.calls[-1]
    assert second[1] == {"role": "user", "content": "history 84"}
    meta = json.loads((await runtime.store.get_session(session.id))["metadata"])
    assert meta["context"]["floor"] == "msg_hist_0084"

    # Turn 3: 128 − 84 = 44 ≤ 60 → the same floor is reused (no slide).
    provider.queue(text_turn("third"))
    await runtime.prompt(session.id, "third question")
    await wait_idle(runtime, session.id)
    third = provider.calls[-1]
    assert third[1] == second[1]
    assert third[-1] == {"role": "user", "content": "third question"}
    await runtime.stop()


async def test_window_floor_slides_in_one_chunk_only_after_overflow(tmp_path):
    """P0-1: when kept rows outgrow the budget the floor slides once to 42."""
    runtime, provider = await make_runtime(tmp_path, [text_turn("ok")])
    session = await runtime.create_session("slide")
    for index in range(60):
        role = "user" if index % 2 == 0 else "assistant"
        await store_message(runtime.store, session.id, role, f"history {index}", index=index)

    await runtime.prompt(session.id, "turn 0")
    await wait_idle(runtime, session.id)
    seen = [provider.calls[0][1]]
    for turn in range(1, 12):
        provider.queue(text_turn(f"ok {turn}"))
        await runtime.prompt(session.id, f"turn {turn}")
        await wait_idle(runtime, session.id)
        seen.append(provider.calls[-1][1])

    # Turn 0 pins rows[-60] = "history 1". Overflow at turn 1 (62 > 60) slides
    # to rows[-42] = "history 21"; 42 + 2*9 = 60 fits until turn 11 slides to
    # rows[-42] = "history 41" (18 new rows per slide, not one per turn).
    assert seen[0] == {"role": "assistant", "content": "history 1"}
    moves = [i for i in range(1, len(seen)) if seen[i] != seen[i - 1]]
    assert moves == [1, 11], f"expected slides at turns 1 and 11, saw {moves}"
    assert seen[1] == {"role": "assistant", "content": "history 21"}
    assert seen[-1] == {"role": "assistant", "content": "history 41"}
    await runtime.stop()


async def test_char_budget_trims_in_one_chunk_and_then_stays_stable(tmp_path, monkeypatch):
    """A 250k+ history trims once at the start of the turn, then the prefix holds.

    Trimming to the brim would re-drop on every step (each step grows the
    request), invalidating the whole prefix each time. Trimming to 70 % of the
    budget gives the turn 30 % of headroom, so steps 2..N are an exact
    extension of step 1's request.
    """
    import nini_core.agent as agent_module

    stats_log: list[dict[str, int]] = []
    original_assemble = agent_module.assemble_context

    def spy(units, *, budget, system_prompt):
        messages, stats = original_assemble(units, budget=budget, system_prompt=system_prompt)
        stats_log.append(dict(stats))
        return messages, stats

    monkeypatch.setattr(agent_module, "assemble_context", spy)

    runtime, provider = await make_runtime(tmp_path, tool_steps(5))
    session = await runtime.create_session("chunk")
    # 55 rows x 5000 chars = 275k, i.e. over the 200k char budget *and* under the
    # 60-row count window, so the char budget is the only thing that trims
    # (dropped_messages therefore counts char trims alone).
    for index in range(55):
        role = "user" if index % 2 == 0 else "assistant"
        await store_message(
            runtime.store, session.id, role, f"h{index:04d} " + "z" * 4994, index=index
        )

    await runtime.prompt(session.id, "keep going")
    await wait_idle(runtime, session.id, timeout=60.0)

    assert len(provider.calls) == 6, "five tool steps plus the closing text step"
    assert len(stats_log) == len(provider.calls)

    # Exactly one effective trim: every later request is an exact extension of
    # the previous one, so the prefix never moves again inside the turn.
    # (`dropped_messages` is recomputed from the full row set on every step, so
    # it stays > 0 once history exceeds the budget — what matters is that the
    # dropped *set* is the same set and the kept list only grows.)
    for previous, current in zip(provider.calls, provider.calls[1:], strict=False):
        assert_prefix(previous, current)
    leaders = [sent[1] for sent in provider.calls]
    assert leaders[1:] == [leaders[0]] * (len(leaders) - 1), (
        "the char trim moved the left edge mid-turn"
    )

    first_chars = stats_log[0]["chars"]
    assert first_chars <= int(DEFAULT_CONTEXT_CHARS * 0.7) + 1, (
        "the trim must leave 30 % headroom, not just squeeze under the budget"
    )
    # The trim took the oldest quarter-ish of the 55 rows, not just one row.
    kept_from = int(provider.calls[0][1]["content"][1:5])
    assert 20 <= kept_from <= 35, f"expected a chunk drop, first kept row h{kept_from:04d}"
    assert stats_log[0]["dropped_messages"] == kept_from
    assert not any(message.get("content", "").startswith("h0000") for message in provider.calls[0])

    # No request ever exceeds the budget.
    for sent, stats in zip(provider.calls, stats_log, strict=True):
        assert sum(message_chars(message) for message in sent) <= DEFAULT_CONTEXT_CHARS
        assert stats["chars"] <= DEFAULT_CONTEXT_CHARS
    await runtime.stop()


async def test_char_budget_still_bounds_a_long_turn(tmp_path):
    """The char budget is the safety valve: a huge history cannot blow the request."""
    runtime, provider = await make_runtime(tmp_path, tool_steps(2))
    session = await runtime.create_session("chars")
    # 100 messages x 4000 chars = 400k chars; the count window keeps the newest
    # 60 (240k), which is still over the 200k char budget.
    for index in range(100):
        await store_message(runtime.store, session.id, "user", "x" * 4000, index=index)

    await runtime.prompt(session.id, "answer")
    await wait_idle(runtime, session.id)

    assert len(provider.calls) == 3
    for sent in provider.calls:
        total = sum(message_chars(message) for message in sent)
        assert total <= DEFAULT_CONTEXT_CHARS, "request exceeded the char budget"

    stats = runtime.info()["context"]
    assert stats["dropped_messages"] > 0, "the oldest messages had to go"
    assert stats["chars"] <= DEFAULT_CONTEXT_CHARS
    await runtime.stop()


# ------------------------------------------------- floor loss in a long turn
def _completed_contexts(events, session_id):
    return [
        event["data"]["context"]
        for event in events
        if event["type"] == "message.completed"
        and event.get("session") == session_id
        and (event.get("data") or {}).get("context") is not None
        and (event.get("data") or {}).get("usage_scope") != "turn"
    ]


async def test_a_long_turn_keeps_its_floor_outside_the_default_fetch_window(tmp_path, monkeypatch):
    """A >240-row turn must refetch once, not slide the window on every step.

    Before the fix, `_transcript` paged `max(300, window+130)` rows; once the
    turn appended enough rows the floor left that page and the code fell back to
    the sliding window, changing the request prefix (and missing the prompt
    cache) on every remaining step.
    """
    runtime, provider = await make_runtime(
        tmp_path,
        tool_steps(260),
        max_iterations=10_000,
        max_auto_continues=0,
        # 2026-12-31: this test exercises a >160-step turn; disable the new
        # default step safety ceiling so the prefix-cache behavior is measured.
        max_turn_steps=0,
        turn_budget_tokens=10_000_000,
        turn_budget_seconds=10_000.0,
    )
    session = await runtime.create_session("long-floor")
    for index in range(180):
        role = "user" if index % 2 == 0 else "assistant"
        await store_message(runtime.store, session.id, role, f"history {index}", index=index)

    refetches: list[str] = []
    original = runtime.store.list_all_messages

    async def counting_all(session_id):
        refetches.append(session_id)
        return await original(session_id)

    monkeypatch.setattr(runtime.store, "list_all_messages", counting_all)

    await runtime.prompt(session.id, "keep going")
    await wait_idle(runtime, session.id, timeout=120.0)

    assert len(provider.calls) == 261, "260 tool steps plus the closing text step"
    # 180 history + the prompt = 181 rows at pin time; the floor is rows[-60],
    # i.e. `history 121`. It must lead every request of the turn.
    expected_lead = {"role": "assistant", "content": "history 121"}
    assert all(sent[1] == expected_lead for sent in provider.calls), (
        "the floor moved mid-turn: the request prefix changed"
    )

    # It left the 300-row page around step ~240 and was refetched exactly once;
    # the raised page then held it for the rest of the turn.
    assert len(refetches) == 1, f"expected one full refetch, got {len(refetches)}"

    contexts = _completed_contexts(await runtime.store.events_since(0, 10000), session.id)
    assert len(contexts) == 261
    chars_hits = [context["dropped_by_chars"] > 0 for context in contexts]
    assert not any(left and right for left, right in zip(chars_hits, chars_hits[1:], strict=False))
    assert not any(context["trigger"] in {"both", "char_count"} for context in contexts)
    assert contexts[-1]["dropped_by_window"] > 0
    await runtime.stop()


async def test_floor_loss_falls_back_once_not_every_step(tmp_path, monkeypatch, caplog):
    """A deleted floor may fall back to the sliding window — but only once logged."""
    runtime, provider = await make_runtime(
        tmp_path,
        tool_steps(40),
        max_iterations=10_000,
        max_auto_continues=0,
    )
    session = await runtime.create_session("lost-floor")
    for index in range(80):
        role = "user" if index % 2 == 0 else "assistant"
        await store_message(runtime.store, session.id, role, f"history {index}", index=index)

    async def deleted_floor(session_id, turn):
        turn["history_floor"] = "msg_deleted_floor"
        turn["history_floor_lost"] = False
        turn["history_floor_refetched"] = False
        turn["history_fetch_limit"] = None

    monkeypatch.setattr(runtime.agent, "_pin_history_floor", deleted_floor)
    caplog.set_level(logging.WARNING, logger="nini_core.agent")

    await runtime.prompt(session.id, "keep going")
    await wait_idle(runtime, session.id, timeout=60.0)

    warnings = [
        record for record in caplog.records if "not found after refetch" in record.getMessage()
    ]
    assert len(warnings) == 1, "the missing-floor warning must fire once per turn"

    contexts = _completed_contexts(await runtime.store.events_since(0, 10000), session.id)
    assert len(contexts) == 41
    # The fallback is the *sliding* window, but it stays the configured size and
    # never claims the char budget trimmed (short messages here).
    assert all(context["limit_messages"] == DEFAULT_CONTEXT_MESSAGES for context in contexts)
    assert all(context["dropped_by_chars"] == 0 for context in contexts)
    assert not any(context["trigger"] in {"both", "char_count"} for context in contexts)
    await runtime.stop()


async def test_char_trim_advances_the_floor_so_the_next_step_does_not_retrim(tmp_path):
    """A char trim moves the floor; later steps must not rebuild the dropped block."""
    script = [
        tool_turn(call("read", {"path": "big.txt"}, id=f"call_{index}")) for index in range(10)
    ] + [text_turn("done")]
    runtime, provider = await make_runtime(tmp_path, script)
    (tmp_path / "ws" / "big.txt").write_text("x" * 1900, encoding="utf-8")
    session = await runtime.create_session("floor-advance")
    # 60 rows x ~4205 chars = ~252k, over the 200k budget and inside the 60-row
    # window: the first step trims to 70 % (140k), then each step adds ~1.9k.
    for index in range(60):
        role = "user" if index % 2 == 0 else "assistant"
        await store_message(
            runtime.store, session.id, role, f"h{index:03d} " + "z" * 4200, index=index
        )

    await runtime.prompt(session.id, "keep going")
    await wait_idle(runtime, session.id, timeout=60.0)

    contexts = _completed_contexts(await runtime.store.events_since(0, 10000), session.id)
    assert len(contexts) == 11, "ten tool steps plus the closing text step"
    trims = [index for index, context in enumerate(contexts) if context["dropped_by_chars"] > 0]
    assert 1 <= len(trims) <= 2, f"char trimming repeated on {trims}"
    for index in trims:
        if index + 1 >= len(contexts):
            continue
        this, following = contexts[index], contexts[index + 1]
        assert following["dropped_by_chars"] == 0, "the next step re-trimmed the same block"
        assert following["window_start"] == this["window_start"]
        assert following["trigger"] == "none"

    leads = [sent[1] for sent in provider.calls]
    changes = {index + 1 for index in range(1, len(leads)) if leads[index] != leads[index - 1]}
    assert changes <= {index + 1 for index in trims}, (
        f"prefix changed on steps that did not trim: {changes}"
    )
    await runtime.stop()
