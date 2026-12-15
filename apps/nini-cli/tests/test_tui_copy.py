"""One-key copy: the transcript block under the cursor, raw markdown only.

The contract (TUI ↔ Web parity, "copy this message"):

* ``ctrl+y`` (and ``<leader>y``) copy the block the pointer is on — the raw
  markdown source of its ``text`` parts, never the timestamp, the status stamp,
  a tool card's command / output / duration or a delivery chip;
* with no cursor block the last assistant reply is copied (the old behaviour);
* with nothing at all the toast says「没有可复制的文本」and nothing raises;
* a clipboard that answers ``None`` toasts ``tui.copyFailed``;
* a drag selection still wins, and ``ctrl+c`` still copies it without clearing
  the draft, interrupting the turn or exiting.
"""

from __future__ import annotations

from typing import Any

import pytest
from support import (
    fake_client,
    tui,
)

pytestmark = pytest.mark.asyncio


def card_history() -> list[dict[str, Any]]:
    """One user row + one assistant row whose block also carries a tool card."""

    return [
        {
            "id": "m_user",
            "session": "ses_1",
            "role": "user",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [{"id": "p_user", "message_id": "m_user", "type": "text", "text": "run it"}],
        },
        {
            "id": "m_assistant",
            "session": "ses_1",
            "role": "assistant",
            "created_at": "2026-12-02T10:00:01Z",
            "parts": [
                {
                    "id": "p_text",
                    "message_id": "m_assistant",
                    "type": "text",
                    "text": "Here is the output:",
                },
                {
                    "id": "p_tool",
                    "message_id": "m_assistant",
                    "type": "tool",
                    "tool": "bash",
                    "state": {
                        "status": "completed",
                        "input": {"command": "uv run pytest -q"},
                        "output": "3 passed in 0.21s",
                        "duration_ms": 210,
                    },
                },
            ],
        },
    ]


async def point_at(pilot: Any, transcript: Any, needle: str, *, x: int = 6) -> int:
    """Move the pointer onto the transcript line containing ``needle``."""

    lines = transcript.plain_lines()
    index = next(i for i, line in enumerate(lines) if needle in line)
    padding = int(transcript.styles.padding.top)
    base = int(transcript.scroll_offset.y)
    await pilot.hover(transcript, offset=(x, index - base + padding))
    await pilot.pause()
    return index


def last_toast(app: Any) -> str:
    return str(list(app._notifications)[-1].message)


# ------------------------------------------------------------ the cursor block
async def test_copy_key_copies_the_block_under_the_cursor() -> None:
    async with tui(fake_client()) as (app, pilot):
        # The last reply is the *assistant* row; pointing at the user row must
        # copy that row instead, or the block branch never runs.
        await point_at(pilot, app.transcript, "hello from before")

        app.dispatch("messages.copy")
        await pilot.pause()

        assert app._clipboard == "hello from before"
        assert "已复制 · 17 字" in last_toast(app)


async def test_copy_skips_the_tool_card_inside_the_block() -> None:
    async with tui(fake_client(messages=card_history())) as (app, pilot):
        transcript = app.transcript
        await point_at(pilot, transcript, "Here is the output:")
        app.dispatch("messages.copy")
        await pilot.pause()
        prose = app._clipboard

        # The card line belongs to the same block: the copy must be identical,
        # never the command, its output or the 210ms duration.
        await point_at(pilot, transcript, "uv run pytest")
        app.dispatch("messages.copy")
        await pilot.pause()

        assert prose == "Here is the output:"
        assert app._clipboard == prose
        for rendered in ("uv run pytest", "3 passed", "210", "ms"):
            assert rendered not in prose


# ------------------------------------------------------------------- fallback
async def test_copy_key_falls_back_to_the_last_assistant_reply() -> None:
    async with tui(fake_client()) as (app, pilot):
        assert app.transcript._pointed is None  # the mouse never moved
        app.dispatch("messages.copy")
        await pilot.pause()
        assert "ready when you are" in app._clipboard


async def test_copy_key_says_nothing_to_copy_instead_of_raising() -> None:
    async with tui(fake_client(messages=[])) as (app, pilot):
        app.dispatch("messages.copy")  # must not raise
        await pilot.pause()
        assert "没有可复制的文本" in last_toast(app)
        assert not app._clipboard


async def test_copy_key_reports_a_failed_clipboard_with_copy_failed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import nini_cli.tui.clipboard as clipboard

    async with tui(fake_client()) as (app, pilot):
        await point_at(pilot, app.transcript, "hello from before")

        def boom(text: str) -> None:
            raise RuntimeError("no clipboard")

        monkeypatch.setattr(app, "copy_to_clipboard", boom)
        monkeypatch.setattr(clipboard, "native_copy", lambda text: None)

        app.dispatch("messages.copy")
        await pilot.pause()
        assert "复制失败" in last_toast(app)


async def test_copy_key_counts_characters_not_bytes() -> None:
    messages = [
        {
            "id": "m_user",
            "session": "ses_1",
            "role": "user",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [{"id": "p", "message_id": "m_user", "type": "text", "text": "你好，世界"}],
        }
    ]
    async with tui(fake_client(messages=messages)) as (app, pilot):
        await point_at(pilot, app.transcript, "你好")
        assert len("你好，世界") == 5

        app.dispatch("messages.copy")
        await pilot.pause()

        assert app._clipboard == "你好，世界"
        assert "已复制 · 5 字" in last_toast(app)


# ------------------------------------------------------------- key routing
async def test_ctrl_y_is_the_one_key_shortcut_for_the_copy_action() -> None:
    async with tui(fake_client()) as (app, pilot):
        app.transcript._pointed = None
        await pilot.press("ctrl+y")
        await pilot.pause()
        assert "ready when you are" in app._clipboard

        await point_at(pilot, app.transcript, "hello from before")
        await pilot.press("ctrl+x", "y")  # <leader>y, the opencode chord
        await pilot.pause()
        assert app._clipboard == "hello from before"


async def test_help_and_palette_advertise_the_new_chord() -> None:
    async with tui(fake_client()) as (app, _pilot):
        row = next(item for item in app.keymap.rows() if item[0] == "messages.copy")
        assert row[1] == "ctrl+x y / ctrl+y"
        assert "光标" in row[2]  # the description names the cursor block


async def test_ctrl_c_still_copies_the_selection_and_changes_nothing_else() -> None:
    async with tui(fake_client()) as (app, pilot):
        transcript = app.transcript
        lines = transcript.plain_lines()
        start = next(index for index, line in enumerate(lines) if "hello from before" in line)
        pad = int(transcript.styles.padding.top)
        base = int(transcript.scroll_offset.y)
        app.prompt.load_text("a draft that must survive")
        await pilot.pause()
        await pilot.mouse_down(transcript, offset=(2, start - base + pad))
        await pilot.hover(transcript, offset=(20, start - base + pad))
        await pilot.mouse_up(transcript, offset=(20, start - base + pad))
        await pilot.pause()
        selected = transcript.selected_text()
        assert "hello from before" in selected

        await pilot.press("ctrl+c")
        await pilot.pause()

        assert app._clipboard == selected  # not the block, not the last reply
        assert transcript.selected_text() == selected
        assert app.prompt.text == "a draft that must survive"
        assert app._exiting is False
