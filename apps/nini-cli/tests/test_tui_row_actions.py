"""Session-row keys: ``ctrl+d`` delete (T436) and ``ctrl+p`` pin (T450).

The sidebar's ledger rows own two chords, so they live on
:class:`~nini_cli.tui.widgets.SessionList` as widget-scoped priority bindings
(``ctrl+d`` / ``ctrl+p`` are app-global too, so the row version must win while
the ledger has the keyboard) and report a :class:`SessionRowAction` to the app.
Chords, not letters: a plain ``d`` / ``p`` still has to reach the prompt as
prose, which two regressions below pin down. These tests pin the *interaction*:

* ``ctrl+d`` opens a confirm naming the session, saying it is irreversible, and
  showing the loaded message count only when the transcript is in memory;
  cancel sends nothing, confirm sends exactly one ``DELETE``;
* a failed delete keeps the row and reports the error on the status line;
* deleting the **open** session goes back to the list and clears the draft;
* ``ctrl+p`` moves the row into the pinned block above the timeline, unpin puts
  it back where ``updated_at`` says it belongs, and a rejected call rolls back;
* a pinned row claimed by 当前项目 still shows a ``★`` (not colour alone);
* plain ``d`` / ``p`` typed into a focused ledger become a draft, and the row
  chords do nothing while the prompt owns the keyboard;
* ``?`` names both row keys once and the dialog's confirm / cancel keys.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from nini_cli.i18n import t
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.models import SessionData
from nini_cli.tui.session_timeline import (
    SIDEBAR_PINNED,
    SIDEBAR_TIMELINE,
    build_sidebar_sections,
)
from nini_cli.tui.widgets import (
    CommandPaletteScreen,
    ConfirmScreen,
    HelpScreen,
    SessionList,
)

# --------------------------------------------------------------------- helpers
from support import (
    OTHER,
    ROOT,
    PinnableFake,
    SidebarApp,
    UngatedFakeClient,
    fake_client,
    iso,
    row_ids,
    row_titles,
    settle,
    wire,
)
from textual.widgets import Static


class DeletingFake(UngatedFakeClient):
    """Records deletes and can refuse them (404 / 403 / network all raise)."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.delete_fails: str | None = None

    async def delete_session(self, session_id: str) -> None:
        self.deleted.append(session_id)
        if self.delete_fails is not None:
            raise RuntimeError(self.delete_fails)
        self.sessions = [item for item in self.sessions if item["id"] != session_id]


def focused_row(app: NiniTUIApp, session_id: str) -> SessionList:
    """Focus the ledger and put the keyboard cursor on one session row."""

    widget = app.query_one(SessionList)
    widget.focus()
    widget.set_cursor(widget.row_index(session_id))
    return widget


def static_text(screen: Any) -> str:
    """Flatten a screen's ``Static`` copy (Rich ``Text`` renderable → plain)."""

    lines: list[str] = []
    for widget in screen.query(Static):
        rendered = widget.render()
        lines.append(getattr(rendered, "plain", str(rendered)))
    return "\n".join(lines)


def last_notification(app: NiniTUIApp) -> str:
    return str(list(app._notifications)[-1].message)


def notifications_after(app: NiniTUIApp, before: int) -> list[str]:
    return [str(item.message) for item in list(app._notifications)[before:]]


async def confirm_delete(app: NiniTUIApp, pilot: Any) -> None:
    """The safe default is ``否``; ``ctrl+p`` moves to ``是`` before Enter."""

    assert isinstance(app.screen, ConfirmScreen)
    await pilot.press("ctrl+p")
    await pilot.press("enter")
    await settle(pilot, 0.3)


# ----------------------------------------------------------------- T436 delete
@pytest.mark.asyncio
async def test_d_opens_a_confirm_with_the_title_the_count_and_no_undo() -> None:
    fake = DeletingFake()
    async with SidebarApp(fake) as (app, pilot):
        title = app.store.sessions["ses_1"].short_title
        count = app.store.loaded_count("ses_1")
        assert count > 0  # the open session's transcript is in memory

        focused_row(app, "ses_1")
        await pilot.pause()
        await pilot.press("ctrl+d")
        await pilot.pause()

        assert isinstance(app.screen, ConfirmScreen)
        copy = static_text(app.screen)
        assert title in copy
        assert "不可撤销" in copy
        assert t("tui.confirmDelete.count", count=count) in copy
        assert t("tui.confirmDelete.keys") in copy
        assert fake.deleted == []  # nothing is sent before the answer

        await pilot.press("escape")
        await pilot.pause()
        assert not isinstance(app.screen, ConfirmScreen)
        assert fake.deleted == []
        assert "ses_1" in app.store.sessions  # cancelled: the row stays


