"""The two coarse live states on the turn row (§N98, 2026-12-07).

The user asked for **turn level** feedback — 「不需要单步的进行状态、要有回合进行中
的状态、模型对话流进行中的状态，明确的状态标识动效且醒目」.  So the status row has
exactly two mutually exclusive shapes while a turn runs:

* ``⠃ 模型输出中`` — a message is streaming (after ``part.delta``, before its
  ``message.completed``); two braille dots alternate every 300 ms;
* ``⠋ 回合进行中`` — the turn is alive and no text is streaming; one braille cell
  rotates through :data:`nini_cli.tui.motion.FRAMES` at 125 ms/frame.

Both are brand ink + bold, one cell wide (the swap happens in place), and a
pipe / ``TERM=dumb`` gets the static ``●`` instead.  There is no step ordinal
anywhere: tool detail stays on the tool cards, which keep their own clock.
"""

from __future__ import annotations

import io
import time
from typing import Any

import pytest
from nini_cli.tui import motion
from nini_cli.tui import palette as pal
from nini_cli.tui.models import SteerChip
from nini_cli.tui.render import steer_chip_label
from nini_cli.tui.status_line import (
    STATIC_MARK,
    STREAM_FRAME_MS,
    STREAM_FRAMES,
    compose_status_line,
    live_ink,
    stream_glyph,
    turn_mark,
)
from support import (
    FakeClient,
    fake_client,
    settle,
    tui,
)

pytestmark = pytest.mark.asyncio

BRAILLE = range(0x2800, 0x2900)


def turn_started(fake: FakeClient, mid: str = "m_turn") -> dict[str, Any]:
    return fake.make(
        "turn.started",
        {"message_id": mid, "started_at": "2026-12-07T10:00:00.000Z"},
    )


def turn_finished(fake: FakeClient, reason: str = "completed", **extra: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "message_id": "m_turn",
        "reason": reason,
        "duration_ms": extra.pop("duration_ms", 18_400),
        "steps": extra.pop("steps", 5),
    }
    data.update(extra)
    return fake.make("turn.finished", data)


def streaming_message(fake: FakeClient, mid: str = "m_stream", pid: str = "p_stream") -> list[dict]:
    return [
        fake.make(
            "message.created",
            {"message": {"id": mid, "session": "ses_1", "role": "assistant"}},
        ),
        fake.make(
            "part.updated",
            {
                "message_id": mid,
                "part": {"id": pid, "message_id": mid, "type": "text", "text": ""},
            },
        ),
    ]


def delta_event(fake: FakeClient, text: str = "Hel", mid: str = "m_stream", pid: str = "p_stream"):
    return fake.make("part.delta", {"message_id": mid, "part_id": pid, "delta": text})


def animated(monkeypatch: pytest.MonkeyPatch) -> None:
    """Pretend the app is painted on a real terminal (pytest's stdout is a pipe)."""

    monkeypatch.setattr("nini_cli.tui.motion.tty_enabled", lambda: True)


def has_braille(line: str) -> bool:
    return any(ord(char) in BRAILLE for char in line)


async def live_turn(fake: FakeClient) -> None:
    """A turn that has started and whose assistant message is streaming."""

    fake.push(turn_started(fake))
    fake.push(*streaming_message(fake))
    fake.push(delta_event(fake))


# ------------------------------------------------------------ 1. no step copy
async def test_the_status_row_never_prints_a_step_ordinal() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(turn_started(fake))
        fake.push(*streaming_message(fake))
        fake.push(
            fake.make(
                "tool.call",
                {
                    "message_id": "m_stream",
                    "part_id": "t1",
                    "tool": "bash",
                    "input": {"command": "ls"},
                },
            )
        )
        await settle(pilot, 0.15)

        row = app.turn_status.plain_text
        assert "回合进行中" in row
        assert "步" not in row and "第" not in row
        # The old tool-phase copy is gone from the row entirely.
        assert "调用 bash" not in row
        assert "12s" not in row

        # …and the pure line agrees for every live state.
        for state, tool in (("thinking", ""), ("tool", "bash"), ("generating", "")):
            line = compose_status_line(
                state=state,
                width=120,
                elapsed_ms=12_000,
                steps=3,
                tool=tool,
                animate=True,
            ).plain
            assert "步" not in line, (state, line)


