"""T1172: batch `part.delta` durable writes instead of one commit per token.

The stream loop no longer awaits a store commit for every delta: a small
``_DeltaBatcher`` buffers deltas and flushes them through
``EventBus.publish_many`` -> ``SqliteStore.append_events`` (one multi-row
``INSERT``, one commit). A burst of N deltas becomes 1 commit instead of N, so
a slow disk no longer serialises N fsyncs on the publish lock.

These tests pin the structure (one commit for the burst, the stream consumed
while that commit is gated, contiguous non-duplicate seqs and each delta's
payload preserved), not a wall-clock latency threshold.
"""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import wait_until
from nini_core import SqliteRuntime
from nini_core.bus import EventBus
from nini_core.errors import DuplicateEvent
from nini_core.provider.echo import EchoProvider, text_turn
from nini_core.store import SqliteStore

pytestmark = pytest.mark.asyncio


class _BurstProvider(EchoProvider):
    """EchoProvider that records when it has finished producing its script."""

    def __init__(self, script, *, finished: asyncio.Event) -> None:
        super().__init__(script, delay=0.0, chunk_size=1)
        self.finished = finished

    async def stream(self, messages, tools=None, *, model=None):
        async for event in super().stream(messages, tools, model=model):
            yield event
        self.finished.set()


async def test_delta_burst_commits_once_and_stream_keeps_consuming(tmp_path) -> None:
    text = "abcdefghijklmnopqrstuvwxyz"
    finished = asyncio.Event()
    provider = _BurstProvider([text_turn(text, chunk_size=1)], finished=finished)
    runtime = SqliteRuntime(tmp_path / "nini.db", workspace=tmp_path / "ws", provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session()
        store = runtime.store
        original_append_event = store.append_event
        original_append_events = store.append_events
        entered = asyncio.Event()
        release = asyncio.Event()
        calls = {"delta_single": 0, "delta_batch": 0, "batched_rows": 0}

        async def gated_append_event(*, seq, v, type, session, data, ts):
            if type == "part.delta":
                calls["delta_single"] += 1
            return await original_append_event(
                seq=seq, v=v, type=type, session=session, data=data, ts=ts
            )

        async def gated_append_events(rows):
            batch = list(rows)
            if any(row["type"] == "part.delta" for row in batch):
                calls["delta_batch"] += 1
                calls["batched_rows"] += sum(1 for row in batch if row["type"] == "part.delta")
                entered.set()
                await release.wait()
            return await original_append_events(batch)

        store.append_event = gated_append_event  # type: ignore[method-assign]
        store.append_events = gated_append_events  # type: ignore[method-assign]

        await runtime.prompt(session.id, "go")
        await asyncio.wait_for(entered.wait(), timeout=10.0)

        # The stream kept consuming while the batch commit is held: the old
        # per-delta `await publish` stopped at the first delta here.
        assert finished.is_set(), "the stream was blocked by its first delta commit"
        assert calls["delta_single"] == 0, (
            f"deltas still went through per-event append_event: {calls}"
        )
        assert calls["delta_batch"] == 1
        assert calls["batched_rows"] == len(text)

        release.set()
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)

        events = await runtime.replay(0)
        assert [item["seq"] for item in events] == list(range(1, len(events) + 1))
        deltas = [item for item in events if item["type"] == "part.delta"]
        assert "".join(item["data"]["delta"] for item in deltas) == text
        assert len(deltas) == len(text)
        assert len({item["seq"] for item in events}) == len(events)
    finally:
        await runtime.stop()


async def test_publish_many_is_one_statement_and_preserves_order(tmp_path) -> None:
    store = SqliteStore(tmp_path / "events.db")
    await store.open()
    bus = EventBus(store)
    await bus.start()
    try:
        calls = 0
        original = store.append_events

        async def counted(rows):
            nonlocal calls
            calls += 1
            return await original(rows)

        store.append_events = counted  # type: ignore[method-assign]
        batch = [("part.delta", "ses_1", {"delta": ch}) for ch in "hello"]
        seqs = await bus.publish_many(batch)
        assert seqs == [1, 2, 3, 4, 5]
        assert calls == 1
        replayed = await bus.replay(0)
        assert [item["seq"] for item in replayed] == [1, 2, 3, 4, 5]
        assert [item["data"]["delta"] for item in replayed] == list("hello")
        assert all(item["type"] == "part.delta" for item in replayed)
    finally:
        await store.close()


async def test_append_events_rejects_a_duplicate_seq_as_a_unit(tmp_path) -> None:
    store = SqliteStore(tmp_path / "events.db")
    await store.open()
    try:
        await store.append_events(
            [
                {"seq": 1, "v": 1, "type": "a", "session": None, "data": {}, "ts": "t"},
                {"seq": 2, "v": 1, "type": "b", "session": None, "data": {}, "ts": "t"},
            ]
        )
        with pytest.raises(DuplicateEvent):
            await store.append_events(
                [
                    {"seq": 3, "v": 1, "type": "c", "session": None, "data": {}, "ts": "t"},
                    {"seq": 1, "v": 1, "type": "dup", "session": None, "data": {}, "ts": "t"},
                ]
            )
        assert await store.max_seq() == 2
        assert [item["seq"] for item in await store.events_since(0, 10)] == [1, 2]
    finally:
        await store.close()
