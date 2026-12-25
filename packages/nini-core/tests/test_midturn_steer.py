"""Contract §36 / design v1.5 phase 1a: mid-turn delivery (`steer`) in core.

What is pinned here (the agent half of the feature — the `delivery` parameter
and the queue layout belong to the runtime, phase 1c/2):

* accepting a steer while a turn runs persists a user row with
  ``data.steer_of`` + ``data.steer_state="pending"`` and answers
  ``delivered:"steer"``;
* a steer on an idle session is an *ordinary* turn (``delivered:"turn"``, no
  ``steer_of`` at all) — the dangling ``steer_of=None`` shape cannot exist;
* the TOCTOU window (turn retires while the row is being written) promotes the
  message to ``queued{reason:"no_boundary"}`` in the same call;
* the loop top injects ``pending -> inflight`` exactly once, the rebuilt wire
  carries the steer from that step on, and ``turn.steered`` is published only
  after the provider confirms (first delta / normal ``Done``), which is what
  makes ``consumed`` irreversible;
* ``pending`` / ``queued`` / ``discarded`` rows are invisible to the model,
  ``inflight`` / ``consumed`` are visible;
* a ``streaming`` steer that sees no boundary within the limit is queued with
  ``reason:"timeout"``;
* a turn never ends with an unsettled steer: the end-of-turn settlement is
  ``queued`` (``no_boundary`` / ``aborted`` / ``failed``), never ``discarded``
  — ``discarded`` is reserved for withdrawal / session deletion.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from core_helpers import event_data, event_type, wait_for_event, wait_until
from nini_core import SqliteRuntime, call, text_turn, tool_turn
from nini_core.agent import DEFAULT_STEER_BOUNDARY_TIMEOUT_S, resolve_steer_timeout

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}


class GatedProvider:
    """Scripted provider whose streams can wait for the test before emitting.

    Each scripted turn is ``{"events": [...], "wait": <asyncio.Event> | None}``:
    the stream records the request, sets ``entered`` and then (optionally) waits.
    That gives a test a deterministic "the turn is streaming *now*" moment to
    submit a steer into.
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


async def make_runtime(tmp_path, provider):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        auto_allow=AUTO_ALL,
    )
    await runtime.start()
    return runtime


async def wait_idle(runtime, session_id, timeout: float = 10.0):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


def steer_events(events, name="turn.steered"):
    return [event_data(item) for item in events if event_type(item) == name]


# ---------------------------------------------------------------------------
# acceptance
# ---------------------------------------------------------------------------


async def test_steer_accepted_while_turn_runs(tmp_path):
    gate = asyncio.Event()
    provider = GatedProvider([{"events": text_turn("answer"), "wait": gate}])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-accept")
    await runtime.prompt(session.id, "start")

    await provider.entered.wait()
    agent = runtime.agent
    # Design §4.2: the phase and the step are readable while streaming, and the
    # live task handle exists (it is the only retire signal).
    assert agent.turn_phase(session.id) == "streaming"
    assert agent.current_step(session.id) == 1
    assert agent.current_turn_task(session.id) is not None
    assert agent.running_info(session.id)["phase"] == "streaming"

    accepted = await agent.submit_steer(session.id, "先去改 README")

    assert accepted["delivered"] == "steer"
    assert accepted["delivery_state"] == "pending"
    assert accepted["message_id"]

    # Contract §36.2 / §36.5: the receipt's `turn_id` and the row's `steer_of`
    # are the **opening user message id** (`msg_…`), not the live turn id
    # (`turn_…`). The transcript folds a steer under its turn by that message
    # id and both clients mount the chip on `steer_of`; a turn id matches no
    # message row, so the steered message was invisible on screen.
    rows = await runtime.store.list_messages(session.id, limit=50)
    opener = next(row for row in rows if row["role"] == "user")
    assert accepted["turn_id"] == opener["id"]
    assert accepted["turn_id"].startswith("msg_")
    assert accepted["turn_id"] != agent.running_info(session.id)["turn_id"]

    row = await runtime.store.get_message(accepted["message_id"])
    assert row["role"] == "user"
    assert row["content"] == "先去改 README"
    assert row["data"]["steer_of"] == opener["id"]
    assert row["data"]["steer_state"] == "pending"
    assert row["data"]["step"] == 1
    # It looks like a normal user message in history (text + parts).
    parts = await runtime.store.list_parts(accepted["message_id"])
    assert [part["type"] for part in parts] == ["text"]
    assert agent.steer_states(session.id) == {accepted["message_id"]: "pending"}

    gate.set()
    await wait_idle(runtime, session.id)
    await runtime.stop()


