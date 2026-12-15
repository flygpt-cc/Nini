"""Running-turn animation (§1.6.1): spinner, progress bar, hints, tool cards.

Two layers are covered:

* :mod:`nini_cli.tui.status_line` is pure — the frame index is an argument, so
  a "fake clock" here is simply ``frame=N``; the sequence, the determinate and
  indeterminate bars, the degradation order and the width bound are asserted
  exactly.
* :class:`~nini_cli.tui.app.NiniTUIApp` owns the timers: 10 fps **only while a
  turn runs**, a single 2 s hold after it finishes, and no timer at all when
  idle (the N72 CPU budget).
"""

from __future__ import annotations

import time
from typing import Any

import pytest
from nini_cli.tui import palette as pal
from nini_cli.tui.status_line import (
    BAR_CELLS,
    BAR_EMPTY,
    BAR_FILLED,
    SPINNER_FRAMES,
    StatusKeys,
    clip,
    compose_status_line,
    model_tag,
    progress_cells,
    spinner_glyph,
)
from nini_cli.tui.store import env_max_iterations
from rich.cells import cell_len

# ------------------------------------------------------------------ framerate
from support import (
    FakeClient,
    fake_client,
    settle,
    tui,
)


def test_spinner_walks_the_braille_sequence_and_loops() -> None:
    assert [spinner_glyph(frame) for frame in range(10)] == list(SPINNER_FRAMES)
    assert spinner_glyph(10) == SPINNER_FRAMES[0]
    assert spinner_glyph(13) == SPINNER_FRAMES[3]
    assert spinner_glyph(-1) == SPINNER_FRAMES[0]  # never raises on a stale clock


def test_two_consecutive_frames_render_different_glyphs() -> None:
    first = compose_status_line(
        state="generating", width=80, frame=0, elapsed_ms=100, phase="running", animate=True
    )
    second = compose_status_line(
        state="generating", width=80, frame=1, elapsed_ms=200, phase="running", animate=True
    )
    assert first.plain[0] != second.plain[0]
    assert first.plain[0] in SPINNER_FRAMES


# --------------------------------------------------------------------- bar
def test_progress_bar_fills_by_steps_over_the_known_budget() -> None:
    cells = lambda steps, budget: progress_cells(steps=steps, max_iterations=budget)  # noqa: E731
    assert cells(0, 8) == BAR_EMPTY * BAR_CELLS
    assert cells(2, 8) == BAR_FILLED * 2 + BAR_EMPTY * 4  # 2/8 * 6 = 1.5 → 2
    assert cells(4, 8) == BAR_FILLED * 3 + BAR_EMPTY * 3
    assert cells(8, 8) == BAR_FILLED * BAR_CELLS  # a full bar means it is spent
    # Over-reporting can never paint more than six cells.
    assert cells(99, 8) == BAR_FILLED * BAR_CELLS


def test_progress_bar_without_a_budget_sweeps_right_one_cell_every_three_frames() -> None:
    frames = [progress_cells(frame=frame) for frame in (0, 3, 6)]
    assert frames[0] == "".join(["▰", "▰", "▱", "▱", "▱", "▱"])
    assert frames[1] == "".join(["▱", "▰", "▰", "▱", "▱", "▱"])
    assert frames[2] == "".join(["▱", "▱", "▰", "▰", "▱", "▱"])
    # Within one cell window the bar is stable (3 frames per step, not per frame).
    assert progress_cells(frame=1) == progress_cells(frame=0)
    assert progress_cells(frame=2) == progress_cells(frame=0)
    # Always six cells, always exactly two filled: a window, not a percentage.
    for frame in range(40):
        cells = progress_cells(frame=frame)
        assert len(cells) == BAR_CELLS
        assert cells.count(BAR_FILLED) == 2
    # It wraps rather than jumping off the end.
    assert progress_cells(frame=18) == progress_cells(frame=0)


