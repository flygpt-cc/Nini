"""The OSC 22 pointer state machine, driven through the real app.

One classifier decides the shape from the widget under the pointer, so the only
way to write is a *flip*:

    default → text (prompt) → default (blank tail) → pointer (session row)
            → text (prose) → pointer (tool card) → text (prose)

Sliding inside the same row/card writes nothing; opening a modal, losing app
focus and exiting restore ``default``; closing a modal re-classifies the widget
under the unchanged pointer position.

Prose is an I-beam, not an arrow: it is selectable text, which is what Web says
with ``cursor: text`` over a paragraph.  The arrow is the bare canvas — the
blank tail under the last block, the status bar, a disabled row.
"""

from __future__ import annotations

from typing import Any

import pytest
from nini_cli.tui.pointer import DEFAULT_SEQUENCE, POINTER_SEQUENCE, TEXT_SEQUENCE
from nini_cli.tui.widgets import CommandPaletteScreen, SessionList
from support import (
    fake_client,
    sidebar_line,
    tui,
)

pytestmark = pytest.mark.asyncio


def card_history() -> list[dict[str, Any]]:
    return [
        {
            "id": "m_a",
            "session": "ses_1",
            "role": "assistant",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [
                {"id": "p_a", "message_id": "m_a", "type": "text", "text": "some prose here"},
                {
                    "id": "p_tool",
                    "message_id": "m_a",
                    "type": "tool",
                    "tool": "bash",
                    "state": {
                        "status": "completed",
                        "input": {"command": "ls"},
                        "output": "a.txt",
                        "duration_ms": 3,
                    },
                },
            ],
        }
    ]


def card_offset(app: Any) -> tuple[int, int]:
    transcript = app.transcript
    index = next(i for i, block in enumerate(transcript._blocks) if block.cards)
    block = transcript._blocks[index]
    first_line = block.cards[0][1]  # (part id, start, end)
    y = (
        transcript._starts[index]
        + first_line
        - int(transcript.scroll_offset.y)
        + int(transcript.styles.padding.top)
    )
    return 4, y


async def test_pointer_writes_only_on_flips_across_regions() -> None:
    async with tui(fake_client(messages=card_history())) as (app, pilot):
        transcript = app.transcript
        card_x, card_y = card_offset(app)
        assert 0 <= card_y < transcript.size.height

        await pilot.hover(app.prompt, offset=(3, 0))
        await pilot.hover(transcript, offset=(5, 1))  # prose (below the header)
        view = app.query_one(SessionList)
        await pilot.hover(view, offset=(4, sidebar_line(view)))
        await pilot.hover(transcript, offset=(5, 1))
        await pilot.hover(transcript, offset=(card_x, card_y))
        await pilot.hover(transcript, offset=(5, 1))
        await pilot.hover(app.prompt, offset=(3, 0))

        assert app.pointer.writes == [
            TEXT_SEQUENCE,
            POINTER_SEQUENCE,
            TEXT_SEQUENCE,
            POINTER_SEQUENCE,
            TEXT_SEQUENCE,
        ]
        assert app.pointer.shape == "text"


async def test_sliding_inside_the_same_target_writes_nothing() -> None:
    async with tui(fake_client(messages=card_history())) as (app, pilot):
        row = app.query_one(SessionList)
        top = sidebar_line(row)
        await pilot.hover(row, offset=(3, top))
        before = len(app.pointer.writes)
        await pilot.hover(row, offset=(7, top + 1))
        await pilot.hover(row, offset=(9, top))
        assert len(app.pointer.writes) == before

        card_x, card_y = card_offset(app)
        await pilot.hover(app.transcript, offset=(card_x, card_y))
        before = len(app.pointer.writes)
        await pilot.hover(app.transcript, offset=(card_x + 3, card_y))
        assert len(app.pointer.writes) == before


async def test_modal_resets_and_closing_reclassifies_the_same_position() -> None:
    async with tui(fake_client()) as (app, pilot):
        # Park the pointer on the prompt, then open a modal with the keyboard.
        await pilot.hover(app.prompt, offset=(3, 0))
        assert app.pointer.shape == "text"

        app.push_screen(CommandPaletteScreen(app.keymap))
        await pilot.pause()
        assert app.pointer.shape == "default"

        # The pointer stayed on the composer: closing re-classifies it.
        await pilot.press("escape")
        await pilot.pause()
        assert app.pointer.shape == "text"
        assert app.pointer.writes[-1] == TEXT_SEQUENCE

        # While the pointer is over dialog rows the shape is a hand; closing
        # with the pointer parked there leaves the arrow (that spot is prose).
        app.push_screen(CommandPaletteScreen(app.keymap))
        await pilot.pause()
        options = app.screen.query_one("#palette-options")
        await pilot.hover(options, offset=(3, 1))
        assert app.pointer.shape == "pointer"
        await pilot.press("escape")
        await pilot.pause()
        assert app.pointer.shape == "default"


async def test_app_blur_and_unmount_restore_the_default_cursor() -> None:
    async with tui(fake_client()) as (app, pilot):
        view = app.query_one(SessionList)
        await pilot.hover(view, offset=(3, sidebar_line(view)))
        assert app.pointer.shape == "pointer"
        app.post_message(_app_blur())
        await pilot.pause()
        assert app.pointer.shape == "default"
        assert app.pointer.writes[-1] == DEFAULT_SEQUENCE


def _app_blur() -> Any:
    from textual import events

    return events.AppBlur()
