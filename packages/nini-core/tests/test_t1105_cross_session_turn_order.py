"""T1105: a parent's `turn.finished` does not imply its children finished.

The contract (now §29.4) states the ordering: parent and child sessions are
independent streams. A child's late `turn.finished` / `session.updated{idle}` is
a legitimate event, must not be dropped as a duplicate, and the child is idle
(not ``running``) once its own terminal events arrive. This test constructs the
exact shape — parent `turn.finished` first, child `turn.finished` later — and
reads the core state the clients derive from.
"""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import event_data, event_seq, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, text_turn

pytestmark = pytest.mark.asyncio


class _ParentFirstProvider(EchoProvider):
    """First turn answers at once; the child's turn parks on a gate."""

    def __init__(self) -> None:
        super().__init__([])
        self.child_started = asyncio.Event()
        self.release_child = asyncio.Event()
        self._turn = 0

    async def stream(self, messages, tools=None, *, model=None):
        self.calls.append(list(messages))
        self._turn += 1
        if self._turn == 1:
            for event in text_turn("parent done"):
                yield event
            return
        self.child_started.set()
        await self.release_child.wait()
        for event in text_turn("child done later"):
            yield event


async def test_late_child_turn_finished_after_parent_leaves_child_idle(tmp_path):
    provider = _ParentFirstProvider()
    runtime = SqliteRuntime(tmp_path / "nini.db", workspace=tmp_path / "ws", provider=provider)
    await runtime.start()
    try:
        parent = await runtime.create_session("root")
        await runtime.prompt(parent.id, "hi")
        await wait_until(lambda: not runtime.agent.is_running(parent.id), timeout=10)

        child = await runtime.create_session("child", parent_id=parent.id, label="explore")
        await runtime.prompt(child.id, "work")
        await asyncio.wait_for(provider.child_started.wait(), timeout=10)

        # Parent already finished while the child is still running: the event
        # streams are independent, so this state is legal.
        parent_finished = [
            item for item in await runtime.store.events_for_session(parent.id, type="turn.finished")
        ]
        assert len(parent_finished) == 1
        child_finished_before = await runtime.store.events_for_session(
            child.id, type="turn.finished"
        )
        assert child_finished_before == []
        assert runtime.agent.is_running(child.id)

        provider.release_child.set()
        await wait_until(lambda: not runtime.agent.is_running(child.id), timeout=10)
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 10
        while loop.time() < deadline:
            if await runtime.store.events_for_session(child.id, type="turn.finished"):
                break
            await asyncio.sleep(0.01)
        else:
            raise AssertionError("the late child turn.finished never landed")

        events = await runtime.replay(0)
        finished = [
            (item.get("session"), event_seq(item))
            for item in events
            if event_type(item) == "turn.finished"
        ]
        parent_seq = next(seq for session, seq in finished if session == parent.id)
        child_seq = next(seq for session, seq in finished if session == child.id)
        assert parent_seq < child_seq, (
            "construct the parent-first order: "
            f"parent={parent_seq} child={child_seq} events={finished}"
        )

        row = await runtime.store.get_session(child.id)
        assert row is not None and row["status"] == "idle"
        assert runtime.agent.is_running(child.id) is False
        # The late child turn.finished carries its own terminal reason — it was
        # not dropped or merged into the parent's.
        child_event = next(
            item
            for item in events
            if event_type(item) == "turn.finished" and item.get("session") == child.id
        )
        assert event_data(child_event)["reason"] == "completed"
    finally:
        await runtime.stop()