# ------------------------------------------------------------------ the line
def test_model_tag_truncates_the_provider_before_the_model() -> None:
    tag = model_tag("DeepSeek V4.1 Flash", "deepseek-mainland")
    assert tag == "Build · DeepSeek V4.1 Flash · deepseek-mainland"
    assert model_tag("echo", "") == "Build · echo"
    assert model_tag("", "provider") == ""

    wide = compose_status_line(
        state="tool",
        width=120,
        elapsed_ms=12_000,
        steps=3,
        tool="bash",
        model="DeepSeek V4.1 Flash",
        provider="deepseek-mainland",
    ).plain
    assert "DeepSeek V4.1 Flash" in wide
    assert "deepseek-mainland" in wide

    narrow = compose_status_line(
        state="tool",
        width=78,
        elapsed_ms=12_000,
        steps=3,
        tool="bash",
        model="DeepSeek V4.1 Flash",
        provider="deepseek-mainland",
    ).plain
    assert "DeepSeek V4.1 Flash" in narrow
    assert "deepseek-mainland" not in narrow  # provider is dropped first


def test_running_line_carries_the_two_coarse_states_and_no_step() -> None:
    # §N98: the row is turn level.  The tool name / seconds / step live on the
    # card; the status line only says which coarse state the turn is in.
    running = compose_status_line(
        state="tool",
        width=110,
        elapsed_ms=12_000,
        steps=3,
        tool="bash",
        phase="running",
        animate=True,
    ).plain
    assert "回合进行中" in running
    assert "第 3 步" not in running
    assert "调用 bash" not in running

    streaming = compose_status_line(
        state="generating", width=110, elapsed_ms=18_000, phase="streaming", animate=True
    ).plain
    assert "模型输出中" in streaming
    assert "生成中" not in streaming

    # An explicit phase always wins; without one the fine state implies it.
    implied = compose_status_line(state="generating", width=110, elapsed_ms=18_000).plain
    assert "模型输出中" in implied
    thinking = compose_status_line(state="thinking", width=110, elapsed_ms=500).plain
    assert "回合进行中" in thinking
    assert "思考中" not in thinking


def test_hints_follow_the_queue_and_never_advertise_a_dead_key() -> None:
    keys = StatusKeys(interrupt="esc", priority="alt+enter", queue="ctrl+x q")
    idle_queue = compose_status_line(state="tool", width=140, elapsed_ms=1000, keys=keys).plain
    assert "esc 中断" in idle_queue
    assert "ctrl+x q 队列" in idle_queue
    assert "alt+enter 插队" not in idle_queue

    queued = compose_status_line(
        state="tool", width=140, elapsed_ms=1000, queue_len=2, keys=keys
    ).plain
    assert "alt+enter 插队" in queued

    # A rebound key is what the row shows (the hint can never go stale).
    rebound = compose_status_line(
        state="tool",
        width=140,
        elapsed_ms=1000,
        keys=StatusKeys(interrupt="ctrl+c", priority="ctrl+enter", queue="ctrl+x j"),
    ).plain
    assert "ctrl+c 中断" in rebound
    assert "esc" not in rebound


def test_finished_lines_and_their_colours() -> None:
    done = compose_status_line(state="completed", width=110, elapsed_ms=18_400, steps=5)
    assert done.plain == "✓ 完成 · 18.4s · 5 步"
    assert done.spans[0].style == pal.OK

    faded = compose_status_line(
        state="completed", width=110, elapsed_ms=18_400, steps=5, faded=True
    )
    assert faded.spans[0].style == pal.FAINT

    aborted = compose_status_line(state="aborted", width=110, elapsed_ms=1200)
    assert aborted.plain.startswith("■ 已停止")
    assert aborted.spans[0].style == pal.WARN

    for state, needle in (
        ("empty", "模型空响应"),
        ("max_iterations", "32 轮上限"),
        ("error", "失败: provider down"),
    ):
        line = compose_status_line(
            state=state, width=110, elapsed_ms=1200, steps=32, error="provider down"
        )
        assert needle in line.plain
        assert line.plain.startswith("!")
        assert line.spans[0].style in {pal.WARN, pal.ERR}


