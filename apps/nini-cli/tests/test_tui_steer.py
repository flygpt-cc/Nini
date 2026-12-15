"""ADR-0007 stage 3 (TUI): steer, force-queue and break a running turn.

The contract under test is ADR-0007 §5/§8 plus the design §4.3 five-state table:

* **Without** the ``prompt.steer`` capability the TUI is byte-for-byte today's
  client: busy Enter asks ``{"text", "queue": true}`` and no ``delivery`` key is
  ever written.  This is the hard backward-compatibility gate.
* **With** the capability, busy Enter steers (``delivery:"steer"``) and the chip
  follows the service's events (``turn.steered`` / ``turn.steer_dropped``); the
  client never infers a timeout or a "should have been read by now" state.
* ``ctrl+x enter`` forces ``delivery:"queue"``; ``esc`` breaks the running turn
  (200 vs 202 exit copy); ``↑`` takes back the newest still-pending steer.

The byte-level test at the bottom drives the real :class:`NiniClientAdapter`
through ``respx`` so "no delivery key" is proven on the actual request body,
not only by which fake method the TUI happened to call.
"""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
from nini_cli.tui.client import NiniClientAdapter
from nini_client import NiniClient
from support import (
    FakeClient,
    fake_client,
    settle,
    tui,
)

pytestmark = pytest.mark.asyncio

STEER = ["prompt.steer"]
BASE = "http://127.0.0.1:4096"


async def open_busy_turn(fake: FakeClient, app: Any, pilot: Any) -> None:
    """Start one prompt with no auto reply so the optimistic turn stays running."""

    app.submit_text("the first question")
    await settle(pilot, 0.12)
    assert app.store.turn_running is True
    assert fake.prompts == [("ses_1", "the first question")]


def transcript(app: Any) -> str:
    return app.transcript.visible_text(60)


# ---------------------------------------------------------- capability gate
async def test_missing_capability_keeps_busy_enter_on_the_queue_route() -> None:
    """No ``prompt.steer``: busy Enter is today's ``queue:true``, no chip at all."""

    fake = fake_client(auto_reply=False)  # capabilities intentionally absent
    async with tui(fake) as (app, pilot):
        assert app.steer_capable() is False
        await open_busy_turn(fake, app, pilot)

        app.submit_text("second question")
        await settle(pilot, 0.12)

        # Routed through the existing queue seam; the steer seam is untouched.
        assert fake.prompt_queue_calls == [("ses_1", "second question")]
        assert fake.prompt_delivery_calls == []
        # No chip, and none of the new copy leaks into the transcript.
        assert app.store.steer_chips() == []
        text = transcript(app)
        assert "已受理" not in text
        assert "已插话" not in text


# ------------------------------------------------------------ steer + chips
async def test_busy_enter_steers_and_shows_the_pending_chip() -> None:
    fake = fake_client(auto_reply=False, capabilities=STEER)
    async with tui(fake) as (app, pilot):
        assert app.steer_capable() is True
        await open_busy_turn(fake, app, pilot)

        app.submit_text("change of plan")
        await settle(pilot, 0.15)

        assert fake.prompt_delivery_calls == [("ses_1", "change of plan", "steer")]
        chips = app.store.steer_chips()
        assert len(chips) == 1
        assert chips[0].state == "pending"
        assert "已受理 · 等待投递点" in transcript(app)


async def test_turn_steered_marks_the_chip_consumed_without_a_step_ordinal() -> None:
    fake = fake_client(auto_reply=False, capabilities=STEER)
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        app.submit_text("read this at the next boundary")
        await settle(pilot, 0.15)
        chip = app.store.steer_chips()[0]

        fake.push(
            fake.make(
                "turn.steered",
                {
                    "message_id": chip.message_id,
                    "turn_id": "m_turn",
                    "step": 7,
                    "submitted_step": 6,
                },
            )
        )
        await settle(pilot, 0.15)

        assert app.store.steer_chips()[0].state == "consumed"
        assert app.store.steer_chips()[0].step == 7  # the data still carries it
        assert "已插话 · 已读到" in transcript(app)
        assert "第 7 步" not in transcript(app)


async def test_turn_steer_dropped_queued_keeps_the_position() -> None:
    fake = fake_client(auto_reply=False, capabilities=STEER)
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        app.submit_text("do this after the turn ends")
        await settle(pilot, 0.15)
        chip = app.store.steer_chips()[0]

        fake.push(
            fake.make(
                "turn.steer_dropped",
                {
                    "message_id": chip.message_id,
                    "turn_id": "m_turn",
                    "outcome": "queued",
                    "reason": "timeout",
                    "queue_id": "q_9",
                    "position": 2,
                },
            )
        )
        await settle(pilot, 0.15)

        assert app.store.steer_chips()[0].state == "queued"
        assert "已转排队 · 第 2 位" in transcript(app)


async def test_turn_steer_dropped_discarded_says_not_delivered() -> None:
    fake = fake_client(auto_reply=False, capabilities=STEER)
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        app.submit_text("never mind")
        await settle(pilot, 0.15)
        chip = app.store.steer_chips()[0]

        fake.push(
            fake.make(
                "turn.steer_dropped",
                {
                    "message_id": chip.message_id,
                    "turn_id": "m_turn",
                    "outcome": "discarded",
                    "reason": "user",
                },
            )
        )
        await settle(pilot, 0.15)

        assert app.store.steer_chips()[0].state == "discarded"
        assert "未送达 · 已撤回" in transcript(app)


