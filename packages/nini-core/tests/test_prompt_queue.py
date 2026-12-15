"""Contract §28: the per-session prompt queue.

A busy session used to answer every extra prompt with ``409 session_busy``.
These tests pin the opt-in queue: ``queue=True`` returns a 202-shaped receipt,
the message row is created only when the item is dequeued, and turns stay
strictly FIFO with at most one running at any moment.
"""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, ErrorEvent, SqliteRuntime
from nini_core.errors import QueueFull, SessionBusy

pytestmark = pytest.mark.asyncio


async def make_runtime(tmp_path, provider, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        **kwargs,
    )
    await runtime.start()
    return runtime


async def wait_drained(runtime, session_id, timeout: float = 10.0) -> None:
    # `_draining` closes the small window where a dequeued item has left the
    # queue but its turn task has not started yet.
    await wait_until(
        lambda: (
            not runtime.agent.is_running(session_id)
            and runtime.queue_len(session_id) == 0
            and session_id not in runtime._draining
        ),
        timeout=timeout,
    )


async def _wait_drain_tasks(runtime) -> None:
    """T1177: await every queued-prompt drain task the runtime scheduled.

    Deterministic replacement for a fixed sleep: the turn-end hook schedules
    `_drain_queue` as a task in `runtime._queue_tasks`; waiting for those tasks
    (and any new ones they spawn) waits exactly as long as the product is still
    deciding, never a guessed duration.
    """
    while True:
        pending = [task for task in list(runtime._queue_tasks) if not task.done()]
        if not pending:
            # Let a done-callback turn-end schedule anything queued on the loop.
            await asyncio.sleep(0)
            pending = [task for task in list(runtime._queue_tasks) if not task.done()]
            if not pending:
                return
        await asyncio.gather(*pending, return_exceptions=True)


def submissions(runtime: EchoProvider) -> list[str]:
    """The last user message of every provider call (one call per turn)."""
    result: list[str] = []
    for messages in runtime.calls:
        users = [m for m in messages if m.get("role") == "user"]
        if users:
            result.append(str(users[-1].get("content")))
    return result


class TrackingProvider(EchoProvider):
    """EchoProvider that records how many turns stream concurrently."""

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self.active = 0
        self.max_active = 0

    async def stream(self, messages, tools=None, *, model=None):  # type: ignore[override]
        self.active += 1
        self.max_active = max(self.max_active, self.active)
        try:
            async for event in super().stream(messages, tools, model=model):
                yield event
        finally:
            self.active -= 1


async def test_busy_prompt_can_be_queued_and_runs_after_the_current_turn(tmp_path):
    provider = EchoProvider(delay=0.02, chunk_size=1)
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("q")

    await runtime.prompt(session.id, "first question")
    receipt = await runtime.prompt(session.id, "second question", queue=True)
    assert isinstance(receipt, dict)
    assert receipt == {
        "queued": True,
        "queue_id": receipt["queue_id"],
        "position": 1,
        "message_id": None,
    }
    assert receipt["queue_id"].startswith("q_")
    # The queued prompt is not a message yet: the running turn cannot see it.
    assert [m.role for m in await runtime.list_messages(session.id)] == ["user"]

    await wait_drained(runtime, session.id)

    # FIFO execution and an unpolluted first transcript.
    assert submissions(provider) == ["first question", "second question"]
    roles = [m.role for m in await runtime.list_messages(session.id)]
    assert roles == ["user", "assistant", "user", "assistant"]

    events = await runtime.replay(0)
    kinds = [event_type(e) for e in events]
    assert kinds.count("prompt.queued") == 1
    assert kinds.count("prompt.dequeued") == 1
    queued = next(event_data(e) for e in events if event_type(e) == "prompt.queued")
    assert queued["text"] == "second question"
    assert queued["position"] == 1
    assert queued["attachments"] == []
    dequeued = next(event_data(e) for e in events if event_type(e) == "prompt.dequeued")
    assert dequeued["queue_id"] == receipt["queue_id"]
    assert dequeued["message_id"].startswith("msg_")

    # The dequeue happens only after turn 1 completed and the user message for
    # the queued prompt is already on the wire.
    completed = [i for i, e in enumerate(events) if event_type(e) == "message.completed"]
    dequeued_index = next(i for i, e in enumerate(events) if event_type(e) == "prompt.dequeued")
    assert len(completed) == 2
    assert completed[0] < dequeued_index < completed[1]
    user_created = [
        i
        for i, e in enumerate(events)
        if event_type(e) == "message.created"
        and event_data(e)["message"].get("role") == "user"
        and event_data(e)["message"].get("id") == dequeued["message_id"]
    ]
    assert user_created and user_created[-1] < dequeued_index
    await runtime.stop()


