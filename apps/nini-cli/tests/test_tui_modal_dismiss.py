"""Every modal closes on a scrim click, never on a content click, and Esc.

The web app's dialogs behave like this; the TUI matches it:

* clicking the backdrop (the modal screen outside the box) dismisses;
* clicking the dialog box or a row inside it does not;
* ``Esc`` is the keyboard equivalent;
* the confirm dialog treats a backdrop click as **cancel** — a stray click can
  never delete a session;
* the composed-for key returns to the prompt afterwards.

Also: the inline ``/`` `@` panel collapses on a click elsewhere without losing
the caret.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest
from nini_cli.tui.widgets import (
    AgentsScreen,
    CommandPaletteScreen,
    ConfirmScreen,
    FilesScreen,
    HelpScreen,
    HistorySearchScreen,
    ModelsScreen,
    QueueScreen,
    RenameScreen,
    SessionsScreen,
)
from test_tui_app import FakeClient, tui

pytestmark = pytest.mark.asyncio


def _factories(app: Any) -> list[tuple[str, str, Callable[[], Any]]]:
    session = app.store.sessions[app.store.session_order[0]]
    return [
        ("palette", "#palette", lambda: CommandPaletteScreen(app.keymap)),
        (
            "sessions",
            "#sessions-box",
            lambda: SessionsScreen([session], app.store.active_session),
        ),
        ("models", "#models-box", lambda: ModelsScreen(["echo"], "echo")),
        ("queue", "#queue-box", lambda: QueueScreen([])),
        ("confirm", "#confirm-box", lambda: ConfirmScreen("删除？")),
        ("rename", "#rename-box", lambda: RenameScreen("Today")),
        ("agents", "#agents-box", lambda: AgentsScreen(["nini"], "nini")),
        ("help", "#help-box", lambda: HelpScreen(app.keymap)),
        ("files", "#files-box", lambda: FilesScreen(["a.txt"], ".")),
        ("history", "#history-box", lambda: HistorySearchScreen(["old prompt"])),
    ]


async def test_every_modal_closes_on_a_scrim_click_and_esc() -> None:
    async with tui(FakeClient()) as (app, pilot):
        for name, box_id, factory in _factories(app):
            app.push_screen(factory())
            await pilot.pause()
            assert len(app.screen_stack) == 2, name

            # Content click: stays open.
            await pilot.click(box_id, offset=(2, 1))
            await pilot.pause()
            assert len(app.screen_stack) == 2, f"{name}: a content click must not close"

            # Scrim click: closes, focus goes back to the prompt.
            await pilot.click(offset=(1, 1))
            await pilot.pause()
            assert len(app.screen_stack) == 1, f"{name}: scrim click must close"
            assert app.prompt.has_focus, name

            app.push_screen(factory())
            await pilot.pause()
            await pilot.press("escape")
            await pilot.pause()
            assert len(app.screen_stack) == 1, f"{name}: esc must close"
            assert app.prompt.has_focus, name


async def test_confirm_scrim_click_is_cancel_and_never_deletes() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        session_id = app.store.session_order[0]
        app._confirm_delete(session_id)
        await pilot.pause()
        assert isinstance(app.screen, ConfirmScreen)

        await pilot.click(offset=(1, 1))  # the backdrop, not the box
        await pilot.pause()

        assert len(app.screen_stack) == 1
        assert fake.deleted == []  # no delete was sent
        assert app.store.active_session == session_id


async def test_modal_open_never_leaves_a_hand_behind() -> None:
    from nini_cli.tui.pointer import DEFAULT_SEQUENCE
    from nini_cli.tui.widgets import SessionList

    async with tui(FakeClient()) as (app, pilot):
        from test_tui_app import sidebar_line

        view = app.query_one(SessionList)
        await pilot.hover(view, offset=(3, sidebar_line(view)))
        assert app.pointer.shape == "pointer"
        app.push_screen(HelpScreen(app.keymap))
        await pilot.pause()
        assert app.pointer.shape == "default"
        assert app.pointer.writes[-1] == DEFAULT_SEQUENCE
        await pilot.press("escape")
        await pilot.pause()


async def test_inline_completion_collapses_on_an_outside_click_and_keeps_the_caret() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("/")
        await pilot.pause()
        assert app.file_complete.visible
        draft = app.prompt.text

        await pilot.click(app.transcript, offset=(4, 2))
        await pilot.pause()

        assert app.file_complete.visible is False
        assert app.prompt.has_focus
        assert app.prompt.text == draft
