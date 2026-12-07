"""Design §7.6 (v1.3) phase 1b: the protected set of a steered turn.

A steer becomes a user message that is newer than the question that opened the
turn. The pre-v1.3 window protected only the *newest* user, so the original
question could be pushed out of the transcript and the model would see "now
change the README" with no idea what it was doing. Phase 1b protects a *set*
(the opening question + the steers of this turn) instead of one index.

These tests pin the seven rows of the §7.6 table plus one integration test for
``turn.finished.steers_evicted``:

1. opening + 6 steers + 40 history, ``budget.messages=8`` — all on the wire, in
   order;
2. the same with ``budget.chars`` cut in half — history goes first, then the
   oldest steer; the newest user is never dropped and ``chars <= budget``;
3. 12 steers + ``budget.messages=8`` (P1-1) — the opening question stays, the
   newest 7 steers stay, ``steers_evicted == 5``, ``protected_units == 8``;
4. a single steer larger than the whole budget — bounded truncation, no raise;
5. a turn with no steer — byte-identical to the pre-v1.3 output;
6. an opening question with an image + 2 steers — the image stays on the wire;
7. ``steer_of`` pointing at a missing message id — degrades to single-index
   protection, dragging no unrelated row in;
8. ``turn.finished.steers_evicted`` carries the real count (not the 1a ``0``).
"""

from __future__ import annotations

import base64
import json

import pytest
from nini_core import EchoProvider, SqliteRuntime
from nini_core.context import ContextBudget, TranscriptUnit, assemble_context

SYSTEM = "You are Nini."


def user_unit(
    text: str,
    message_id: str,
    *,
    turn_key: str | None = None,
    steer_of: str | None = None,
) -> TranscriptUnit:
    return TranscriptUnit(
        role="user",
        messages=[{"role": "user", "content": text}],
        message_id=message_id,
        turn_key=turn_key if turn_key is not None else message_id,
        steer_of=steer_of,
    )


def assistant_unit(text: str) -> TranscriptUnit:
    return TranscriptUnit(role="assistant", messages=[{"role": "assistant", "content": text}])


def steered_turn(steer_count: int, *, steer_chars: int = 100):
    """``(units, opening_id, steer_ids, steer_texts)`` for a steered turn.

    ``history`` assistants come first, then the opening question, then the
    steers (each pointing at the opening's message id, as §4.3 specifies).
    """
    opening_id = "msg_open"
    units = [assistant_unit("h" * 100) for _ in range(40)]
    units.append(user_unit("OPENING", opening_id))
    steer_ids: list[str] = []
    steer_texts: list[str] = []
    for index in range(steer_count):
        text = f"s{index:02d}" + "x" * max(steer_chars - 3, 0)
        message_id = f"msg_steer_{index:02d}"
        units.append(user_unit(text, message_id, turn_key=opening_id, steer_of=opening_id))
        steer_ids.append(message_id)
        steer_texts.append(text)
    return units, opening_id, steer_ids, steer_texts


def user_texts(wire: list[dict]) -> list[str]:
    return [str(m.get("content")) for m in wire if m.get("role") == "user"]


# ---------------------------------------------------------------- 1: all kept
def test_opening_and_six_steers_stay_on_the_wire_in_order():
    units, _, _, steer_texts = steered_turn(6)
    wire, stats = assemble_context(units, budget=ContextBudget(messages=8), system_prompt=SYSTEM)

    texts = user_texts(wire)
    assert "OPENING" in texts
    for text in steer_texts:
        assert text in texts
    # Order is preserved: the opening question leads, then the steers in the
    # order they were submitted (the one filled history unit is an assistant,
    # so it is not in the user list).
    assert texts == ["OPENING", *steer_texts]
    assert stats["protected_units"] == 7
    assert stats["steers_evicted"] == 0


# ------------------------------------------- 2: char budget degrades in order
def test_char_budget_drops_history_then_oldest_steer_never_the_newest_user():
    units, _, _, steer_texts = steered_turn(6)
    budget = ContextBudget(messages=50, chars=600, tool_output_chars=10_000)
    wire, stats = assemble_context(units, budget=budget, system_prompt="")

    texts = user_texts(wire)
    # History went first (all 40 of it), then the oldest steer — the newest
    # user (the last steer) and the opening question are still there.
    assert "OPENING" in texts
    assert steer_texts[-1] in texts
    assert steer_texts[0] not in texts  # the oldest steer was evicted
    assert steer_texts[1] in texts
    assert stats["steers_evicted"] >= 1
    assert stats["protected_dropped"] >= 1
    assert stats["chars"] <= budget.chars


# ------------------------------------------------ 3: P1-1 over the count window
def test_twelve_steers_keep_the_opening_and_the_newest_seven():
    units, _, _, steer_texts = steered_turn(12)
    wire, stats = assemble_context(units, budget=ContextBudget(messages=8), system_prompt=SYSTEM)

    texts = user_texts(wire)
    # P1-1: the opening question is never sliced off the front of the set.
    assert texts[0] == "OPENING"
    assert texts[1:] == steer_texts[5:]  # the newest 7 steers
    for evicted in steer_texts[:5]:
        assert evicted not in texts
    assert stats["steers_evicted"] == 5
    assert stats["protected_units"] == 8
    assert stats["messages"] == len(wire)