@pytest.mark.asyncio
async def test_an_unopened_session_gets_no_invented_message_count() -> None:
    fake = DeletingFake(
        sessions=[
            wire("a", title="A", cwd=ROOT, minutes_ago=1),
            wire("b", title="B", cwd=OTHER, minutes_ago=2),
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        assert app.store.has_transcript("b") is False
        focused_row(app, "b")
        await pilot.pause()
        await pilot.press("ctrl+d")
        await pilot.pause()
        copy = static_text(app.screen)
        assert t("tui.confirmDelete", title="B") in copy
        assert "已载入" not in copy
        await pilot.press("escape")
        await pilot.pause()


@pytest.mark.asyncio
async def test_confirming_calls_delete_exactly_once_and_removes_the_row() -> None:
    fake = DeletingFake(
        sessions=[
            wire("a", title="A", cwd=ROOT, minutes_ago=1),
            wire("b", title="B", cwd=OTHER, minutes_ago=2),
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        before = len(app._notifications)
        focused_row(app, "b")
        await pilot.pause()
        await pilot.press("ctrl+d")
        await pilot.pause()
        await confirm_delete(app, pilot)

        assert fake.deleted == ["b"]
        assert "b" not in app.store.sessions
        assert "b" not in [row.id for row in app.query_one(SessionList)._rows]
        assert row_titles(app.query_one(SessionList)) == ["A"]
        assert "已删除" in last_notification(app)
        assert len(notifications_after(app, before)) == 1


@pytest.mark.asyncio
async def test_a_rejected_delete_keeps_the_row_and_reports_the_error() -> None:
    fake = DeletingFake(sessions=[wire("a", title="A", cwd=ROOT, minutes_ago=1)])
    fake.delete_fails = "403 forbidden: deletion refused"
    async with SidebarApp(fake) as (app, pilot):
        before = len(app._notifications)
        focused_row(app, "a")
        await pilot.pause()
        await pilot.press("ctrl+d")
        await pilot.pause()
        await confirm_delete(app, pilot)

        assert fake.deleted == ["a"]  # exactly one attempt
        assert "a" in app.store.sessions  # the row stays
        assert row_titles(app.query_one(SessionList)) == ["A"]
        messages = notifications_after(app, before)
        assert len(messages) == 1
        assert t("tui.deleteFailed", detail="403 forbidden: deletion refused") in messages[0]


@pytest.mark.asyncio
async def test_deleting_the_open_session_returns_to_the_list_and_clears_the_draft() -> None:
    fake = DeletingFake()
    async with SidebarApp(fake) as (app, pilot):
        app.prompt.load_text("a draft that must not survive the delete")
        await pilot.pause()
        focused_row(app, "ses_1")
        await pilot.pause()
        await pilot.press("ctrl+d")
        await pilot.pause()
        await confirm_delete(app, pilot)

        assert fake.deleted == ["ses_1"]
        assert app.store.active_session is None
        assert app.transcript.shows_welcome
        assert app.prompt.text == ""
        assert "ses_1" not in app.store.session_order
        assert "会话已删除" in last_notification(app)


@pytest.mark.asyncio
async def test_a_subagent_row_is_not_deletable_from_the_sidebar() -> None:
    child = wire("ses_child", title="explore", cwd=OTHER, minutes_ago=1)
    child.update({"parent_id": "ses_root", "kind": "subagent"})
    fake = DeletingFake(
        sessions=[
            wire("ses_root", title="root", cwd=ROOT, minutes_ago=1),
            child,
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        before = len(app._notifications)
        focused_row(app, "ses_child")
        await pilot.pause()
        await pilot.press("ctrl+d")
        await pilot.pause()

        assert not isinstance(app.screen, ConfirmScreen)
        assert fake.deleted == []
        assert t("tui.deleteSubagent") in notifications_after(app, before)[-1]


# ------------------------------------------------------------- help panel copy
@pytest.mark.asyncio
async def test_help_names_the_row_keys_and_the_confirm_cancel_keys() -> None:
    async with SidebarApp(fake_client()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("?")
        await pilot.pause()
        assert isinstance(app.screen, HelpScreen)
        copy = static_text(app.screen)

        def keyed(keys: str, description: str) -> bool:
            return any(
                line.startswith(f"{keys} ") and description in line for line in copy.splitlines()
            )

        assert t("tui.help.sidebar") in copy
        assert keyed("ctrl+p", t("tui.help.row.pin"))
        assert keyed("ctrl+d", t("tui.help.row.delete"))
        # `ctrl+d` is the same chord and the same act as the picker's delete:
        # the panel must not list the *delete* twice with two descriptions.
        # (`ctrl+d` also does `half_page_down` in the transcript — different
        # act, different scope, fine.)
        delete_rows = [
            line
            for line in copy.splitlines()
            if line.startswith("ctrl+d ") and t("tui.help.row.delete") in line
        ]
        assert len(delete_rows) == 1
        assert all(not line.endswith(t("tui.action.session.delete")) for line in copy.splitlines())
        # Confirm / cancel: the resolved dialog chords, not a hard-coded pair.
        assert keyed("enter", t("tui.action.dialog.accept"))
        assert keyed("escape", t("tui.action.dialog.close"))
        await pilot.press("escape")
        await pilot.pause()


# ------------------------------------------------------- chords never eat prose
@pytest.mark.asyncio
async def test_plain_d_and_p_in_a_focused_ledger_become_a_draft() -> None:
    """The bug this guard exists for: clicking a row keeps the ledger focused,
    then the next sentence starts with "d" — a plain letter must be prose."""

    fake = PinnableFake(sessions=[wire("a", title="A", cwd=OTHER, minutes_ago=1)])
    async with SidebarApp(fake, root="", open_first=False) as (app, pilot):
        widget = app.query_one(SessionList)
        focused_row(app, "a")  # what a click does: ledger owns the keyboard
        await pilot.pause()
        assert app.focused is widget

        await pilot.press("d", "p", "e", "b", "u", "g")
        await settle(pilot, 0.1)

        assert app.prompt.text == "dpebug"
        assert fake.deleted == []  # no confirm, no DELETE
        assert fake.pinned == []  # no set_pin
        assert not isinstance(app.screen, ConfirmScreen)


@pytest.mark.asyncio
async def test_chords_do_not_reach_the_ledger_while_the_prompt_owns_the_keyboard() -> None:
    """ctrl+d / ctrl+p keep their global meaning in the composer.

    ctrl+d is ``app.exit`` (a draft means "clear it"), ctrl+p opens the command
    palette; neither may touch the highlighted session row.
    """

    fake = PinnableFake(
        sessions=[
            wire("a", title="A", cwd=OTHER, minutes_ago=1),
            wire("b", title="B", cwd=OTHER, minutes_ago=2),
        ]
    )
    async with SidebarApp(fake, root="", open_first=False) as (app, pilot):
        focused_row(app, "b")  # highlight b, then leave the ledger
        app.prompt.focus()
        app.prompt.load_text("keep this draft")
        await pilot.pause()
        assert app.focused is app.prompt

        await pilot.press("ctrl+d")
        await settle(pilot, 0.1)
        # app.exit with a draft clears it; it never deletes a row.
        assert fake.deleted == []
        assert app.prompt.text == ""
        assert app._exiting is False

        await pilot.press("ctrl+p")
        await pilot.pause()
        assert isinstance(app.screen, CommandPaletteScreen)
        assert fake.pinned == []
        await pilot.press("escape")
        await pilot.pause()


# -------------------------------------------------------------------- T450 pin
@pytest.mark.asyncio
async def test_p_moves_the_row_into_the_pinned_block_and_back() -> None:
    fake = PinnableFake(
        sessions=[
            wire("a", title="A", cwd=OTHER, minutes_ago=1),
            wire("b", title="B", cwd=OTHER, minutes_ago=2),
        ]
    )
    async with SidebarApp(fake, root="", open_first=False) as (app, pilot):
        widget = app.query_one(SessionList)
        timeline_before = row_ids(widget, SIDEBAR_TIMELINE)
        assert timeline_before == ["a", "b"]

        focused_row(app, "b")
        await pilot.pause()
        await pilot.press("ctrl+p")
        await settle(pilot, 0.2)

        assert fake.pinned == [("b", True)]
        assert row_ids(widget, SIDEBAR_PINNED) == ["b"]
        assert row_ids(widget, SIDEBAR_TIMELINE) == ["a"]  # never in two blocks
        headers = [row.title for row in widget._rows if row.kind == "header"]
        assert t("tui.sidebar.pinned") in headers
        assert headers.index(t("tui.sidebar.pinned")) < headers.index(t("tui.sidebar.timeline"))
        pinned_line = widget.render_line(widget.line_offset(widget.row_index("b"))).text
        assert "★" in pinned_line  # the pin block's own mark is a glyph

        focused_row(app, "b")
        await pilot.pause()
        await pilot.press("ctrl+p")
        await settle(pilot, 0.2)

        assert fake.pinned == [("b", True), ("b", False)]
        assert row_ids(widget, SIDEBAR_PINNED) == []
        assert row_ids(widget, SIDEBAR_TIMELINE) == timeline_before  # original spot
        assert t("tui.sidebar.pinned") not in [
            row.title for row in widget._rows if row.kind == "header"
        ]


@pytest.mark.asyncio
async def test_a_rejected_pin_rolls_the_row_back() -> None:
    fake = PinnableFake(sessions=[wire("a", title="A", cwd=OTHER, minutes_ago=1)])
    fake.pin_fails = True
    async with SidebarApp(fake, root="", open_first=False) as (app, pilot):
        before = len(app._notifications)
        widget = app.query_one(SessionList)
        focused_row(app, "a")
        await pilot.pause()
        await pilot.press("ctrl+p")
        await settle(pilot, 0.2)

        assert fake.pinned == [("a", True)]  # one attempt, then rollback
        assert app.store.sessions["a"].pinned is False
        assert row_ids(widget, SIDEBAR_PINNED) == []
        assert row_ids(widget, SIDEBAR_TIMELINE) == ["a"]
        assert t("tui.pinFailed", detail="pin rejected") in notifications_after(app, before)[-1]


@pytest.mark.asyncio
async def test_p_without_the_capability_only_toasts() -> None:
    fake = fake_client(sessions=[wire("a", title="A", cwd=OTHER, minutes_ago=1)])
    async with SidebarApp(fake, root="", open_first=False) as (app, pilot):
        before = len(app._notifications)
        focused_row(app, "a")
        await pilot.pause()
        await pilot.press("ctrl+p")
        await pilot.pause()
        assert t("tui.pinUnsupported") in notifications_after(app, before)[-1]


@pytest.mark.asyncio
async def test_a_pinned_row_inside_current_project_keeps_its_star() -> None:
    pinned_at = iso(datetime.now(UTC) - timedelta(minutes=1))
    fake = fake_client(
        sessions=[
            wire("both", title="既是项目又置顶", cwd=ROOT, minutes_ago=1, pinned_at=pinned_at)
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        widget = app.query_one(SessionList)
        assert row_ids(widget, SIDEBAR_PINNED) == []  # mutual exclusion: 当前项目 wins
        index = widget.row_index("both")
        assert index is not None
        line = widget.render_line(widget.line_offset(index)).text
        assert "★" in line  # a glyph, not colour alone
        assert "既是项目又置顶" in line


def test_the_pinned_block_sorts_by_pinned_at_then_updated_at() -> None:
    rows = [
        # Older pin, older update.
        SessionData.from_wire(
            {
                "id": "p1",
                "cwd": OTHER,
                "updated_at": "2026-12-04T09:00:00Z",
                "pinned_at": "2026-12-04T10:00:00Z",
            }
        ),
        # Same pin instant, newer update: should come first.
        SessionData.from_wire(
            {
                "id": "p2",
                "cwd": OTHER,
                "updated_at": "2026-12-04T11:00:00Z",
                "pinned_at": "2026-12-04T10:00:00Z",
            }
        ),
        # The latest pin wins outright, whatever its update time.
        SessionData.from_wire(
            {
                "id": "p3",
                "cwd": OTHER,
                "updated_at": "2026-12-04T08:00:00Z",
                "pinned_at": "2026-12-04T12:00:00Z",
            }
        ),
    ]
    groups = build_sidebar_sections(rows, "", now=datetime(2026, 12, 4, 13, tzinfo=UTC))
    pinned = next(group for group in groups if group.section == SIDEBAR_PINNED)
    assert [row.id for row in pinned.items] == ["p3", "p2", "p1"]


def test_an_empty_pin_block_has_no_header() -> None:
    rows = [SessionData.from_wire(wire("a", title="A", cwd=OTHER, minutes_ago=1))]
    groups = build_sidebar_sections(rows, "", now=datetime.now(UTC))
    assert [group.section for group in groups] == [SIDEBAR_TIMELINE]