async def test_three_queued_prompts_run_in_order_and_never_overlap(tmp_path):
    provider = TrackingProvider(delay=0.02, chunk_size=1)
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("q3")

    await runtime.prompt(session.id, "one")
    for text in ("two", "three", "four"):
        receipt = await runtime.prompt(session.id, text, queue=True)
        assert receipt["queued"] is True
    assert runtime.queue_len(session.id) == 3
    assert [item["text"] for item in runtime.queue_items(session.id)] == [
        "two",
        "three",
        "four",
    ]

    await wait_drained(runtime, session.id)
    assert submissions(provider) == ["one", "two", "three", "four"]
    assert provider.max_active == 1  # strict one-at-a-time
    await runtime.stop()


async def test_queue_false_keeps_the_old_busy_error(tmp_path):
    provider = EchoProvider(delay=0.05, chunk_size=1)
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("busy")

    await runtime.prompt(session.id, "first question")
    with pytest.raises(SessionBusy):
        await runtime.prompt(session.id, "second question")
    # The rejected prompt did not burn a message row.
    assert [m.role for m in await runtime.list_messages(session.id)] == ["user"]
    await runtime.abort(session.id)
    await runtime.stop()


async def test_queue_is_bounded_and_enqueue_is_idempotent(tmp_path):
    provider = EchoProvider(delay=0.05, chunk_size=1)
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("full")

    await runtime.prompt(session.id, "hold the turn open with a long first question")
    first = await runtime.prompt(session.id, "queued 1", queue=True, client_request_id="k1")
    duplicate = await runtime.prompt(session.id, "queued 1", queue=True, client_request_id="k1")
    assert duplicate["queue_id"] == first["queue_id"]
    assert duplicate["position"] == first["position"]

    for index in range(2, 11):
        await runtime.prompt(
            session.id, f"queued {index}", queue=True, client_request_id=f"k{index}"
        )
    assert runtime.queue_len(session.id) == 10
    with pytest.raises(QueueFull):
        await runtime.prompt(session.id, "overflow", queue=True)
    assert runtime.queue_len(session.id) == 10

    await runtime.abort(session.id)
    await runtime.stop()


async def test_abort_stops_the_turn_and_clears_the_queue(tmp_path):
    provider = EchoProvider(delay=0.05, chunk_size=1)
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("abort")

    await runtime.prompt(session.id, "long running question that keeps the turn alive")
    await runtime.prompt(session.id, "draft one", queue=True)
    await runtime.prompt(session.id, "draft two", queue=True)

    result = await runtime.abort_with_cleared(session.id)
    assert result["aborted"] is True
    assert [item["text"] for item in result["cleared"]] == ["draft one", "draft two"]
    assert runtime.queue_len(session.id) == 0

    events = await runtime.replay(0)
    cleared = [event_data(e) for e in events if event_type(e) == "queue.cleared"]
    assert cleared and cleared[-1]["reason"] == "abort"
    assert [item["text"] for item in cleared[-1]["items"]] == ["draft one", "draft two"]

    # T1177: no bare sleep. Wait for the product's own quiescence — the abort
    # finished (not running / not aborting), the queue is empty, and every
    # drain task the turn-end hook scheduled (if any) has run to completion.
    # A regression that drains a cleared prompt late is caught here even when
    # the drain is slower than any fixed sleep would have waited.
    await wait_until(
        lambda: (
            not runtime.agent.is_running(session.id)
            and session.id not in runtime._aborting
            and runtime.queue_len(session.id) == 0
        ),
        timeout=10.0,
    )
    await _wait_drain_tasks(runtime)
    roles = [m.role for m in await runtime.list_messages(session.id)]
    assert roles.count("user") == 1  # queued prompts never became messages
    assert runtime.queue_len(session.id) == 0
    await runtime.stop()