@pytest.mark.parametrize("width", [24, 32, 40, 48, 60, 78, 90, 110, 140])
@pytest.mark.parametrize("state", ["thinking", "tool", "generating"])
def test_the_row_never_overflows_its_width(state: str, width: int) -> None:
    line = compose_status_line(
        state=state,
        width=width,
        frame=7,
        elapsed_ms=12_000,
        steps=3,
        tool="bash",
        model="DeepSeek V4.1 Flash",
        provider="deepseek-mainland",
        queue_len=3,
        max_iterations=8,
    )
    assert cell_len(line.plain) <= width, line.plain


def test_clip_is_cell_accurate_with_cjk() -> None:
    assert clip("abcdef", 10) == "abcdef"
    assert clip("abcdef", 4) == "abc…"
    assert cell_len(clip("中文中文中文", 5)) <= 5
    assert clip("x", 0) == ""


# -------------------------------------------------------------- app / timers
def turn_started(fake: FakeClient) -> dict[str, Any]:
    return fake.make(
        "turn.started",
        {"message_id": "m_turn", "started_at": "2026-12-03T10:00:00.000Z"},
    )


async def running_with_tool(fake: FakeClient) -> None:
    """Three seconds into a turn, on step 3, with a bash card in flight."""

    fake.push(
        fake.make(
            "message.created",
            {"message": {"id": "m_answer", "session": "ses_1", "role": "assistant"}},
        )
    )
    fake.push(turn_started(fake))
    fake.push(
        fake.make(
            "tool.call",
            {
                "message_id": "m_answer",
                "part_id": "t1",
                "tool": "bash",
                "input": {"command": "npm test"},
            },
        )
    )


@pytest.mark.asyncio
async def test_the_animation_timer_is_ten_fps_and_only_exists_while_running() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        assert app.turn_timer_active is False  # idle: zero recurring timers

        await running_with_tool(fake)
        await settle(pilot, 0.15)
        assert app.turn_timer_active is True
        assert app._turn_timer is not None
        assert app._turn_timer._interval == pytest.approx(0.1)  # 10 fps

        fake.push(
            fake.make(
                "turn.finished",
                {"message_id": "m_turn", "reason": "completed", "duration_ms": 18400, "steps": 5},
            )
        )
        await settle(pilot, 0.15)
        assert app.turn_timer_active is False
        assert app.fade_timer_pending is True


@pytest.mark.asyncio
async def test_idle_never_repaints_the_row() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        await settle(pilot, 0.25)
        assert app.turn_status.plain_text == ""
        assert app.turn_status.renders == 0
        assert app.turn_timer_active is False


@pytest.mark.asyncio
async def test_consecutive_frames_advance_the_spinner_on_a_fake_clock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("nini_cli.tui.motion.tty_enabled", lambda: True)
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        await running_with_tool(fake)
        await settle(pilot, 0.15)

        app.store.turn_started_at = time.monotonic() - 0.1
        app._tick_turn()
        await pilot.pause()
        first = app.turn_status.plain_text[0]

        app.store.turn_started_at = time.monotonic() - 0.2
        app._tick_turn()
        await pilot.pause()
        second = app.turn_status.plain_text[0]

        assert first in SPINNER_FRAMES and second in SPINNER_FRAMES
        assert first != second


@pytest.mark.asyncio
async def test_the_bar_is_determinate_when_the_daemon_advertises_a_budget() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        app.store.max_iterations = 4
        await running_with_tool(fake)
        await settle(pilot, 0.15)

        text = app.turn_status.plain_text
        assert BAR_FILLED * 2 + BAR_EMPTY * 4 in text  # 1 of 4 steps
        assert BAR_FILLED * 2 + BAR_EMPTY * 4 in compose_budget_text(4, 1)

        app.store.max_iterations = None  # unknown → sweep, never a percentage
        app._tick_turn()
        await pilot.pause()
        assert BAR_EMPTY * BAR_CELLS not in app.turn_status.plain_text


