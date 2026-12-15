"""Turn status line + live timers (contract N95).

The status line is not the transcript: while a turn runs, a 1 s timer repaints
only that line (and the elapsed label of running tool cards).  Finishing stops
the timer; a single 30 s one-shot then dims the line.  Idle means **no** ticking
timer (the N72 idle-CPU budget).

Old services without ``turn.*`` events fall back to ``message.completed`` so the
line still ends instead of hanging on `⠋ 回合进行中`.
"""

from __future__ import annotations

import time
from typing import Any

import pytest
from support import (
    FakeClient,
    fake_client,
    settle,
    tui,
)

pytestmark = pytest.mark.asyncio


def turn_started(fake: FakeClient, mid: str = "m_turn") -> dict[str, Any]:
    return fake.make(
        "turn.started",
        {"message_id": mid, "started_at": "2026-12-03T10:00:00.000Z"},
    )


def turn_finished(fake: FakeClient, reason: str, **extra: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "message_id": "m_turn",
        "reason": reason,
        "duration_ms": extra.pop("duration_ms", 18400),
        "steps": extra.pop("steps", 5),
    }
    data.update(extra)
    return fake.make("turn.finished", data)


async def assistant_message(fake: FakeClient, mid: str = "m_answer") -> list[dict[str, Any]]:
    return [
        fake.make(
            "message.created",
            {"message": {"id": mid, "session": "ses_1", "role": "assistant"}},
        ),
        fake.make(
            "part.updated",
            {
                "message_id": mid,
                "part": {"id": f"p_{mid}", "message_id": mid, "type": "text", "text": ""},
            },
        ),
    ]


async def test_turn_started_shows_the_running_state_and_starts_the_tick() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        assert app.turn_timer_active is False
        fake.push(turn_started(fake))
        await settle(pilot, 0.12)

        assert "回合进行中" in app.turn_status.plain_text
        assert app.turn_timer_active is True


async def test_tool_running_ticks_seconds_on_the_card_not_a_step_on_the_status_line() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*await assistant_message(fake))
        fake.push(turn_started(fake))
        fake.push(
            fake.make(
                "tool.call",
                {
                    "message_id": "m_answer",
                    "part_id": "t1",
                    "tool": "bash",
                    "input": {"command": "ls"},
                },
            )
        )
        await settle(pilot, 0.15)
        # The card is inside a folded run: open it (the header row answers to a
        # click / ctrl+t) before reading the live label.
        app.transcript.expand_all_runs()
        await pilot.pause()

        # §N98: the row is turn level — no tool name, no seconds, no step.
        assert "回合进行中" in app.turn_status.plain_text
        assert "调用 bash" not in app.turn_status.plain_text
        assert "步" not in app.turn_status.plain_text

        # Fake clock: 12 seconds into the turn and the tool card.
        app.store.turn_started_at = time.monotonic() - 12
        app.store.parts["t1"].started_at = time.monotonic() - 12
        lines_before = app.transcript.total_lines
        app._tick_turn()
        await pilot.pause()

        assert "回合进行中" in app.turn_status.plain_text
        assert "步" not in app.turn_status.plain_text
        transcript = app.transcript.visible_text(60)
        assert "bash · 12s" in transcript
        # The toolbar tick did not rebuild the transcript layout.
        assert app.transcript.total_lines == lines_before


async def test_turn_finished_completed_line_and_timer_handover() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(turn_started(fake))
        await settle(pilot, 0.1)
        fake.push(turn_finished(fake, "completed", duration_ms=18400, steps=5))
        await settle(pilot, 0.12)

        text = app.turn_status.plain_text
        assert "完成" in text
        assert "18.4s" in text
        assert "5 步" in text
        assert app.turn_timer_active is False  # no recurring idle timer
        assert app.fade_timer_pending is True  # a single one-shot remains


@pytest.mark.parametrize(
    ("reason", "extra", "needle"),
    [
        ("empty", {}, "模型空响应"),
        ("max_iterations", {"steps": 32}, "32 轮上限"),
        ("aborted", {}, "已停止"),
        ("error", {"error": "provider down"}, "失败: provider down"),
    ],
)
async def test_turn_finished_reasons_have_their_own_copy(
    reason: str, extra: dict[str, Any], needle: str
) -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(turn_started(fake))
        await settle(pilot, 0.1)
        fake.push(turn_finished(fake, reason, **extra))
        await settle(pilot, 0.12)
        assert needle in app.turn_status.plain_text
        assert app.turn_timer_active is False


async def test_turn_finished_does_not_rewrite_the_transcript() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*await assistant_message(fake))
        await settle(pilot, 0.15)
        lines = app.transcript.total_lines
        fake.push(turn_started(fake))
        fake.push(turn_finished(fake, "completed", duration_ms=1200, steps=2))
        await settle(pilot, 0.12)
        assert app.transcript.total_lines == lines


async def test_fade_after_finish_keeps_one_dim_line_and_no_timer() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(turn_started(fake))
        fake.push(turn_finished(fake, "completed", duration_ms=2000, steps=1))
        await settle(pilot, 0.12)
        assert app.fade_timer_pending is True
        before = app.turn_status.plain_text
        assert "完成" in before

        app._fade_turn_status()  # the 30 s one-shot, without waiting
        await pilot.pause()
        assert app.store.turn_faded is True
        assert "完成" in app.turn_status.plain_text  # one line stays (dimmed)
        assert app.turn_timer_active is False
        assert app.fade_timer_pending is False


async def test_idle_app_has_no_timer_of_its_own() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        await settle(pilot, 0.05)
        assert app.store.turn_state == "idle"
        assert app.turn_status.plain_text == ""
        assert app.turn_timer_active is False
        assert app.fade_timer_pending is False


async def test_old_service_without_turn_events_infers_completion() -> None:
    # No `turn.*` events at all — only message.completed (pre-N95 service).
    fake = fake_client(auto_reply=True)
    async with tui(fake) as (app, pilot):
        app.submit_text("hi")
        await settle(pilot, 0.35)
        assert app.store.turn_state == "completed"
        assert "完成" in app.turn_status.plain_text
        assert app.turn_timer_active is False


async def test_completed_tool_card_shows_a_seconds_duration() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*await assistant_message(fake))
        fake.push(
            fake.make(
                "tool.call",
                {"message_id": "m_answer", "part_id": "t1", "tool": "bash", "input": {}},
            )
        )
        await settle(pilot, 0.12)
        fake.push(
            fake.make(
                "tool.result",
                {
                    "message_id": "m_answer",
                    "part_id": "t1",
                    "status": "completed",
                    "output": "ok",
                    "duration_ms": 1200,
                },
            )
        )
        app.transcript.expand_all_runs()
        await settle(pilot, 0.12)
        transcript = app.transcript.visible_text(60)
        # §4: the row prints the closed token word (`done`), never the raw wire
        # status (`completed` is a 19th word the vocabulary does not have).
        assert "bash · done · 1.2s" in transcript


async def test_abort_marks_the_turn_stopped() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(turn_started(fake))
        await settle(pilot, 0.1)
        fake.abort_cleared = []
        await pilot.press("ctrl+c")
        await settle(pilot, 0.2)
        assert "已停止" in app.turn_status.plain_text
        assert app.turn_timer_active is False
