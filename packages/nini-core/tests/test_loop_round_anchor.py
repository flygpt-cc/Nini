"""`loop.round` is an anchor: it must name the round's synthetic user message.

The transcript separator a client draws per round is hung on a message id, so
the event has to arrive *before* the turn and has to carry the **same** id the
turn is opened with. And a round whose turn never starts must say so -- a
dangling anchor is worse than no separator at all.
"""

from __future__ import annotations

import pytest
from core_helpers import event_data, event_type, seqs, types, wait_for_event
from nini_core import EchoProvider, SqliteRuntime, text_turn

pytestmark = pytest.mark.asyncio


async def make_runtime(tmp_path, script=None):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(script or [text_turn("ok")], delay=0.0),
        permission_timeout=0.05,
    )
    await runtime.start()
    return runtime


def of(events, kind):
    return [item for item in events if event_type(item) == kind]


# 1 -------------------------------------------------------------------------
async def test_loop_round_anchors_the_same_message_id_the_turn_opens_with(tmp_path):
    """`loop.round.message` == the synthetic user message id of that round."""

    runtime = await make_runtime(tmp_path)
    try:
        session = await runtime.create_session("anchor")
        await runtime.start_loop(
            session.id, "keep going", budgets={"max_rounds": 1}, acknowledged=True
        )
        events = await wait_for_event(runtime, "loop.finished")

        rounds = of(events, "loop.round")
        turns = of(events, "turn.started")
        assert len(rounds) == 1 and len(turns) == 1, types(events)

        anchor = event_data(rounds[0]).get("message")
        opened_with = event_data(turns[0]).get("message_id")
        assert anchor, "loop.round carries no message id"
        assert anchor == opened_with, (anchor, opened_with)

        # The anchor is a real, persisted synthetic user message of this session —
        # not merely a well-shaped string.
        message = await runtime.store.get_message(anchor)
        assert message is not None, anchor
        assert message.get("session") == session.id
        assert message.get("role") == "user"
    finally:
        await runtime.stop()


# 2 -------------------------------------------------------------------------
async def test_event_order_stays_started_then_round_then_turn_started(tmp_path):
    """The anchor did not reorder anything: started < round < turn.started."""

    runtime = await make_runtime(tmp_path)
    try:
        session = await runtime.create_session("order")
        await runtime.start_loop(
            session.id, "keep going", budgets={"max_rounds": 2}, acknowledged=True
        )
        events = await wait_for_event(runtime, "loop.finished")

        ordered = types(events)
        assert ordered.index("loop.started") < ordered.index("loop.round")
        assert ordered.index("loop.round") < ordered.index("turn.started")

        # Per round, not just globally: round 2's anchor precedes its own turn.
        for event in of(events, "loop.round"):
            anchor = event_data(event).get("message")
            after = [e for e in events if getattr(e, "seq", 0) > getattr(event, "seq", 0)]
            first_turn = of(after, "turn.started")
            assert first_turn, "loop.round without a following turn.started"
            assert event_data(first_turn[0]).get("message_id") == anchor
    finally:
        await runtime.stop()


# 3 -------------------------------------------------------------------------
async def test_a_round_whose_turn_fails_publishes_round_failed_and_no_turn(tmp_path):
    """A dead round reports `loop.round_failed` instead of a dangling anchor."""

    runtime = await make_runtime(tmp_path)
    try:
        session = await runtime.create_session("failed")

        async def broken_start_round(*args, **kwargs):
            raise RuntimeError("the user's prompt won the race")

        original = runtime.agent.start_round
        runtime.agent.start_round = broken_start_round
        try:
            with pytest.raises(RuntimeError):
                await runtime.start_loop(
                    session.id, "keep going", budgets={"max_rounds": 1}, acknowledged=True
                )
        finally:
            runtime.agent.start_round = original

        events = await runtime.replay(0)
        kinds = types(events)
        assert "loop.round" in kinds, kinds
        assert "loop.round_failed" in kinds, kinds
        assert "turn.started" not in kinds, kinds

        anchor = event_data(of(events, "loop.round")[0]).get("message")
        failed = event_data(of(events, "loop.round_failed")[0])
        # The failure names the same anchor and round: the client can retract
        # exactly that separator, not "whatever was last".
        assert failed.get("message") == anchor
        assert failed.get("round") == 1
        assert seqs(of(events, "loop.round"))[0] < seqs(of(events, "loop.round_failed"))[0]
        # No phantom round is left waiting for a turn that will never end.
        assert session.id not in runtime.loop._awaiting
    finally:
        await runtime.stop()