# --------------------------------------------- 2. turn.started → 回合进行中
async def test_turn_started_shows_running_with_a_rotating_frame(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    animated(monkeypatch)
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(turn_started(fake))
        await settle(pilot, 0.12)

        row = app.turn_status.plain_text
        assert "回合进行中" in row
        assert "模型输出中" not in row
        assert has_braille(row)

        # 125 ms/frame: three fake clocks land on frames 0, 1 and 2.
        glyphs = []
        for offset in (0.0, 0.13, 0.26):
            app.store.turn_started_at = time.monotonic() - offset
            app._sync_turn_status()
            await pilot.pause()
            glyphs.append(app.turn_status.plain_text[0])
        assert glyphs == [motion.frame(0), motion.frame(1), motion.frame(2)]


# ------------------------------------------ 3. first delta → 模型输出中
async def test_the_first_delta_switches_to_streaming_with_two_alternating_dots(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    animated(monkeypatch)
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(turn_started(fake))
        fake.push(*streaming_message(fake))
        await settle(pilot, 0.12)
        assert "回合进行中" in app.turn_status.plain_text

        fake.push(delta_event(fake))
        await settle(pilot, 0.12)
        row = app.turn_status.plain_text
        assert "模型输出中" in row
        assert "回合进行中" not in row
        # The glyph is a function of elapsed time since the turn started, and the
        # 0.12 s settle above is not a frame boundary — on a loaded machine the
        # spinner has already advanced past frame 0. Pin the clock so the
        # assertion tests "the first delta starts the spinner", not "this
        # machine painted quickly enough to still be on frame 0".
        app.store.turn_started_at = time.monotonic()
        app._sync_turn_status()
        await pilot.pause()
        assert app.turn_status.plain_text[0] == STREAM_FRAMES[0]

        # Two frames, 300 ms each: the second beat paints the other dot pair.
        app.store.turn_started_at = time.monotonic() - STREAM_FRAME_MS / 1000
        app._sync_turn_status()
        await pilot.pause()
        assert app.turn_status.plain_text[0] == STREAM_FRAMES[1]
        app.store.turn_started_at = time.monotonic() - (STREAM_FRAME_MS * 2) / 1000
        app._sync_turn_status()
        await pilot.pause()
        assert app.turn_status.plain_text[0] == STREAM_FRAMES[0]
        assert stream_glyph(STREAM_FRAME_MS) == STREAM_FRAMES[1]
        assert stream_glyph(STREAM_FRAME_MS * 2) == STREAM_FRAMES[0]


# -------------------------------------- 4. turn.finished → idle, no spinner
async def test_turn_finished_returns_to_idle_without_a_live_mark() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        await live_turn(fake)
        await settle(pilot, 0.15)
        assert "模型输出中" in app.turn_status.plain_text

        fake.push(turn_finished(fake))
        await settle(pilot, 0.15)

        row = app.turn_status.plain_text
        assert row.startswith("✓")
        assert "完成" in row
        assert "回合进行中" not in row and "模型输出中" not in row
        assert not has_braille(row)
        assert app.store.turn_phase() == ""
        assert app.store.turn_is_streaming() is False
        assert app.turn_timer_active is False  # no recurring idle timer


# --------------------------------------------- 5. the two states are exclusive
async def test_streaming_and_running_are_mutually_exclusive() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        await live_turn(fake)
        await settle(pilot, 0.15)
        assert app.store.turn_phase() == "streaming"
        assert "模型输出中" in app.turn_status.plain_text
        assert "回合进行中" not in app.turn_status.plain_text

        # `message.completed` ends the stream, **not** the turn: the row falls
        # back to 回合进行中 while `turn.finished` has not arrived yet.
        fake.push(
            fake.make(
                "message.completed",
                {"message_id": "m_stream", "usage": {"input_tokens": 1, "output_tokens": 2}},
            )
        )
        await settle(pilot, 0.15)
        assert app.store.turn_is_running() is True
        assert app.store.turn_phase() == "running"
        row = app.turn_status.plain_text
        assert "回合进行中" in row
        assert "模型输出中" not in row

        # Same instant, different mark: the two states never look alike.
        assert stream_glyph(0) != turn_mark("running", elapsed_ms=0)


# ------------------------------------------------ 6. non-TTY → static mark
async def test_a_non_tty_falls_back_to_the_static_mark(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        monkeypatch.setattr("nini_cli.tui.motion.tty_enabled", lambda: False)
        await live_turn(fake)
        await settle(pilot, 0.15)

        row = app.turn_status.plain_text
        assert "模型输出中" in row
        assert row[0] == STATIC_MARK
        assert not has_braille(row)  # no animation frames in a pipe

        app.store.turn_state = "tool"  # anything else that is live
        app.store.turn_streaming = False
        app._sync_turn_status()
        await pilot.pause()
        assert app.turn_status.plain_text[0] == STATIC_MARK

    # `animate=False` is the pure form of the same rule.
    for state, phase in (("tool", "running"), ("generating", "streaming")):
        line = compose_status_line(
            state=state, width=100, elapsed_ms=5_000, phase=phase, animate=False
        ).plain
        assert line.startswith(STATIC_MARK)
        assert not has_braille(line)

    # `TERM=dumb` is the other half of the same decision (`motion.tty_enabled`).
    class _Tty(io.StringIO):
        def isatty(self) -> bool:  # noqa: D401 — duck-typed stdout
            return True

    monkeypatch.setattr(motion.sys, "stdout", _Tty())
    monkeypatch.setenv("TERM", "dumb")
    assert motion.tty_enabled() is False


# ------------------------------------- 7. tool cards keep their own clock only
async def test_the_tool_card_keeps_its_clock_and_never_a_step_number() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(turn_started(fake))
        fake.push(*streaming_message(fake))
        fake.push(
            fake.make(
                "tool.call",
                {
                    "message_id": "m_stream",
                    "part_id": "t1",
                    "tool": "bash",
                    "input": {"command": "ls"},
                },
            )
        )
        await settle(pilot, 0.15)
        app.transcript.expand_all_runs()
        app.store.parts["t1"].started_at = time.monotonic() - 12
        app.store.turn_started_at = time.monotonic() - 12
        app._tick_turn()
        await pilot.pause()

        card = app.transcript.visible_text(60)
        assert "bash · 12s" in card  # the card still times itself
        assert "步" not in card and "第" not in card
        assert "步" not in app.turn_status.plain_text


# --------------------------------- 8. steer copy is step-free (reverse check)
async def test_steer_chip_copy_drops_the_step_number() -> None:
    consumed = steer_chip_label(SteerChip(message_id="m_s", state="consumed", step=7))
    assert consumed == "▸ 已插话 · 已读到"
    assert "7" not in consumed and "步" not in consumed

    pending = steer_chip_label(
        SteerChip(message_id="m_s", state="pending", step=3), now=1.0, phase="tool"
    )
    assert "完成后读到" in pending
    assert "第 3 步" not in pending

    for status in ("consumed", "pending", "queued"):
        label = steer_chip_label(SteerChip(message_id="m_s", state=status, step=3), phase="tool")
        assert "步" not in label or "完成后读到" in label, label


# ------------------------------------------------------ style: bold + brand
async def test_the_live_mark_is_brand_ink_and_bold() -> None:
    for phase in ("running", "streaming"):
        line = compose_status_line(
            state="tool",
            width=120,
            elapsed_ms=2_000,
            phase=phase,
            animate=True,
        )
        assert "bold" in live_ink() and live_ink().endswith(pal.BRAND)
        glyph_style = next(span.style for span in line.spans if span.start == 0)
        assert glyph_style == live_ink()
        # glyph + one space, then the body.
        body_style = next(span.style for span in line.spans if span.start == 2)
        assert body_style == live_ink()
