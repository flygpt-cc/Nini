"""Drag-selection and the copy path (TUI ↔ Web parity).

The contract:

* dragging over the transcript selects the *text under the pointer* (brand tint
  plate, never the terminal's default blue), across messages and tool cards;
* a drag that ends on a tool card never toggles that card (the click that ends
  the drag must not eat the selection);
* ``ctrl+c`` / ``ctrl+shift+c`` with a selection copy and do nothing else — no
  draft clear, no interrupt, no exit; with no selection the old behaviour stays;
* ``<leader>y`` and ``/copy`` copy the selection when there is one, else the
  last assistant reply; the toast counts the characters.
"""

from __future__ import annotations

from typing import Any

import pytest
from nini_cli.tui import palette as pal
from test_tui_app import FakeClient, tui

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def _restore_dark_palette() -> Any:
    yield
    pal.activate("dark")


def card_history() -> list[dict[str, Any]]:
    return [
        {
            "id": "m_user",
            "session": "ses_1",
            "role": "user",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [
                {"id": "p_user", "message_id": "m_user", "type": "text", "text": "run it"}
            ],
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


async def drag(
    pilot: Any, transcript: Any, start_line: int, end_line: int, *, x0: int = 2, x1: int = 14
) -> None:
    pad = int(transcript.styles.padding.top)
    base = int(transcript.scroll_offset.y)
    await pilot.mouse_down(transcript, offset=(x0, start_line - base + pad))
    await pilot.hover(transcript, offset=(x1, end_line - base + pad))
    await pilot.mouse_up(transcript, offset=(x1, end_line - base + pad))
    await pilot.pause()


# ------------------------------------------------------------------ selection
async def test_drag_selects_transcript_text() -> None:
    async with tui(FakeClient()) as (app, pilot):
        transcript = app.transcript
        lines = transcript.plain_lines()
        start = next(index for index, line in enumerate(lines) if "hello from before" in line)
        end = next(index for index, line in enumerate(lines) if "ready when you are" in line)
        await drag(pilot, transcript, start, end, x1=20)

        selected = transcript.selected_text()
        assert "hello from before" in selected
        assert "ready when you are" in selected
        # It is a real Textual selection, not a painted fake.
        assert app.screen.selections


async def test_selection_plate_comes_from_the_palette_not_terminal_blue(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nini_cli.tui.app import NiniTUIApp
    from nini_cli.tui.keymap import Keymap

    class Config:
        def __init__(self, theme: str) -> None:
            self.appearance_theme = theme
            self.appearance_scrollbar = "auto"
            self.warnings: list[str] = []

    for theme, expected in (("dark", pal.DARK.SELECTION), ("light", pal.LIGHT.SELECTION)):
        monkeypatch.setenv("NINI_THEME", theme)
        app = NiniTUIApp(
            client=FakeClient(),
            config=Config(theme),
            keymap=Keymap.default(),
            reconnect_initial=0.05,
            flush_interval=0.02,
        )
        async with app.run_test(size=(110, 34)) as pilot:
            await pilot.pause()
            rich_style = app.screen.get_component_rich_style("screen--selection")
            assert rich_style.bgcolor is not None
            assert rich_style.bgcolor.get_truecolor().hex.lower() == expected.lower()


async def test_dragging_across_a_tool_card_does_not_toggle_it() -> None:
    fake = FakeClient(messages=card_history())
    async with tui(fake) as (app, pilot):
        transcript = app.transcript
        toggles: list[str] = []
        original = app.store.toggle_part

        def spy(part_id: str) -> Any:
            toggles.append(part_id)
            return original(part_id)

        app.store.toggle_part = spy  # type: ignore[method-assign]
        index = next(i for i, block in enumerate(transcript._blocks) if block.cards)
        start = transcript._starts[index]
        await drag(pilot, transcript, start + 1, start + 3)

        assert transcript.selected_text()
        assert toggles == []  # the click that ended the drag did not collapse the card


# ------------------------------------------------------------------ copy
async def test_ctrl_c_copies_the_selection_and_changes_nothing_else() -> None:
    async with tui(FakeClient()) as (app, pilot):
        transcript = app.transcript
        lines = transcript.plain_lines()
        start = next(index for index, line in enumerate(lines) if "hello from before" in line)
        await drag(pilot, transcript, start, start, x0=2, x1=20)
        selected = transcript.selected_text()
        assert "hello from before" in selected
        # Set the draft *before* the drag: a TextArea caret move clears the
        # screen selection (Textual contract), while a copy must not.
        app.prompt.load_text("a draft that must survive")
        await pilot.pause()
        await drag(pilot, transcript, start, start, x0=2, x1=20)
        selected = transcript.selected_text()
        assert "hello from before" in selected

        await pilot.press("ctrl+c")
        await pilot.pause()

        assert app._clipboard == selected
        assert transcript.selected_text() == selected  # copy does not clear it
        assert app.prompt.text == "a draft that must survive"  # not prompt.clear
        assert app._exiting is False  # not app.exit
        assert "已复制" in list(app._notifications)[-1].message


async def test_ctrl_shift_c_copies_without_a_selection() -> None:
    async with tui(FakeClient()) as (app, pilot):
        await pilot.press("ctrl+shift+c")
        await pilot.pause()
        assert "ready when you are" in app._clipboard
        assert app._exiting is False


async def test_plain_ctrl_c_keeps_its_old_meaning_without_a_selection() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.load_text("clear me")
        await pilot.pause()
        await pilot.press("ctrl+c")
        await pilot.pause()
        assert app.prompt.text == ""


async def test_leader_y_prefers_the_selection() -> None:
    async with tui(FakeClient()) as (app, pilot):
        transcript = app.transcript
        lines = transcript.plain_lines()
        start = next(index for index, line in enumerate(lines) if "hello from before" in line)
        await drag(pilot, transcript, start, start, x0=2, x1=20)
        selected = transcript.selected_text()

        app.dispatch("messages.copy")
        await pilot.pause()
        assert app._clipboard == selected


async def test_slash_copy_falls_back_to_the_last_reply() -> None:
    async with tui(FakeClient()) as (app, pilot):
        await app.run_command("copy")
        await pilot.pause()
        assert "ready when you are" in app._clipboard


async def test_slash_copy_prefers_the_selection_and_keeps_focus() -> None:
    async with tui(FakeClient()) as (app, pilot):
        transcript = app.transcript
        lines = transcript.plain_lines()
        start = next(index for index, line in enumerate(lines) if "hello from before" in line)
        await drag(pilot, transcript, start, start, x0=2, x1=20)
        selected = transcript.selected_text()

        await app.run_command("copy")
        await pilot.pause()
        assert app._clipboard == selected
        assert app.prompt.has_focus


async def test_copy_falls_back_to_a_readable_error_when_no_channel_exists(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import nini_cli.tui.clipboard as clipboard

    async with tui(FakeClient()) as (app, pilot):
        def boom(text: str) -> None:
            raise RuntimeError("no clipboard")

        monkeypatch.setattr(app, "copy_to_clipboard", boom)
        monkeypatch.setattr(clipboard, "native_copy", lambda text: None)
        await app.run_command("copy")
        await pilot.pause()
        assert "复制失败" in list(app._notifications)[-1].message
