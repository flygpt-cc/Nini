"""Contract §36 / design v1.5 phase 1c: break, the priority segment, idle steer.

What is pinned here (§10 of the design):

* a break persists its message *before* anything else, so neither exit (200 =
  the old turn retired inside the abort wait, 202 = it did not) can lose it;
* a 200 starts the new turn inside the `_aborting` window and `turn.broken`
  always precedes that turn's `turn.started`;
* a 202 leaves the break item at queue index 0, steers settled by the same
  break follow at 2..k+1, `turn.broken.position` is a real `1` and
  `queue.reordered{reason:"steer_promoted"}` is published exactly once;
* a turn that swallows cancellation for the whole retire deadline gets its
  terminal events (`turn.finished` + `turn.break_failed{turn_stuck}`) *without*
  the queue head being popped and *without* `force_idle` becoming able to kill
  a live turn — and still drains as soon as it retires by itself;
* the ①→③ window (T525): the break row is persisted *before* the abort, so the
  turn being broken can still reach one more step boundary. That turn must not
  read the row (`data.break_of` names it), or the sentence is answered by the
  old turn *and* by the break turn — while still being delivered exactly once
  by the turn that owns it;
* `delivery:"steer"` on an idle session is an ordinary turn (`delivered:"turn"`,
  no `steer_of`), and the TOCTOU case (the turn retires while the row is being
  written) is promoted to `queued{reason:"no_boundary"}` with a real
  `turn.steer_dropped`.
"""

from __future__ import annotations

import asyncio
import contextlib
from typing import Any

import nini_core.runtime as runtime_mod
import pytest
from core_helpers import event_data, event_seq, event_type, wait_until
from nini_core import SqliteRuntime, call, text_turn, tool_turn
from nini_core.errors import SessionBusy

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}


class GatedProvider:
    """Scripted provider; a turn may wait for the test before streaming.

    ``{"events": [...], "wait": asyncio.Event | None}`` per turn. ``entered`` is
    set as soon as a stream starts, which is the deterministic "the turn is
    streaming *now*" moment a break/steer is submitted into.
    """

    name = "gated"

    def __init__(self, turns: list[dict[str, Any]]) -> None:
        self._turns = list(turns)
        self.calls: list[list[dict[str, Any]]] = []
        self.entered = asyncio.Event()

    async def stream(self, messages, tools=None, *, model=None):  # noqa: ANN001
        self.calls.append(list(messages))
        turn = self._turns.pop(0)
        self.entered.set()
        wait = turn.get("wait")
        if wait is not None:
            await wait.wait()
        for event in turn["events"]:
            yield event


class SwallowingProvider:
    """A stream that ignores cancellation until the test releases it.

    Design §10 "break 卡死": the turn stays alive through both cancels, so the
    retire watch has to give up and publish the terminal events itself; once
    ``release`` is set the turn returns normally and must drain the queue.
    """

    name = "swallow"

    def __init__(self) -> None:
        self.calls = 0
        self.entered = asyncio.Event()
        self.release = asyncio.Event()
        self.cancelled = 0

    async def stream(self, messages, tools=None, *, model=None):  # noqa: ANN001
        self.calls += 1
        self.entered.set()
        while not self.release.is_set():
            try:
                await asyncio.wait_for(self.release.wait(), timeout=0.01)
            except TimeoutError:
                continue
            except asyncio.CancelledError:  # swallowed on purpose (§10)
                self.cancelled += 1
                continue
        for event in text_turn("answered after the break"):
            yield event


async def make_runtime(tmp_path, provider):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        auto_allow=AUTO_ALL,
    )
    await runtime.start()
    return runtime


def events_of(events, name):
    return [item for item in events if event_type(item) == name]


def data_of(events, name):
    return [event_data(item) for item in events_of(events, name)]


# ---------------------------------------------------------------------------
# §10 "break 202 不丢消息"
# ---------------------------------------------------------------------------