# ------------------------------------------------------ 4: a single huge steer
def test_single_steer_larger_than_the_budget_is_truncated_not_raised():
    opening_id = "msg_open"
    units = [
        user_unit("the original question", opening_id),
        user_unit("S" * 5000, "msg_steer", turn_key=opening_id, steer_of=opening_id),
    ]
    budget = ContextBudget(messages=10, chars=800, tool_output_chars=10_000)

    wire, stats = assemble_context(units, budget=budget, system_prompt="")

    assert stats["truncated_messages"] >= 1
    assert stats["chars"] <= budget.chars
    assert wire[-1]["role"] == "user"
    # The opening question is the first anchor to give: it becomes a stub, while
    # the (oversized) newest user is the one that is actually truncated.
    assert stats["opening_user_stubbed"] is True
    assert user_texts(wire)[0].startswith("[回合开头的问题已省略")
    assert len(user_texts(wire)[1]) < 5000


# -------------------------------------------- 5: no-steer regression (byte-for-byte)
def test_a_turn_without_steers_is_byte_identical_to_before():
    units = [
        user_unit("q0", "m0"),
        assistant_unit("a0"),
        user_unit("q1", "m1"),
        assistant_unit("a1"),
        user_unit("q2", "m2"),
    ]
    wire, stats = assemble_context(
        units, budget=ContextBudget(messages=3, chars=10_000), system_prompt=SYSTEM
    )

    expected = (
        '[{"role": "system", "content": "You are Nini."}, '
        '{"role": "user", "content": "q1"}, '
        '{"role": "assistant", "content": "a1"}, '
        '{"role": "user", "content": "q2"}]'
    )
    assert json.dumps(wire, ensure_ascii=False) == expected
    assert stats["steers_evicted"] == 0
    assert stats["protected_dropped"] == 0
    assert stats["opening_user_stubbed"] is False


# ---------------------------------------------- 6: images follow the opening turn
@pytest.mark.asyncio
async def test_opening_question_keeps_its_image_when_steers_follow(tmp_path):
    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24
    attachment = {
        "type": "image",
        "name": "shot.png",
        "mime": "image/png",
        "size": len(png),
        "data": base64.b64encode(png).decode("ascii"),
    }
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    session = await runtime.create_session("steer-images")
    agent = runtime.agent
    opening_id = "msg_open"
    await agent._insert_user_message(session.id, "what is wrong?", [attachment], opening_id)
    for index in range(2):
        await agent._insert_user_message(
            session.id,
            f"steer {index}",
            [],
            f"msg_steer_{index}",
            extra_data={"steer_of": opening_id, "steer_state": "consumed", "step": 1},
        )

    wire, _ = await agent._transcript(session.id)
    opening = next(m for m in wire if m["role"] == "user" and isinstance(m.get("content"), list))
    assert opening["content"][0] == {"type": "text", "text": "what is wrong?"}
    images = [p for p in opening["content"] if p.get("type") == "image_url"]
    assert len(images) == 1
    assert images[0]["image_url"]["url"].startswith("data:image/png;base64,")
    await runtime.stop()


# -------------------------------------- 7: a foreign steer_of cannot drag rows in
def test_steer_of_pointing_at_a_missing_id_degrades_to_single_index():
    units = [
        user_unit("unrelated one", "m0"),
        user_unit("unrelated two", "m1"),
        user_unit("the steer", "msg_steer", turn_key="ghost", steer_of="ghost"),
    ]
    wire, stats = assemble_context(units, budget=ContextBudget(messages=1), system_prompt="")

    # Only the newest user is protected; the other two are not pulled in.
    assert stats["protected_units"] == 1
    assert stats["steers_evicted"] == 0
    assert user_texts(wire) == ["the steer"]


# ------------------------------------- 8: turn.finished carries the real count
@pytest.mark.asyncio
async def test_turn_finished_reports_steers_evicted(tmp_path):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider([]),
        context_messages=8,
    )
    await runtime.start()
    session = await runtime.create_session("steers-evicted")
    agent = runtime.agent
    opening_id = "msg_open"
    await agent._insert_user_message(session.id, "the original question", [], opening_id)
    for index in range(12):
        await agent._insert_user_message(
            session.id,
            f"steer {index}",
            [],
            f"msg_steer_{index}",
            extra_data={"steer_of": opening_id, "steer_state": "consumed", "step": 1},
        )

    rows = await runtime.store.list_messages(session.id, limit=100)
    turn = agent._begin_turn(session.id)
    turn["message_id"] = opening_id
    # Pin the floor so the effective count window is 8 while the (already
    # fetched) units still include the opening question: the P1-1 shape.
    turn["history_floor"] = rows[len(rows) - 8]["id"]
    turn["started"] = True
    turn["reason"] = "completed"

    _, stats = await agent._transcript(session.id)
    assert stats["steers_evicted"] == 5
    assert turn["steers_evicted"] == 5

    await agent._publish_turn_finished(session.id, turn)
    events = await runtime.replay(0)
    finished = [e for e in events if e["type"] == "turn.finished"][-1]
    assert finished["data"]["steers_evicted"] == 5
    await runtime.stop()