async def test_steer_on_idle_session_starts_normal_turn(tmp_path):
    provider = GatedProvider([{"events": text_turn("hello")}])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-idle")
    assert runtime.agent.current_turn_task(session.id) is None

    result = await runtime.agent.submit_steer(session.id, "普通提问")

    assert result["delivered"] == "turn"
    assert result["turn_id"] == result["message_id"]
    await wait_idle(runtime, session.id)

    row = await runtime.store.get_message(result["message_id"])
    # Design §4.1 / P1-3: the ordinary-turn path writes no steer metadata at
    # all, so the wire history and the transcript are untouched by this feature.
    assert "steer_of" not in row["data"]
    assert "steer_state" not in row["data"]
    events = await runtime.replay(0)
    assert steer_events(events) == []
    assert steer_events(events, "turn.steer_dropped") == []
    finished = [event_data(item) for item in events if event_type(item) == "turn.finished"][-1]
    assert finished["reason"] == "completed"
    assert finished["steers"] == 0
    await runtime.stop()


async def test_steer_races_turn_end_and_is_promoted_to_queue(tmp_path, monkeypatch):
    gate = asyncio.Event()
    provider = GatedProvider([{"events": text_turn("answer"), "wait": gate}])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-toctou")
    await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    agent = runtime.agent
    original = agent._insert_user_message
    inserted = asyncio.Event()
    release = asyncio.Event()

    async def slow_insert(*args, **kwargs):
        row = await original(*args, **kwargs)
        inserted.set()
        await release.wait()  # the turn ends *between* the write and the recheck
        return row

    monkeypatch.setattr(agent, "_insert_user_message", slow_insert)
    steer = asyncio.create_task(agent.submit_steer(session.id, "插一句话"))
    await inserted.wait()
    await agent.abort(session.id)  # the turn retires here (§4.3 rule 6)
    release.set()
    result = await steer

    assert result["delivered"] == "steer"
    assert result["delivery_state"] == "queued"
    row = await runtime.store.get_message(result["message_id"])
    assert row["data"]["steer_state"] == "queued"

    events = await runtime.replay(0)
    dropped = steer_events(events, "turn.steer_dropped")
    assert [(item["message_id"], item["reason"], item["outcome"]) for item in dropped] == [
        (result["message_id"], "no_boundary", "queued")
    ]
    # It was never injected, so it may never be announced as injected.
    assert steer_events(events) == []
    await wait_idle(runtime, session.id)
    await runtime.stop()


# ---------------------------------------------------------------------------
# boundary injection
# ---------------------------------------------------------------------------