async def test_break_200_starts_the_new_turn_and_keeps_its_message(tmp_path):
    gate = asyncio.Event()
    provider = GatedProvider(
        [
            {"events": text_turn("old answer"), "wait": gate},
            {"events": text_turn("break answer")},
        ]
    )
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("break-200")
    first = await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    # Exit A: the real `agent.abort` cancels the turn and it retires inside the
    # wait, so `task.done()` is True when `_break_turn` samples it.
    result = await runtime.prompt(session.id, "停一下，换个方向", delivery="break")

    assert result["aborted"] is True
    assert result["queued_next"] is False
    assert result["kept_partial"] is True
    message_id = result["message_id"]
    # ①: the message exists whatever the exit — check it before anything else.
    row = await runtime.store.get_message(message_id)
    assert row is not None and row["role"] == "user" and row["content"] == "停一下，换个方向"

    await wait_until(lambda: len(provider.calls) == 2, timeout=10)
    events = await runtime.replay(0)
    broken = events_of(events, "turn.broken")
    assert [event_data(item)["queued_next"] for item in broken] == [False]
    started = data_of(events, "turn.started")
    # The old turn and the break turn; the break never occupies the queue.
    assert [item["message_id"] for item in started] == [first, message_id]
    assert runtime.queue_len(session.id) == 0
    # `turn.broken` is always published before *this* break's `turn.started`.
    assert event_seq(broken[-1]) < event_seq(events_of(events, "turn.started")[-1])
    await runtime.stop()


async def test_break_202_keeps_the_message_until_the_old_turn_retires(tmp_path):
    gate = asyncio.Event()
    provider = GatedProvider(
        [
            {"events": text_turn("old answer"), "wait": gate},
            {"events": text_turn("break answer")},
        ]
    )
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("break-202")
    first = await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    async def never_retires(session_id, *, wait=True, timeout=10.0):  # noqa: ANN001
        # The old turn does not retire inside the abort wait (a slow `finally`).
        return False

    runtime.agent.abort = never_retires

    result = await runtime.prompt(session.id, "停一下，换个方向", delivery="break")

    assert result["aborted"] is True
    assert result["queued_next"] is True
    assert result["turn_id"] is None
    message_id = result["message_id"]
    # ①: persisted, hence not lost even though no turn reads it yet.
    assert (await runtime.store.get_message(message_id)) is not None

    # 202 is only true once the head is laid out: queue id + position already
    # published, and nothing this break did has started a turn.
    events = await runtime.replay(0)
    broken = data_of(events, "turn.broken")[-1]
    waiting = runtime._prompt_queues[session.id]
    assert waiting[0]["message_id"] == message_id
    assert broken["queued_next"] is True
    assert broken["position"] == 1
    assert broken["queue_id"] == waiting[0]["queue_id"]
    assert [item["message_id"] for item in data_of(events, "turn.started")] == [first]
    # No `prompt.queued` for a pre-persisted break item (§28.1 would lie).
    assert data_of(events, "prompt.queued") == []

    gate.set()
    await wait_until(lambda: len(provider.calls) == 2, timeout=10)
    events = await runtime.replay(0)
    dequeued = data_of(events, "prompt.dequeued")
    assert dequeued[-1]["message_id"] == message_id
    assert dequeued[-1]["position"] == 1
    assert data_of(events, "turn.started")[-1]["message_id"] == message_id
    await runtime.stop()


# ---------------------------------------------------------------------------
# §10 "break 202 的队列顺序"
# ---------------------------------------------------------------------------


