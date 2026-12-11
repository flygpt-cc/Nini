"""T440 — the project picker has two doors, counts, an empty state and a theme.

What this pins, in the order of the task card:

* ``Ctrl+X p`` **and** ``/project`` open the same :class:`ProjectsScreen`;
* every row carries the project name **and** the service's ``sessions`` count
  (asserted with concrete numbers, not "not empty");
* ``Enter`` on a row switches the TUI's project filter, and the next page is
  requested with that project (the selection drives the query, not just paint);
* no projects (or only zero-session projects) shows the recent-projects hint
  instead of a bare panel;
* the panel paints in both palettes with the shared ``$nini-*`` tokens.

The protocol double is ``test_tui_projects.ProjectClient`` (paged, project
aware, records every page request), so these cases never touch a daemon.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import pytest
from nini_cli.i18n import t
from nini_cli.tui import palette as pal
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.keymap import Keymap
from nini_cli.tui.widgets import ProjectsScreen
from test_tui_app import settle
from test_tui_projects import PROJECTS, ProjectClient, option_labels

pytestmark = pytest.mark.asyncio


class _Config:
    """The slice of :class:`nini_cli.config.Config` the TUI reads."""

    def __init__(self, theme: str = "dark") -> None:
        self.appearance_theme = theme
        self.appearance_scrollbar = "auto"
        self.warnings: list[str] = []


class PinnableProjectClient(ProjectClient):
    """Project-aware double that also advertises contract §32 pin."""

    def __init__(self) -> None:
        super().__init__(capabilities=["projects.list", "sessions.pin"])
        #: ``(session_id, pinned)`` pairs, in call order.
        self.pinned: list[tuple[str, bool]] = []

    async def set_pin(self, session_id: str, *, pinned: bool = True) -> dict[str, Any]:
        self.pinned.append((session_id, pinned))
        row = next(item for item in self.sessions if item["id"] == session_id)
        row["pinned_at"] = "2026-12-07T10:00:00Z" if pinned else None
        return dict(row)


@asynccontextmanager
async def picker_tui(
    client: ProjectClient,
    *,
    theme: str | None = None,
) -> AsyncIterator[tuple[NiniTUIApp, Any]]:
    app = NiniTUIApp(
        client=client,
        config=_Config(theme) if theme else None,
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
    )
    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        yield app, pilot


async def leader_project(app: NiniTUIApp, pilot: Any) -> None:
    """The real chord: ``ctrl+x`` arms the leader, ``p`` opens the picker."""

    app.prompt.focus()
    await pilot.press("ctrl+x")
    await pilot.pause()
    await pilot.press("p")
    await settle(pilot, 0.25)


async def slash_project(app: NiniTUIApp, pilot: Any, line: str = "/project") -> None:
    app.prompt.focus()
    app.prompt.load_text(line)
    await pilot.press("enter")
    await settle(pilot, 0.25)


# --------------------------------------------------------------- two doors
async def test_ctrl_x_p_opens_the_project_picker() -> None:
    async with picker_tui(ProjectClient()) as (app, pilot):
        await leader_project(app, pilot)

        assert isinstance(app.screen, ProjectsScreen)
        labels = option_labels(app.screen)
        assert labels[0].endswith(t("tui.project.allProjects"))
        assert labels[1:] == ["○ nini-6a44f17c (3)", "○ web-0b12cd34 (1)"]


async def test_slash_project_opens_the_same_picker() -> None:
    async with picker_tui(ProjectClient()) as (app, pilot):
        await slash_project(app, pilot)

        assert isinstance(app.screen, ProjectsScreen)


async def test_ctrl_x_p_without_the_capability_prompts_and_sends_nothing() -> None:
    """Old daemon: the action stays bound, but explains itself and does no I/O."""

    client = ProjectClient(capabilities=[])  # no `projects.list`
    async with picker_tui(client) as (app, pilot):
        await leader_project(app, pilot)

        assert app.prompt_notice.visible
        assert t("tui.project.unsupported") in str(app.prompt_notice.render())
        assert not isinstance(app.screen, ProjectsScreen)
        assert client.project_calls == 0


# ------------------------------------------------------- pin moved to ctrl+x s
async def test_ctrl_x_s_still_pins_the_open_session() -> None:
    client = PinnableProjectClient()
    async with picker_tui(client) as (app, pilot):
        await app.open_session("ses_6a44f17c0000_0")
        await pilot.pause()
        app.prompt.focus()
        await pilot.press("ctrl+x")
        await pilot.pause()
        await pilot.press("s")
        await settle(pilot, 0.25)

        assert client.pinned[-1] == ("ses_6a44f17c0000_0", True)
        assert app.keymap.display("session.pin.toggle").startswith("ctrl+x s")
        assert app.keymap.display("project.picker").startswith("ctrl+x p")


# ------------------------------------------------------- name + exact count
async def test_every_row_shows_the_name_and_the_service_count() -> None:
    async with picker_tui(ProjectClient()) as (app, pilot):
        await leader_project(app, pilot)

        rows = option_labels(app.screen)
        # Concrete counts: 3 root sessions on nini, 1 on web (PROJECTS below).
        assert rows[1] == "○ nini-6a44f17c (3)"
        assert rows[2] == "○ web-0b12cd34 (1)"
        assert PROJECTS[0]["sessions"] == 3 and PROJECTS[1]["sessions"] == 1


async def test_a_project_without_a_session_field_still_renders_a_count() -> None:
    client = ProjectClient()
    client.project_rows = [
        {"id": "p_zero", "path": "/Users/me/fresh", "name": "fresh", "last_used": None}
    ]
    async with picker_tui(client) as (app, pilot):
        await leader_project(app, pilot)

        assert option_labels(app.screen)[1] == "○ fresh (0)"


# ----------------------------------------------------------- enter switches
async def test_enter_switches_the_project_and_scopes_the_next_page() -> None:
    client = ProjectClient()
    async with picker_tui(client) as (app, pilot):
        await leader_project(app, pilot)
        from textual.widgets import OptionList

        options = app.screen.query_one("#projects-list", OptionList)
        options.highlighted = 1  # nini-6a44f17c0000
        await pilot.pause()
        client.page_calls.clear()
        await pilot.press("enter")
        await settle(pilot, 0.3)

        assert app.project_filter_id() == "6a44f17c0000"
        assert client.page_calls[-1]["project"] == "6a44f17c0000"
        assert client.page_calls[-1]["project_kwarg"] is True
        assert set(app.store.session_order) == {
            "ses_6a44f17c0000_0",
            "ses_6a44f17c0000_1",
            "ses_6a44f17c0000_2",
        }
        assert t("tui.project.filter", name="nini-6a44f17c") in app.status_bar.plain_text


# ------------------------------------------------------------- empty state
async def test_no_projects_shows_the_recent_projects_hint() -> None:
    client = ProjectClient()
    client.project_rows = []  # daemon answered `{"items": []}`
    # The loaded sessions still name two projects; their `cwd` basename is what
    # the sidebar badges, so the hint reuses that label instead of a new one.
    client.all_rows = [
        {
            "id": "ses_6a44f17c0000_0",
            "title": "nini 会话",
            "status": "idle",
            "cwd": "/Users/me/nini",
            "updated_at": "2026-12-07T08:00:00Z",
        },
        {
            "id": "ses_0b12cd340000_0",
            "title": "web 会话",
            "status": "idle",
            "cwd": "/Users/me/web",
            "updated_at": "2026-12-07T07:00:00Z",
        },
    ]
    async with picker_tui(client) as (app, pilot):
        await leader_project(app, pilot)

        from textual.widgets import Static

        empty = app.screen.query_one("#projects-empty", Static)
        assert empty.display is True
        text = str(empty.render())
        assert t("tui.project.emptyHint", names="nini · web") in text
        # It is guidance, not a fake selectable project row.
        assert len(option_labels(app.screen)) == 1


async def test_zero_session_projects_show_the_empty_sessions_hint() -> None:
    client = ProjectClient()
    client.project_rows = [
        {"id": "p_empty", "path": "/Users/me/empty", "name": "empty", "sessions": 0}
    ]
    client.all_rows = [
        {
            "id": "ses_6a44f17c0000_0",
            "title": "nini 会话",
            "status": "idle",
            "cwd": "/Users/me/nini",
            "updated_at": "2026-12-07T08:00:00Z",
        }
    ]
    async with picker_tui(client) as (app, pilot):
        await leader_project(app, pilot)

        from textual.widgets import Static

        empty = app.screen.query_one("#projects-empty", Static)
        assert empty.display is True
        assert t("tui.project.emptySessions", names="nini") in str(empty.render())
        # The zero-session project is still a real row (it can be selected).
        assert option_labels(app.screen)[1] == "○ empty (0)"


async def test_no_projects_and_no_sessions_says_how_to_add_one() -> None:
    client = ProjectClient()
    client.project_rows = []
    client.all_rows = []
    async with picker_tui(client) as (app, pilot):
        await leader_project(app, pilot)

        from textual.widgets import Static

        empty = app.screen.query_one("#projects-empty", Static)
        assert empty.display is True
        assert t("tui.project.emptyNone") in str(empty.render())


# ------------------------------------------------------------------ themes
@pytest.mark.parametrize("theme", ["dark", "light"])
async def test_picker_paints_with_the_active_palette(
    monkeypatch: pytest.MonkeyPatch, theme: str
) -> None:
    monkeypatch.setenv("NINI_THEME", theme)
    pal.activate(theme)
    try:
        async with picker_tui(ProjectClient(), theme=theme) as (app, pilot):
            await leader_project(app, pilot)

            assert isinstance(app.screen, ProjectsScreen)
            box = app.screen.query_one("#projects-box")
            active = pal.DARK if theme == "dark" else pal.LIGHT
            assert box.styles.background.hex == active.OVERLAY
            assert box.styles.border_top[1].hex == active.BRAND
            # A real frame, not an unstyled blank (title + rows painted).
            svg = app.export_screenshot()
            assert "Projects" in svg or "项目" in svg
    finally:
        pal.activate("dark")
