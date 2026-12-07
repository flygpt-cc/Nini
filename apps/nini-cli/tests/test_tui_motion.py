"""The running marker: the single-cell spinner behind every "运行中" row.

Three layers, all pure enough to assert exactly:

* :func:`nini_cli.tui.motion.frame` — the 8-frame loop and its boundaries;
* :func:`nini_cli.tui.motion.running_marker` — the tty / ``NO_COLOR`` fallback
  to the static ``●`` (a pipe must never receive a stream of braille);
* the transcript render — a running ``run`` block paints the current frame, and
  advancing the tick changes the glyph on the next ``_render``.

The repaint cadence itself is the app's: the turn timer at 10 fps while a turn
runs (``test_tui_turn_animate`` owns that contract) and the motion timer for a
live row that outlives its turn.
"""

from __future__ import annotations

from typing import Any

import pytest
from nini_cli.tui import motion


# ------------------------------------------------------------------- frames
def test_frame_walks_the_eight_braille_cells_and_loops() -> None:
    assert motion.FRAMES == "⠋⠙⠹⠸⠼⠴⠦⠧"
    assert len(motion.FRAMES) == 8
    assert [motion.frame(tick) for tick in range(8)] == list(motion.FRAMES)
    # The loop wraps at exactly eight frames.
    assert motion.frame(8) == motion.FRAMES[0]
    assert motion.frame(9) == motion.FRAMES[1]
    assert motion.frame(15) == motion.FRAMES[7]


def test_frame_boundaries_never_raise_or_paint_a_blank() -> None:
    assert motion.frame(0) == "⠋"
    assert motion.frame(7) == "⠧"
    assert motion.frame(8) == "⠋"
    # A clock that went backwards shows the first frame, not a random one.
    assert motion.frame(-1) == "⠋"
    assert motion.frame(-999) == "⠋"
    # A big monotonic-derived index still lands on a real cell.
    big = 2**40 + 3
    assert motion.frame(big) == motion.FRAMES[big % len(motion.FRAMES)]


def test_every_frame_is_one_cell_wide() -> None:
    from rich.cells import cell_len

    for char in motion.FRAMES + motion.STATIC:
        assert cell_len(char) == 1


# ------------------------------------------------------- tty / colour degradation
def test_running_marker_spins_only_on_a_colour_terminal() -> None:
    assert motion.running_marker(0, tty=True, color=True) == "⠋"
    assert motion.running_marker(3, tty=True, color=True) == "⠸"
    # A pipe (not a tty) or `NO_COLOR` gets the static mark — no control stream.
    assert motion.running_marker(3, tty=False, color=True) == motion.STATIC
    assert motion.running_marker(3, tty=True, color=False) == motion.STATIC
    assert motion.running_marker(3, tty=False, color=False) == motion.STATIC


def test_terminal_and_colour_flags_read_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(motion.sys.stdout, "isatty", lambda: False, raising=False)
    assert motion.tty_enabled() is False

    monkeypatch.setattr(motion.sys.stdout, "isatty", lambda: True, raising=False)
    monkeypatch.delenv("TERM", raising=False)
    assert motion.tty_enabled() is True
    monkeypatch.setenv("TERM", "dumb")
    assert motion.tty_enabled() is False  # `TERM=dumb`: no animation

    monkeypatch.delenv("NO_COLOR", raising=False)
    assert motion.color_enabled() is True
    monkeypatch.setenv("NO_COLOR", "1")
    assert motion.color_enabled() is False


def test_tick_at_paces_the_frame_at_one_per_125ms() -> None:
    assert motion.tick_at(0.0) == 0
    assert motion.tick_at(0.124) == 0
    assert motion.tick_at(0.125) == 1
    assert motion.tick_at(0.250) == 2
    assert motion.tick_at(-5.0) == 0  # a stale clock never yields a negative frame
    # The clock can be swapped so callers stay deterministic in tests.
    motion.set_clock(lambda: 1.0)
    try:
        assert motion.tick() == 8  # 1000ms / 125ms
    finally:
        import time

        motion.set_clock(time.monotonic)


# ------------------------------------------------------------- transcript render
def _running_turn_events(fake: Any) -> list[dict[str, Any]]:
    return [
        fake.make(
            "message.created",
            {"message": {"id": "m_answer", "session": "ses_1", "role": "assistant"}},
        ),
        fake.make(
            "turn.started",
            {"message_id": "m_turn", "started_at": "2026-12-03T10:00:00.000Z"},
        ),
        fake.make(
            "tool.call",
            {
                "message_id": "m_answer",
                "part_id": "t1",
                "tool": "bash",
                "input": {"command": "npm test"},
            },
        ),
    ]


@pytest.mark.asyncio
async def test_a_running_run_row_paints_the_current_frame(monkeypatch: pytest.MonkeyPatch) -> None:
    from test_tui_app import FakeClient, settle, tui

    fake = FakeClient(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*_running_turn_events(fake))
        await settle(pilot, 0.12)

        run = next(block for block in app.transcript._blocks if block.kind == "run")
        monkeypatch.setattr(motion, "tty_enabled", lambda: True)
        monkeypatch.setattr(motion, "color_enabled", lambda: True)
        ticks = iter([0, 3])
        monkeypatch.setattr(motion, "tick_at", lambda now: next(ticks))

        first = "".join(strip.text for strip in app.transcript._render(run))
        second = "".join(strip.text for strip in app.transcript._render(run))

        assert motion.frame(0) in first and "1 进行中" in first
        assert motion.frame(3) in second and motion.frame(3) != motion.frame(0)
        assert motion.frame(0) not in second  # advancing the tick changed the glyph


@pytest.mark.asyncio
async def test_a_pipe_render_falls_back_to_the_static_dot(monkeypatch: pytest.MonkeyPatch) -> None:
    from test_tui_app import FakeClient, settle, tui

    fake = FakeClient(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*_running_turn_events(fake))
        await settle(pilot, 0.12)
        run = next(block for block in app.transcript._blocks if block.kind == "run")
        monkeypatch.setattr(motion, "tty_enabled", lambda: False)
        monkeypatch.setattr(motion, "color_enabled", lambda: True)

        text = "".join(strip.text for strip in app.transcript._render(run))
        assert motion.STATIC in text
        assert not any(frame in text for frame in motion.FRAMES)


@pytest.mark.asyncio
async def test_the_tick_repaints_only_live_collapsed_rows() -> None:
    from test_tui_app import FakeClient, settle, tui

    fake = FakeClient(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*_running_turn_events(fake))
        await settle(pilot, 0.12)
        assert app.transcript.has_live_markers() is True
        reflows = app.transcript.reflows
        app.transcript.tick_running()
        await pilot.pause()
        assert app.transcript.reflows > reflows  # the live header was re-rendered

        # Finish the tool: nothing is live, so the tick is a quiet no-op.
        fake.push(
            fake.make(
                "tool.result",
                {
                    "message_id": "m_answer",
                    "part_id": "t1",
                    "status": "completed",
                    "output": "ok",
                    "duration_ms": 12,
                },
            )
        )
        await settle(pilot, 0.12)
        assert app.transcript.has_live_markers() is False
        reflows = app.transcript.reflows
        app.transcript.tick_running()
        await pilot.pause()
        assert app.transcript.reflows == reflows