async def test_break_202_keeps_steers_behind_the_break_item(tmp_path):
    gate = asyncio.Event()
    provider = GatedProvider(
        [
            {"events": text_turn("old answer"), "wait": gate},
            {"events": text_turn("break answer")},
            {"events": text_turn("steer one")},
            {"events": text_turn("steer two")},
            {"events": text_turn("old queued")},
        ]
    )
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("break-order")
    first = await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    # Two steers accepted while the turn runs in its `tools` phase (§4.2's
    # second write point; no timer is armed there, so they stay `pending`).
    runtime.agent._phase[session.id] = "tools"
    steer_one = await runtime.agent.submit_steer(session.id, "顺便看下 A")
    steer_two = await runtime.agent.submit_steer(session.id, "顺便看下 B")
    assert steer_one["delivered"] == steer_two["delivered"] == "steer"

    # One prompt that was already waiting behind the turn.
    await runtime.prompt(session.id, "old queued", queue=True)

    async def never_retires(session_id, *, wait=True, timeout=10.0):  # noqa: ANN001
        return False

    runtime.agent.abort = never_retires

    result = await runtime.prompt(session.id, "停一下", delivery="break")
    assert result["queued_next"] is True

    # §4.3 rule 5: `[break] + [steer_1, steer_2] + [old queue]`, in one shot.
    waiting = runtime._prompt_queues[session.id]
    assert [item["text"] for item in waiting] == [
        "停一下",
        "顺便看下 A",
        "顺便看下 B",
        "old queued",
    ]
    assert waiting[0]["message_id"] == result["message_id"]

    events = await runtime.replay(0)
    broken = data_of(events, "turn.broken")[-1]
    assert broken["position"] == 1
    assert broken["queue_id"] == waiting[0]["queue_id"]
    dropped = data_of(events, "turn.steer_dropped")
    assert [
        (item["message_id"], item["position"], item["outcome"], item["reason"]) for item in dropped
    ] == [
        (steer_one["message_id"], 2, "queued", "aborted"),
        (steer_two["message_id"], 3, "queued", "aborted"),
    ]
    reordered = data_of(events, "queue.reordered")
    assert len(reordered) == 1
    assert reordered[0]["reason"] == "steer_promoted"
    assert reordered[0]["items"] == [item["queue_id"] for item in waiting]

    # The old turn retires, then the queue runs in exactly that order. The
    # old turn's own end-of-turn settlement must not re-announce the steers.
    gate.set()
    await wait_until(lambda: len(provider.calls) == 5, timeout=10)
    events = await runtime.replay(0)
    assert [item["message_id"] for item in data_of(events, "turn.started")] == [
        first,
        result["message_id"],
        steer_one["message_id"],
        steer_two["message_id"],
        _last_user_message(events),
    ]
    assert len(data_of(events, "turn.steer_dropped")) == 2
    await runtime.stop()


def _last_user_message(events) -> str | None:
    """The `message_id` of the last `prompt.dequeued` (the tail of the queue)."""

    dequeued = data_of(events, "prompt.dequeued")
    return dequeued[-1]["message_id"] if dequeued else None


# ---------------------------------------------------------------------------
# §6.5.3 ①→③ 窗口：break 落库了，旧回合还没被拦下
# ---------------------------------------------------------------------------

BREAK_TEXT = "停一下，换个方向"


def _wire_text(messages: list[dict[str, Any]]) -> str:
    """Every content string of one provider request, flattened."""

    parts: list[str] = []
    for message in messages:
        content = message.get("content")
        if isinstance(content, list):
            parts.extend(str(item.get("text") or "") for item in content if isinstance(item, dict))
        else:
            parts.append(str(content or ""))
    return "\n".join(parts)


def _requests_mentioning(provider: GatedProvider, needle: str) -> list[int]:
    """Indexes of the provider requests whose wire mentions *needle*."""

    return [
        index for index, messages in enumerate(provider.calls) if needle in _wire_text(messages)
    ]


async def test_break_row_is_not_read_by_the_turn_it_breaks(tmp_path):
    """Exit B: the old turn keeps running, so its next step must not read the row.

    The window is §6.5.3 ①→③: the break row is persisted while the old turn is
    still alive, and the abort did not retire it inside the wait (202). One step
    boundary later the old turn rebuilds its transcript — if the row is in it,
    the old turn answers a sentence the queued break turn answers again (T525:
    "同一句被两个回合各答一遍").
    """

    gate = asyncio.Event()
    provider = GatedProvider(
        [
            {
                "events": tool_turn(
                    call("write", {"path": "a.txt", "content": "x"}), text="working"
                ),
                "wait": gate,
            },
            {"events": text_turn("旧回合不该读到这句话")},
            {"events": text_turn("break answer")},
        ]
    )
    runtime = await make_runtime(tmp_path, provider)
    try:
        session = await runtime.create_session("break-window-202")
        first = await runtime.prompt(session.id, "start")
        await provider.entered.wait()

        async def never_retires(session_id, *, wait=True, timeout=10.0):  # noqa: ANN001
            # The old turn did not retire inside the abort wait (a long tool/stream).
            return False

        runtime.agent.abort = never_retires

        result = await runtime.prompt(session.id, BREAK_TEXT, delivery="break")
        assert result["aborted"] is True
        assert result["queued_next"] is True

        # The old turn resumes, crosses its step boundary (the tool result is in)
        # and only then retires; the queue then runs the break turn.
        gate.set()
        await wait_until(lambda: len(provider.calls) == 3, timeout=10)
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)

        # Exactly one turn read the sentence: the break turn (request 2). The turn
        # the break was cancelling (request 1) must not carry it into its wire.
        assert _requests_mentioning(provider, BREAK_TEXT) == [2]
        # The row is still delivered once, as the break turn's opening message.
        events = await runtime.replay(0)
        assert [item["message_id"] for item in data_of(events, "turn.started")] == [
            first,
            result["message_id"],
        ]
    finally:
        await runtime.stop()