async def test_steer_injected_at_next_step_boundary_and_confirmed(tmp_path):
    gate = asyncio.Event()
    provider = GatedProvider(
        [
            # step 1: text + a tool call (so a next model request is guaranteed)
            {
                "events": tool_turn(call("bash", {"command": "echo hi"}), text="working"),
                "wait": gate,
            },
            {"events": text_turn("done")},
        ]
    )
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-inject")
    await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    # Accepted while step 1 streams: `auto` postpones the decision to the next
    # boundary (§4.1), so it is `pending` and not on the wire yet.
    accepted = await runtime.agent.submit_steer(session.id, "顺便看一下日志")
    assert runtime.agent.steer_states(session.id) == {accepted["message_id"]: "pending"}

    gate.set()
    await wait_idle(runtime, session.id)

    # Step 1 must not have carried it; step 2 must.
    first_request = provider.calls[0]
    second_request = provider.calls[1]
    assert all(message.get("content") != "顺便看一下日志" for message in first_request)
    assert second_request[-1]["role"] == "user"
    assert second_request[-1]["content"] == "顺便看一下日志"

    assert runtime.agent.steer_states(session.id) == {accepted["message_id"]: "consumed"}
    row = await runtime.store.get_message(accepted["message_id"])
    assert row["data"]["steer_state"] == "consumed"

    events = await runtime.replay(0)
    steered = steer_events(events)
    assert len(steered) == 1
    assert steered[0]["message_id"] == accepted["message_id"]
    assert steered[0]["turn_id"] == accepted["turn_id"]
    # §36.5: the event's `turn_id` is the opening user message id (`msg_…`),
    # the same anchor the row's `steer_of` and the receipt carry.
    first_user = next(
        row
        for row in await runtime.store.list_messages(session.id, limit=50)
        if row["role"] == "user"
    )
    assert first_user["id"].startswith("msg_")
    assert steered[0]["turn_id"] == first_user["id"]
    row_data = (await runtime.store.get_message(accepted["message_id"]))["data"]
    assert row_data["steer_of"] == first_user["id"]
    # §6.3: submitted at step 1, read by the model at step 2.
    assert steered[0]["step"] == 2
    assert steered[0]["submitted_step"] == 1
    assert steered[0]["requested_at"]

    finished = [event_data(item) for item in events if event_type(item) == "turn.finished"][-1]
    assert finished["steers"] == 1
    assert finished["steers_evicted"] == 0
    await runtime.stop()


async def test_pending_steer_hidden_until_inflight(tmp_path):
    provider = GatedProvider([{"events": text_turn("unused")}])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-visibility")
    agent = runtime.agent

    await agent._insert_user_message(session.id, "原始问题", [], "msg_opening")
    await agent._insert_user_message(
        session.id,
        "插话内容",
        [],
        "msg_steer",
        extra_data={"steer_of": "turn_x", "step": 1, "steer_state": "pending"},
    )
    agent._steer_boxes[session.id] = [
        {
            "id": "msg_steer",
            "steer_of": "turn_x",
            "state": "pending",
            "turn_task": None,
            "submitted_step": 1,
            "requested_at": "2026-12-07T00:00:00+00:00",
            "timer": None,
        }
    ]

    def user_texts(wire):
        return [message["content"] for message in wire if message["role"] == "user"]

    wire, _ = await agent._transcript(session.id)
    assert "原始问题" in user_texts(wire)
    assert "插话内容" not in user_texts(wire)

    # The loop top takes it: `pending -> inflight` happens *before* the
    # transcript is rebuilt, so this very step's wire carries it.
    taken = await agent._take_steers(session.id, "turn_x")
    assert [item["id"] for item in taken] == ["msg_steer"]
    row = await runtime.store.get_message("msg_steer")
    assert row["data"]["steer_state"] == "inflight"
    wire, _ = await agent._transcript(session.id)
    assert "插话内容" in user_texts(wire)

    # Promoted to the next turn instead: the row leaves the wire again, so the
    # chip ("已转排队") and the model can never disagree (§5.2).
    await agent._settle_steers(session.id, "queued", "no_boundary")
    wire, _ = await agent._transcript(session.id)
    assert "插话内容" not in user_texts(wire)
    await runtime.stop()


# ---------------------------------------------------------------------------
# the two non-consumed endings
# ---------------------------------------------------------------------------


async def test_pending_steer_times_out_to_queue(tmp_path):
    gate = asyncio.Event()  # never released until after the assertions
    provider = GatedProvider([{"events": text_turn("answer"), "wait": gate}])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-timeout")
    runtime.agent.steer_timeout = 0.05  # the limit is injectable; default is 90 s
    await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    accepted = await runtime.agent.submit_steer(session.id, "还在等边界")
    events = await wait_for_event(runtime, "turn.steer_dropped", timeout=10)
    dropped = steer_events(events, "turn.steer_dropped")[-1]

    assert dropped["message_id"] == accepted["message_id"]
    assert dropped["reason"] == "timeout"
    assert dropped["outcome"] == "queued"
    assert runtime.agent.steer_states(session.id) == {accepted["message_id"]: "queued"}
    row = await runtime.store.get_message(accepted["message_id"])
    assert row["data"]["steer_state"] == "queued"
    assert steer_events(events) == []

    gate.set()
    await wait_idle(runtime, session.id)
    await runtime.stop()


