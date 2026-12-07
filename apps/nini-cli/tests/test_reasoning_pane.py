"""The fixed reasoning pane above the prompt, and the one-row marker it leaves.

The complaint these cases pin down: *a streaming thought must not reflow the
transcript*.  The live text is painted in a five-row window that is always the
same height (idle included), and the transcript keeps only a collapsed marker
row per reasoning part, so neither the reading position nor the composer moves
when the model thinks longer.
"""

from __future__ import annotations

from typing import Any

import pytest
from nini_cli.tui.models import MessageData, PartData
from nini_cli.tui.palette import nini_theme
from nini_cli.tui.reasoning_pane import (
    CROSSFADE_MS,
    PANE_LINES,
    crossfade,
    pane_lines,
    pane_title,
)
from nini_cli.tui.render import render_message
from nini_cli.tui.widgets import ReasoningPane
from rich.console import Console
from test_tui_app import FakeClient, settle, tui


def console(width: int = 70) -> Console:
    return Console(width=width, color_system="truecolor", force_terminal=False, theme=nini_theme())


def reasoning_message(text: str, *, expanded: bool = False) -> tuple[MessageData, PartData]:
    part = PartData(
        id="p_r",
        message_id="m_r",
        type="reasoning",
        text=text,
        expanded=expanded,
    )
    message = MessageData(id="m_r", session="s1", role="assistant", parts=["p_r"])
    return message, part


def row_text(strips: list[Any]) -> list[str]:
    return [strip.text.rstrip() for strip in strips]


# --------------------------------------------------------------- pure layout
def padding(lines: list[str]) -> int:
    return sum(1 for line in lines if line == "")


def test_pane_lines_keeps_the_last_rows_and_pads_to_a_fixed_height() -> None:
    long = "\n".join(f"thought {n}" for n in range(9))
    assert pane_lines(long) == [f"thought {n}" for n in range(4, 9)]
    assert len(pane_lines(long)) == PANE_LINES

    short = "first\nsecond"
    padded = pane_lines(short)
    assert padding(padded) == PANE_LINES - 2
    assert padded[-2:] == ["first", "second"]
    assert len(pane_lines("")) == PANE_LINES


def test_pane_title_names_the_step_only_while_streaming() -> None:
    assert pane_title(2, True) == "▸ 推理 · 第 2 步"
    assert pane_title(7, True) == "▸ 推理 · 第 7 步"
    assert pane_title(2, False) is None
    assert pane_title(None, True) == "▸ 推理 · 第 1 步"


def test_crossfade_holds_previous_until_half_then_shows_current() -> None:
    previous = "\n".join(f"old {n}" for n in range(PANE_LINES))
    current = "\n".join(f"new {n}" for n in range(PANE_LINES))

    assert crossfade(previous, current, 0.0) == pane_lines(previous)
    # Fading out drops the oldest rows but keeps the newest one: placeholders
    # stand in for brightness, and the row count never changes.
    partial = crossfade(previous, current, 0.25)
    assert len(partial) == PANE_LINES
    assert partial[0] == ""
    assert partial[-1] == f"old {PANE_LINES - 1}"

    assert crossfade(previous, current, 0.5) == pane_lines(current)
    assert crossfade(previous, current, 1.0) == pane_lines(current)


# ------------------------------------------------------------- the transcript
def test_a_collapsed_reasoning_block_is_exactly_one_marker_row() -> None:
    body = "first thought\nsecond thought\nthird thought"
    message, part = reasoning_message(body, expanded=False)
    strips, _ = render_message(message, [part], 70, console(), streaming=True)
    rows = row_text(strips)

    markers = [row for row in rows if "thinking" in row]
    assert len(markers) == 1
    assert not any("thought" in row for row in rows), "the transcript still carries the body"
    # The marker's height is independent of the text: five lines read the same.
    five = "\n".join(f"thought {n}" for n in range(5))
    message5, part5 = reasoning_message(five)
    strips5, _ = render_message(message5, [part5], 70, console(), streaming=True)
    assert len(strips5) == len(strips)


# -------------------------------------------------------------- the pane widget
def test_pane_always_paints_five_rows_whatever_the_text_length() -> None:
    pane = ReasoningPane()
    for count in (0, 1, 3, 40):
        text = "\n".join(f"thought {n}" for n in range(count))
        pane.set_reasoning(text, 1, key="p1", now_ms=0)
        lines = pane.visible_lines(0)
        assert len(lines) == PANE_LINES, count
        if count:
            assert lines[0] == "▸ 推理 · 第 1 步"
            assert lines[-1] == f"thought {count - 1}"
        else:
            assert lines == [""] * PANE_LINES


def test_a_step_switch_changes_content_but_not_the_pane_height() -> None:
    pane = ReasoningPane()
    pane.set_reasoning("old a\nold b", 1, key="p1", now_ms=0)
    before = pane.visible_lines(0)

    pane.set_reasoning("new a\nnew b", 2, key="p2", now_ms=0)
    # The first half holds the previous step's rows (only the title moves), so
    # the switch never blanks the pane or changes its height.
    opened = pane.visible_lines(0)
    assert opened[1:] == before[1:]
    assert len(opened) == PANE_LINES
    midway = pane.visible_lines(CROSSFADE_MS // 2)
    assert len(midway) == PANE_LINES
    settled = pane.visible_lines(CROSSFADE_MS + 50)
    assert len(settled) == PANE_LINES
    assert settled != before
    assert any("new" in row for row in settled)


# ------------------------------------------------------------ app wiring
@pytest.mark.asyncio
async def test_pane_mirrors_the_live_step_and_goes_blank_when_the_turn_ends() -> None:
    fake = FakeClient(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(
            fake.make(
                "message.created",
                {"message": {"id": "m_r", "session": "ses_1", "role": "assistant"}},
            ),
            fake.make(
                "part.updated",
                {
                    "message_id": "m_r",
                    "part": {
                        "id": "p_r",
                        "message_id": "m_r",
                        "type": "reasoning",
                        "text": "先读 render.py",
                    },
                },
            ),
            fake.make("turn.started", {"session": "ses_1"}),
        )
        await settle(pilot)
        shown = app.reasoning_pane.visible_lines()
        assert len(shown) == PANE_LINES
        assert shown[0] == "▸ 推理 · 第 1 步"
        assert "先读 render.py" in "\n".join(shown)

        fake.push(fake.make("turn.finished", {"message_id": "m_r", "reason": "completed"}))
        await settle(pilot)
        assert app.reasoning_pane.visible_lines() == [""] * PANE_LINES