async def test_a_failed_turn_still_drains_the_next_prompt(tmp_path):
    provider = EchoProvider(
        script=[[ErrorEvent(code="provider_error", message="400 bad request")]],
        delay=0.05,
        chunk_size=1,
    )
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("error")

    await runtime.prompt(session.id, "this turn fails")
    await runtime.prompt(session.id, "this one runs after the failure", queue=True)
    await wait_drained(runtime, session.id)

    assert submissions(provider) == ["this turn fails", "this one runs after the failure"]
    messages = await runtime.list_messages(session.id)
    assert [m.role for m in messages] == ["user", "assistant", "user", "assistant"]
    first_assistant = messages[1].model_dump()
    assert (first_assistant.get("data") or {}).get("error") == "provider_error"
    second_assistant = messages[3].model_dump()
    assert "this one runs after the failure" in str(second_assistant.get("content"))
    await runtime.stop()


async def test_queue_items_delete_and_session_delete(tmp_path):
    provider = EchoProvider(delay=0.05, chunk_size=1)
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("rest")

    await runtime.prompt(session.id, "long running question that keeps the turn alive")
    first = await runtime.prompt(session.id, "keep", queue=True)
    second = await runtime.prompt(session.id, "remove me", queue=True)

    assert runtime.queue_len(session.id) == 2
    assert [item["position"] for item in runtime.queue_items(session.id)] == [1, 2]
    assert await runtime.remove_queue_item(session.id, "q_missing") is False
    assert await runtime.remove_queue_item(session.id, second["queue_id"]) is True
    assert [item["queue_id"] for item in runtime.queue_items(session.id)] == [first["queue_id"]]

    cleared = await runtime.clear_queue(session.id)
    assert cleared["removed"] == 1
    assert cleared["items"][0]["queue_id"] == first["queue_id"]
    assert runtime.queue_len(session.id) == 0

    # Session delete drops anything still queued.
    await runtime.prompt(session.id, "another", queue=True)
    assert runtime.queue_len(session.id) == 1
    await runtime.delete_session(session.id)
    assert runtime.queue_len(session.id) == 0
    await runtime.stop()


async def test_priority_prompt_jumps_to_the_head(tmp_path):
    provider = EchoProvider(delay=0.02, chunk_size=1)
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("priority")

    await runtime.prompt(session.id, "hold the turn open " * 6)
    first = await runtime.prompt(session.id, "A", queue=True)
    second = await runtime.prompt(session.id, "B", queue=True)
    urgent = await runtime.prompt(session.id, "C", queue=True, priority=True)

    assert first["position"] == 1 and second["position"] == 2
    assert urgent["position"] == 1  # 插队
    assert [item["text"] for item in runtime.queue_items(session.id)] == ["C", "A", "B"]
    assert [item["position"] for item in runtime.queue_items(session.id)] == [1, 2, 3]

    await wait_drained(runtime, session.id)
    tail = submissions(provider)[-3:]
    assert tail == ["C", "A", "B"]
    await runtime.stop()


async def test_promote_moves_to_head_and_emits_reordered(tmp_path):
    provider = EchoProvider(delay=0.02, chunk_size=1)
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("promote")

    await runtime.prompt(session.id, "hold the turn open " * 6)
    a = await runtime.prompt(session.id, "A", queue=True)
    b = await runtime.prompt(session.id, "B", queue=True)

    result = await runtime.promote_queue_item(session.id, b["queue_id"])
    assert result == {
        "ok": True,
        "queue_id": b["queue_id"],
        "position": 1,
        "items": [b["queue_id"], a["queue_id"]],
    }
    events = await runtime.replay(0)
    reordered = [event_data(e) for e in events if event_type(e) == "queue.reordered"]
    assert reordered[-1] == {
        "items": [b["queue_id"], a["queue_id"]],
        "reason": "promote",
    }

    await wait_drained(runtime, session.id)
    assert submissions(provider)[-2:] == ["B", "A"]
    # Already out of the queue → None (the route maps it to 404).
    assert await runtime.promote_queue_item(session.id, a["queue_id"]) is None
    await runtime.stop()


async def test_promote_the_last_item_is_stable(tmp_path):
    provider = EchoProvider(delay=0.02, chunk_size=1)
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("stable")

    await runtime.prompt(session.id, "hold the turn open " * 6)
    a = await runtime.prompt(session.id, "A", queue=True)
    b = await runtime.prompt(session.id, "B", queue=True)
    c = await runtime.prompt(session.id, "C", queue=True)

    result = await runtime.promote_queue_item(session.id, c["queue_id"])
    assert result is not None
    assert result["items"] == [c["queue_id"], a["queue_id"], b["queue_id"]]
    assert await runtime.promote_queue_item(session.id, "q_missing") is None
    await runtime.abort(session.id)
    await runtime.stop()