async def test_unconsumed_steer_at_turn_end_is_queued_not_discarded(tmp_path):
    gate = asyncio.Event()
    # A text-only step: no tool calls, so there is no next boundary for the
    # steer that arrived while it streamed. Phase 1c delivers it as the *next*
    # turn (§4.3 rule 5), so the provider is scripted with a second turn.
    provider = GatedProvider(
        [{"events": text_turn("answer"), "wait": gate}, {"events": text_turn("later")}]
    )
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-no-boundary")
    await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    accepted = await runtime.agent.submit_steer(session.id, "太晚了")
    gate.set()
    # The promotion happens at turn end; the drain then delivers it (§6.1 N2).
    await wait_until(lambda: len(provider.calls) == 2, timeout=10)

    # The state machine settled it once (`queued`), never `discarded`.
    assert runtime.agent.steer_states(session.id) == {accepted["message_id"]: "queued"}
    events = await runtime.replay(0)
    dropped = steer_events(events, "turn.steer_dropped")
    assert [(item["message_id"], item["reason"], item["outcome"]) for item in dropped] == [
        (accepted["message_id"], "no_boundary", "queued")
    ]
    assert steer_events(events) == []
    # Design §6.4 rule 3: the promoted row is reused, not inserted twice — the
    # queued turn starts on the very same message id.
    started = [event_data(item) for item in events if event_type(item) == "turn.started"]
    assert started[-1]["message_id"] == accepted["message_id"]
    histories = [
        message
        for message in await runtime.store.list_messages(session.id)
        if message["role"] == "user"
    ]
    assert [message["content"] for message in histories] == ["start", "太晚了"]
    row = await runtime.store.get_message(accepted["message_id"])
    # Delivered as a plain user message: the steer bookkeeping is gone.
    assert "steer_of" not in row["data"]
    assert "steer_state" not in row["data"]
    await runtime.stop()


async def test_steer_discarded_only_on_withdrawal(tmp_path):
    gate = asyncio.Event()
    provider = GatedProvider([{"events": text_turn("answer"), "wait": gate}])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-withdraw")
    await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    accepted = await runtime.agent.submit_steer(session.id, "算了")
    withdrawn = await runtime.agent._settle_steers(session.id, "discarded", "user")

    assert [item["id"] for item in withdrawn] == [accepted["message_id"]]
    assert runtime.agent.steer_states(session.id) == {accepted["message_id"]: "discarded"}
    row = await runtime.store.get_message(accepted["message_id"])
    assert row["data"]["steer_state"] == "discarded"

    gate.set()
    await wait_idle(runtime, session.id)
    events = await runtime.replay(0)
    dropped = [
        item
        for item in steer_events(events, "turn.steer_dropped")
        if item["message_id"] == accepted["message_id"]
    ]
    # Exactly one drop event: the terminal state is never migrated again by the
    # end-of-turn settlement, and nothing was ever announced as injected.
    assert [(item["reason"], item["outcome"]) for item in dropped] == [("user", "discarded")]
    assert steer_events(events) == []
    assert runtime.agent.steer_states(session.id) == {accepted["message_id"]: "discarded"}
    await runtime.stop()


async def test_steer_timeout_env_is_clamped():
    assert DEFAULT_STEER_BOUNDARY_TIMEOUT_S == 90.0
    assert resolve_steer_timeout({}) == 90.0
    assert resolve_steer_timeout({"NINI_STEER_BOUNDARY_TIMEOUT_S": "45"}) == 45.0
    # A typo keeps the default; the clamp is [10, 600] (design §4.3).
    assert resolve_steer_timeout({"NINI_STEER_BOUNDARY_TIMEOUT_S": "nope"}) == 90.0
    assert resolve_steer_timeout({"NINI_STEER_BOUNDARY_TIMEOUT_S": "1"}) == 10.0
    assert resolve_steer_timeout({"NINI_STEER_BOUNDARY_TIMEOUT_S": "9000"}) == 600.0