async def test_break_row_landing_while_the_turn_finishes_is_answered_once(tmp_path):
    """The narrowest window, at ① itself: the row lands while the turn is alive
    and the turn retires before ② samples the live task (break then degenerates
    to an ordinary turn — `aborted:false`).

    The interleaving is pinned at the one real suspension point of ① (the insert
    itself, unit-level timing control): the old turn is released right after the
    row is written, completes its step and retires before `_break_turn` re-reads
    the task. Before the fix the old turn read the row at its step boundary and
    answered it, and the new turn answered the very same row again.
    """

    gate = asyncio.Event()
    provider = GatedProvider(
        [
            {
                "events": tool_turn(
                    call("write", {"path": "b.txt", "content": "y"}), text="working"
                ),
                "wait": gate,
            },
            {"events": text_turn("旧回合答了这句话")},
            {"events": text_turn("break answer")},
        ]
    )
    runtime = await make_runtime(tmp_path, provider)
    try:
        session = await runtime.create_session("break-window-insert")
        first = await runtime.prompt(session.id, "start")
        await provider.entered.wait()

        real_insert = runtime._insert_user_message

        async def insert_then_release(*args, **kwargs):  # noqa: ANN002, ANN003
            message = await real_insert(*args, **kwargs)
            if args[1] == BREAK_TEXT:
                # ① has written the row; let the old turn reach its next loop top
                # and finish before ② samples the live task.
                gate.set()
                await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)
            return message

        runtime._insert_user_message = insert_then_release

        result = await runtime.prompt(session.id, BREAK_TEXT, delivery="break")
        assert result["aborted"] is False
        assert result["queued_next"] is False

        await wait_until(lambda: len(provider.calls) == 3, timeout=10)
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)

        assert _requests_mentioning(provider, BREAK_TEXT) == [2]
        events = await runtime.replay(0)
        assert [item["message_id"] for item in data_of(events, "turn.started")] == [
            first,
            result["message_id"],
        ]
    finally:
        await runtime.stop()


# ---------------------------------------------------------------------------
# §10 "break 卡死有出口"
# ---------------------------------------------------------------------------


async def test_break_of_a_turn_that_swallows_cancel_still_exits(tmp_path, monkeypatch):
    # Shrink the deadlines: the test must not wait 60 s for the same code path.
    monkeypatch.setattr(runtime_mod, "BREAK_ABORT_WAIT_S", 0.05)
    monkeypatch.setattr(runtime_mod, "BREAK_RETIRE_DEADLINE_S", 0.15)

    provider = SwallowingProvider()
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("break-stuck")
    first = await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    # The abort does not take on this turn at all: it swallows cancellation, so
    # the retire watch's deadline is what has to produce the terminal events.
    async def no_abort(session_id, *, wait=True, timeout=10.0):  # noqa: ANN001
        return False

    runtime.agent.abort = no_abort

    result = await runtime.prompt(session.id, "停下", delivery="break")
    assert result["queued_next"] is True

    # The retire watch gives up after its (shrunk) deadline and brackets the turn.
    events = await runtime.replay(0)
    while not data_of(events, "turn.break_failed"):
        await asyncio.sleep(0.01)
        events = await runtime.replay(0)

    failed = data_of(events, "turn.break_failed")[-1]
    assert failed["reason"] == "turn_stuck"
    assert failed["message_id"] == result["message_id"]
    assert failed["retired_after_s"] == pytest.approx(0.15)
    # The orphan `turn.started` is bracketed exactly once, and before the failure.
    finished = [
        item
        for item in events_of(events, "turn.finished")
        if event_data(item)["message_id"] == first
    ]
    assert len(finished) == 1
    assert event_seq(finished[0]) < event_seq(events_of(events, "turn.break_failed")[-1])

    # The head is still index 0 and still the break message — nothing popped it.
    waiting = runtime._prompt_queues[session.id]
    assert waiting[0]["message_id"] == result["message_id"]
    assert runtime.queue_len(session.id) == 1
    # `force_idle` must keep refusing: the task is alive, only a restart is an out.
    with pytest.raises(SessionBusy):
        await runtime.force_idle(session.id)

    # It retires by itself → the done-hook drains within one loop turn.
    provider.release.set()
    await wait_until(lambda: len(runtime._prompt_queues.get(session.id) or []) == 0, timeout=10)
    await wait_until(lambda: provider.calls == 2, timeout=10)
    events = await runtime.replay(0)
    assert data_of(events, "turn.started")[-1]["message_id"] == result["message_id"]
    # Still exactly one terminal event for the old turn: the task's own
    # `finally` finds `turn["finished"]` already set.
    finished = [
        item
        for item in events_of(events, "turn.finished")
        if event_data(item)["message_id"] == first
    ]
    assert len(finished) == 1
    await runtime.stop()