def compose_budget_text(budget: int, steps: int) -> str:
    return progress_cells(steps=steps, max_iterations=budget)


@pytest.mark.asyncio
async def test_hints_change_when_something_is_queued() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        await running_with_tool(fake)
        await settle(pilot, 0.15)
        assert "esc 中断" in app.turn_status.plain_text
        assert "插队" not in app.turn_status.plain_text

        fake.push(
            fake.make(
                "prompt.queued",
                {
                    "session": "ses_1",
                    "queue_id": "q1",
                    "position": 0,
                    "priority": 0,
                    "text": "还有一条",
                },
            )
        )
        await settle(pilot, 0.15)
        assert "alt+enter 插队" in app.turn_status.plain_text
        assert "ctrl+x q" in app.turn_status.plain_text


@pytest.mark.asyncio
async def test_completed_holds_ok_for_two_seconds_then_fades_to_faint() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        await running_with_tool(fake)
        await settle(pilot, 0.12)
        fake.push(
            fake.make(
                "turn.finished",
                {"message_id": "m_turn", "reason": "completed", "duration_ms": 18400, "steps": 5},
            )
        )
        await settle(pilot, 0.15)

        assert "完成" in app.turn_status.plain_text
        assert app._fade_timer is not None
        assert app._fade_timer._interval == pytest.approx(2.0)  # the OK flash
        assert app.turn_status._params["faded"] is False

        app._fade_turn_status()  # the one-shot, without waiting two seconds
        await pilot.pause()
        assert app.store.turn_faded is True
        assert "完成" in app.turn_status.plain_text  # one dim line stays
        assert app.fade_timer_pending is False
        assert app.turn_timer_active is False


@pytest.mark.asyncio
async def test_a_long_tool_run_refreshes_one_card_at_one_hertz_only() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        await running_with_tool(fake)
        await settle(pilot, 0.15)
        # The tool row folds by default (one `⚙ …` line): open it to read the
        # live card, exactly what a click / `ctrl+t` does.
        app.transcript.expand_all_runs()
        await pilot.pause()
        # Fake clock: 12 s into the turn *and* into the card.
        app.store.turn_started_at = time.monotonic() - 12
        app.store.parts["t1"].started_at = time.monotonic() - 12
        lines = app.transcript.total_lines
        measured = app.transcript.blocks_measured

        app._tick_turn()  # the whole second moved: this card repaints once
        await pilot.pause()
        assert "bash · 12s" in app.transcript.visible_text(40)
        assert app.transcript.total_lines == lines  # same height, no layout jump
        # Only the touched block is measured again — never the whole flow.
        assert app.transcript.blocks_measured == measured + 1

        # The next nine frames (same whole second) leave the transcript alone.
        for _ in range(9):
            app._tick_turn()
        await pilot.pause()
        assert app.transcript.blocks_measured == measured + 1
        assert app.transcript.total_lines == lines


@pytest.mark.asyncio
async def test_running_card_shows_a_spinner_and_the_last_output_line() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        await running_with_tool(fake)
        await settle(pilot, 0.12)
        app.transcript.expand_all_runs()
        await pilot.pause()
        app.store.turn_started_at = time.monotonic() - 12
        app.store.parts["t1"].started_at = time.monotonic() - 12
        app.store.parts["t1"].output = "compiling…\n\x1b[32mok 42 tests\x1b[0m\r"
        app._tick_turn()
        await pilot.pause()

        text = app.transcript.visible_text(40)
        assert "bash · 12s" in text
        assert any(frame in text for frame in SPINNER_FRAMES)
        assert "ok 42 tests" in text
        assert "\x1b" not in text