# ---------------------------------------------------------------------------
# T716: an abort must not swallow an accepted steer
# ---------------------------------------------------------------------------


async def wait_drained(runtime, session_id, timeout: float = 10.0):
    """Queue empty *and* no turn running *and* no dequeue in progress."""

    await wait_until(
        lambda: (
            not runtime.agent.is_running(session_id)
            and runtime.queue_len(session_id) == 0
            and session_id not in runtime._draining
        ),
        timeout=timeout,
    )


def user_texts(wire) -> list[str]:
    return [str(message.get("content")) for message in wire if message.get("role") == "user"]


async def test_abort_keeps_accepted_steer_queued_instead_of_clearing(tmp_path):
    """The regression: DB said `queued`, memory queue was empty, nothing drained.

    An abort settles the steer as ``queued`` (§4.3 rule 5 promises the next turn
    delivers it) and the UI already renders 「已转排队」. The blanket queue clear
    used to throw the promoted item away, so the sentence was silently lost.
    """

    gate = asyncio.Event()
    provider = GatedProvider([{"events": text_turn("answer"), "wait": gate}])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-abort")
    await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    accepted = await runtime.agent.submit_steer(session.id, "顺便改一下 README")
    assert accepted["delivery_state"] == "pending"

    result = await runtime.abort_with_cleared(session.id)

    assert result["aborted"] is True
    # A steer is not a draft: the restore payload must stay empty, or the client
    # would put the text back into the composer *and* the next turn would run it.
    assert result["cleared"] == []

    row = await runtime.store.get_message(accepted["message_id"])
    assert row["data"]["steer_state"] == "queued"
    assert runtime.agent.steer_states(session.id) == {accepted["message_id"]: "queued"}

    # DB and memory now agree: exactly one waiting item, and it is the steer.
    assert runtime.queue_len(session.id) == 1
    waiting = runtime.queue_items(session.id)
    assert [item["text"] for item in waiting] == ["顺便改一下 README"]
    assert waiting[0]["position"] == 1

    events = await runtime.replay(0)
    dropped = [
        item
        for item in steer_events(events, "turn.steer_dropped")
        if item["message_id"] == accepted["message_id"]
    ]
    # Exactly one settlement, and it is the queued one with a real position.
    assert [(item["reason"], item["outcome"], item["position"]) for item in dropped] == [
        ("aborted", "queued", 1)
    ]
    # It was never injected, and nothing was announced as cleared.
    assert steer_events(events) == []
    assert [event_data(item) for item in events if event_type(item) == "queue.cleared"] == []

    # A retried abort (client timeout) must not drop it either, and publishes
    # nothing (§28: N aborts in a row never append an event).
    again = await runtime.abort_with_cleared(session.id)
    assert again == {"aborted": False, "cleared": []}
    assert runtime.queue_len(session.id) == 1
    assert await runtime.replay(0) == events
    await runtime.stop()