# ---------------------------------------------------------------------------
# §10 "idle 上的 steer 不悬空"
# ---------------------------------------------------------------------------


async def test_steer_on_idle_is_an_ordinary_turn(tmp_path):
    provider = GatedProvider([{"events": text_turn("hello")}])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-idle")

    starts: list[str] = []
    real_start = runtime.agent.start

    def counting_start(session_id, **kwargs):  # noqa: ANN001
        starts.append(session_id)
        return real_start(session_id, **kwargs)

    runtime.agent.start = counting_start

    result = await runtime.prompt(session.id, "普通提问", delivery="steer")

    assert result["delivered"] == "turn"
    assert result["turn_id"] == result["message_id"]
    assert "delivery_state" not in result
    assert len(starts) == 1
    await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)
    row = await runtime.store.get_message(result["message_id"])
    # §4.1 v1.4: no steer metadata at all on the ordinary-turn path.
    assert "steer_of" not in row["data"]
    assert "steer_state" not in row["data"]
    events = await runtime.replay(0)
    assert data_of(events, "turn.steer_dropped") == []
    assert len(provider.calls) == 1
    await runtime.stop()


async def test_steer_whose_turn_retires_mid_write_is_queued_not_dangling(tmp_path):
    gate = asyncio.Event()
    provider = GatedProvider(
        [
            {"events": text_turn("old answer"), "wait": gate},
            {"events": text_turn("delivered after all")},
        ]
    )
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-toctou")
    first = await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    real_insert = runtime.agent._insert_user_message

    async def insert_then_retire(*args, **kwargs):  # noqa: ANN002, ANN003
        message = await real_insert(*args, **kwargs)
        task = runtime.agent.current_turn_task(session.id)
        task.cancel()
        # Let the cancellation land so `submit_steer`'s re-check sees `done()`.
        with contextlib.suppress(BaseException):
            await task
        return message

    runtime.agent._insert_user_message = insert_then_retire

    result = await runtime.prompt(session.id, "还在吗", delivery="steer")

    assert result["delivered"] == "steer"
    assert result["delivery_state"] == "accepted"
    message_id = result["message_id"]
    # §4.3 rule 6: never left `pending`; promoted in the same call.
    assert runtime.agent.steer_states(session.id)[message_id] == "queued"
    events = await runtime.replay(0)
    dropped = data_of(events, "turn.steer_dropped")
    assert [(item["message_id"], item["reason"], item["outcome"]) for item in dropped] == [
        (message_id, "no_boundary", "queued")
    ]
    assert dropped[0]["position"] == 1

    # N2: that promotion is the only one no done-hook sees, so it drains itself.
    await wait_until(lambda: len(provider.calls) == 2, timeout=10)
    events = await runtime.replay(0)
    dequeued = data_of(events, "prompt.dequeued")
    assert dequeued[-1]["message_id"] == message_id
    started = data_of(events, "turn.started")
    assert started[-1]["message_id"] == message_id
    assert started[0]["message_id"] == first
    row = await runtime.store.get_message(message_id)
    # Delivered as a plain user message of the next turn: marks are gone.
    assert "steer_of" not in row["data"]
    assert "steer_state" not in row["data"]
    await runtime.stop()