@pytest.mark.asyncio
async def test_output_control_characters_are_cleaned_and_lines_are_clipped() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(
            fake.make(
                "message.created",
                {"message": {"id": "m_tool", "session": "ses_1", "role": "assistant"}},
            ),
            fake.make(
                "tool.call",
                {
                    "message_id": "m_tool",
                    "part_id": "t1",
                    "tool": "bash",
                    "input": {"command": "npm test"},
                },
            ),
        )
        await settle(pilot, 0.12)
        app.transcript.expand_all_runs()
        await pilot.pause()
        long_line = "x" * 400
        fake.push(
            fake.make(
                "tool.result",
                {
                    "message_id": "m_tool",
                    "part_id": "t1",
                    "status": "completed",
                    "output": (
                        "\x1b]0;title\x07\x1b[31mred line\x1b[0m\r\n"
                        "progress 10%\rprogress 100%\n"
                        "\ttabbed\n"
                        f"{long_line}\n"
                    ),
                    "duration_ms": 1200,
                },
            )
        )
        await settle(pilot, 0.2)

        text = app.transcript.visible_text(40)
        assert "progress 100%" in text  # the CR overwrite keeps the last write
        assert "progress 10%" not in text
        assert "\x1b" not in text and "\x07" not in text
        assert "red line" in text
        assert "tabbed" in text
        assert long_line not in text  # clipped to one row
        assert "…" in text
        for row in text.splitlines():
            assert cell_len(row) <= app.transcript.size.width


@pytest.mark.asyncio
async def test_a_command_is_capped_at_two_rows() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        command = "cat <<'EOF' > notes.md\nfirst line\nsecond line\nthird line\nEOF"
        fake.push(
            fake.make(
                "message.created",
                {"message": {"id": "m_tool", "session": "ses_1", "role": "assistant"}},
            ),
            fake.make(
                "tool.call",
                {
                    "message_id": "m_tool",
                    "part_id": "t1",
                    "tool": "bash",
                    "input": {"command": command},
                },
            ),
        )
        await settle(pilot, 0.15)
        app.transcript.expand_all_runs()
        await pilot.pause()

        text = app.transcript.visible_text(40)
        assert "cat <<'EOF' > notes.md" in text
        assert "first line" in text
        assert "second line" not in text  # two rows, then the ellipsis
        assert "…" in text


@pytest.mark.asyncio
async def test_a_narrow_terminal_still_fits_the_status_row() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake, size=(64, 30)) as (app, pilot):
        app.store.sessions["ses_1"].model = "deepseek-mainland/deepseek-v4-pro"
        app.store.model_display = {"deepseek-mainland/deepseek-v4-pro": "DeepSeek V4.1 Flash"}
        await running_with_tool(fake)
        await settle(pilot, 0.2)

        width = max(1, app.turn_status.size.width)
        assert cell_len(app.turn_status.plain_text) <= width
        assert "回合进行中" in app.turn_status.plain_text  # the phase survives


@pytest.mark.asyncio
async def test_failure_line_fades_after_the_longer_hold() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        await running_with_tool(fake)
        await settle(pilot, 0.12)
        fake.push(
            fake.make(
                "turn.finished",
                {
                    "message_id": "m_turn",
                    "reason": "error",
                    "duration_ms": 900,
                    "steps": 1,
                    "error": "provider down",
                },
            )
        )
        await settle(pilot, 0.15)
        assert app.turn_status.plain_text.startswith("!")
        assert app._fade_timer is not None
        assert app._fade_timer._interval == pytest.approx(app.DEFAULT_HOLD_SECONDS)
        assert app.turn_timer_active is False


# ------------------------------------------------------------------- helpers
def test_env_budget_is_read_leniently(monkeypatch: pytest.MonkeyPatch) -> None:
    assert env_max_iterations({}) is None
    assert env_max_iterations({"NINI_MAX_ITERATIONS": "8"}) == 8
    assert env_max_iterations({"NINI_MAX_ITERATIONS": " 12 "}) == 12
    assert env_max_iterations({"NINI_MAX_ITERATIONS": "nope"}) is None
    assert env_max_iterations({"NINI_MAX_ITERATIONS": "0"}) is None
    assert env_max_iterations({"NINI_MAX_ITERATIONS": "-3"}) is None