async def test_aborted_steer_is_delivered_by_the_next_prompt(tmp_path):
    """`submit_steer` → `abort` → the next `prompt()` request carries the text."""

    gate = asyncio.Event()
    provider = GatedProvider(
        [
            {"events": text_turn("answer"), "wait": gate},
            {"events": text_turn("steer answer")},
            {"events": text_turn("next answer")},
        ]
    )
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-abort-deliver")
    await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    accepted = await runtime.agent.submit_steer(session.id, "顺便改一下 README")
    await runtime.abort_with_cleared(session.id)
    assert runtime.queue_len(session.id) == 1

    receipt = await runtime.prompt(session.id, "后续问题")

    # §28 FIFO: the waiting steer is first, the new prompt joins the tail. The
    # session is idle, yet the prompt must not jump ahead of an accepted input.
    assert receipt["queued"] is True
    assert receipt["position"] == 2
    await wait_drained(runtime, session.id)

    assert len(provider.calls) == 3
    # The very first provider request after the abort carries exactly that line,
    # and the new prompt is *not* in it (it is the turn after).
    assert user_texts(provider.calls[1])[-1] == "顺便改一下 README"
    assert "后续问题" not in user_texts(provider.calls[1])
    assert user_texts(provider.calls[2])[-1] == "后续问题"

    # Delivered as a plain user message on the same row (no double insert).
    histories = [
        message
        for message in await runtime.store.list_messages(session.id)
        if message["role"] == "user"
    ]
    assert [message["content"] for message in histories] == [
        "start",
        "顺便改一下 README",
        "后续问题",
    ]
    row = await runtime.store.get_message(accepted["message_id"])
    assert "steer_of" not in row["data"]
    assert "steer_state" not in row["data"]
    events = await runtime.replay(0)
    started = [
        event_data(item)
        for item in events
        if event_type(item) == "turn.started"
        and event_data(item).get("message_id") == accepted["message_id"]
    ]
    assert len(started) == 1
    await runtime.stop()


async def test_abort_keeps_every_steer_in_acceptance_order(tmp_path):
    """Multiple steers: all kept, delivered in the order the user typed them."""

    gate = asyncio.Event()
    provider = GatedProvider(
        [
            {"events": text_turn("answer"), "wait": gate},
            {"events": text_turn("one")},
            {"events": text_turn("two")},
            {"events": text_turn("three")},
        ]
    )
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-abort-many")
    await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    first = await runtime.agent.submit_steer(session.id, "第一句")
    second = await runtime.agent.submit_steer(session.id, "第二句")
    await runtime.abort_with_cleared(session.id)

    # Acceptance order (box order), not a clock: the priority segment is [s1, s2].
    assert [item["text"] for item in runtime.queue_items(session.id)] == ["第一句", "第二句"]
    assert [item["position"] for item in runtime.queue_items(session.id)] == [1, 2]
    for message_id in (first["message_id"], second["message_id"]):
        row = await runtime.store.get_message(message_id)
        assert row["data"]["steer_state"] == "queued"

    await runtime.prompt(session.id, "收尾")
    await wait_drained(runtime, session.id)

    assert [user_texts(call)[-1] for call in provider.calls[1:]] == ["第一句", "第二句", "收尾"]
    await runtime.stop()


async def test_abort_clears_hand_queued_prompts_but_keeps_the_steer(tmp_path):
    """§28 still drops what the user queued by hand; only the steer survives."""

    gate = asyncio.Event()
    provider = GatedProvider(
        [{"events": text_turn("answer"), "wait": gate}, {"events": text_turn("steer")}]
    )
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("steer-abort-mixed")
    await runtime.prompt(session.id, "start")
    await provider.entered.wait()

    await runtime.prompt(session.id, "草稿", queue=True)
    accepted = await runtime.agent.submit_steer(session.id, "插话")
    result = await runtime.abort_with_cleared(session.id)

    # The hand-queued draft is restored to the composer; the steer is not.
    assert [item["text"] for item in result["cleared"]] == ["草稿"]
    assert [item["text"] for item in runtime.queue_items(session.id)] == ["插话"]
    assert runtime.queue_items(session.id)[0]["position"] == 1

    events = await runtime.replay(0)
    cleared = [event_data(item) for item in events if event_type(item) == "queue.cleared"][-1]
    assert cleared["reason"] == "abort"
    assert [item["text"] for item in cleared["items"]] == ["草稿"]
    # The kept steer stays visible in the queue strip: `queue.cleared` names only
    # the ids it dropped, so a client filters by id and keeps the steer row.
    assert runtime.queue_items(session.id)[0]["position"] == 1
    assert [item["queue_id"] for item in cleared["items"]] != [
        runtime.queue_items(session.id)[0]["queue_id"]
    ]

    await runtime.prompt(session.id, "接着来")
    await wait_drained(runtime, session.id)
    assert user_texts(provider.calls[1])[-1] == "插话"
    row = await runtime.store.get_message(accepted["message_id"])
    assert "steer_state" not in row["data"]
    await runtime.stop()