# --------------------------------------------------------------- force queue
async def test_ctrl_x_enter_forces_queue_and_draws_no_steer_chip() -> None:
    fake = fake_client(auto_reply=False, capabilities=STEER)
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)

        app.prompt.load_text("queue me behind the turn")
        await pilot.press("ctrl+x")
        await pilot.pause()
        assert app.leader_armed
        await pilot.press("enter")
        await settle(pilot, 0.18)

        assert fake.prompt_delivery_calls == [("ses_1", "queue me behind the turn", "queue")]
        assert app.store.steer_chips() == []
        assert "已受理" not in transcript(app)
        # The receipt still lands in the existing queue rows.
        assert app.queue_panel.visible is True


# -------------------------------------------------------------------- break
async def test_escape_breaks_200_and_202_with_distinct_copy() -> None:
    # -- exit A: 200, old turn retired, new turn starts immediately ----------
    fake = fake_client(auto_reply=False, capabilities=STEER)
    fake.break_receipt = {
        "aborted": True,
        "message_id": "m_break_200",
        "queued_next": False,
        "cleared_queue": 0,
        "kept_partial": True,
    }
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        app.prompt.load_text("stop and do this instead")
        await pilot.press("escape")
        await settle(pilot, 0.2)

        assert fake.prompt_delivery_calls[-1] == ("ses_1", "stop and do this instead", "break")
        assert "已打断 · 保留已完成的工作" in transcript(app)
        assert "已打断 · 回合退场后立即发送" not in transcript(app)

    # -- exit B: 202, the old turn has not retired yet ------------------------
    fake = fake_client(auto_reply=False, capabilities=STEER)
    fake.break_receipt = {
        "aborted": True,
        "message_id": "m_break_202",
        "queued_next": True,
        "kept_partial": True,
        "turn_id": None,
    }
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        app.prompt.load_text("run this when the turn exits")
        started_at = app.store.turn_started_at
        await pilot.press("escape")
        await settle(pilot, 0.2)

        assert "已打断 · 回合退场后立即发送（第 1 位）" in transcript(app)
        # A 202 must not fabricate a turn: no `turn.started` and the running
        # turn's clock is untouched (the daemon starts the next turn later).
        assert "turn.started" not in fake.pushed_types
        assert app.store.turn_started_at == started_at


# ------------------------------------------------------- eviction tail line
async def test_turn_finished_reports_evicted_steers() -> None:
    fake = fake_client(auto_reply=False, capabilities=STEER)
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        fake.push(
            fake.make(
                "turn.finished",
                {"session": "ses_1", "reason": "completed", "steers": 2, "steers_evicted": 5},
            )
        )
        await settle(pilot, 0.15)

        assert "5 条插话已滑出上下文" in transcript(app)


# ----------------------------------------------------------- take back (↑)
async def test_up_takes_the_newest_pending_steer_back_into_the_input() -> None:
    fake = fake_client(auto_reply=False, capabilities=STEER)
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        app.submit_text("edit me again")
        await settle(pilot, 0.15)
        assert len(app.store.steer_chips()) == 1
        # The prompt was cleared on send; it is empty here, so `↑` is free.
        assert app.prompt.text == ""

        await pilot.press("up")
        await settle(pilot, 0.12)

        assert app.prompt.text == "edit me again"
        # Removed from the chip list (no longer drawn).
        assert app.store.steer_chips() == []
        assert "已受理 · 等待投递点" not in transcript(app)


# ------------------------------------------- byte-level backward compat gate
async def test_adapter_only_writes_delivery_when_asked(respx_mock: Any) -> None:
    """The wire body: today's calls carry no ``delivery`` key; new ones do.

    This is the literal "byte-for-byte" proof behind the capability gate: the
    TUI's existing busy path (``prompt_queued``) keeps ``{"text","queue":true}``
    and a plain ``prompt`` keeps ``{"text"}``; only the ADR-0007 entry points add
    the ``delivery`` field.
    """

    route = respx_mock.post(f"{BASE}/api/sessions/ses_1/prompt").mock(
        side_effect=[httpx.Response(200, json={"message_id": "m"}) for _ in range(6)]
    )
    client = NiniClient(BASE, token="tok")
    adapter = NiniClientAdapter(client)
    try:
        await adapter.prompt("ses_1", "plain")
        await adapter.prompt_queued("ses_1", "queued")
        await adapter.prompt_steer("ses_1", "steer")
        await adapter.prompt_queue_delivery("ses_1", "force-queue")
        await adapter.prompt_break("ses_1", "break")
    finally:
        await client.aclose()

    bodies = [json.loads(call.request.content) for call in route.calls]
    assert bodies[0] == {"text": "plain"}
    assert bodies[1] == {"text": "queued", "queue": True}
    assert bodies[2] == {"text": "steer", "delivery": "steer"}
    assert bodies[3] == {"text": "force-queue", "delivery": "queue"}
    assert bodies[4] == {"text": "break", "delivery": "break"}
    # None of the pre-ADR-0007 shapes accidentally gained a delivery key.
    assert "delivery" not in bodies[0]
    assert "delivery" not in bodies[1]
