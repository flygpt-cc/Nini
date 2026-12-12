"""``/project`` — one project (and its sessions) at a time in the TUI.

The service half was already merged (``GET /api/projects`` and
``GET /api/sessions?project=<id|path>``, capability ``projects.list``); the TUI
still opened with the machine-wide list and had no way to scope itself.  These
cases pin the client half:

* the picker renders exactly the rows the service returned (``全部项目`` first,
  then ``name (sessions)``, service order untouched);
* ``/project <id>`` / ``/project all`` scope (and un-scope) the list, and every
  page — first page *and* ``before=`` continuations — carries ``project`` so a
  cursor issued inside a filter is never resumed outside it;
* a daemon without ``projects.list`` gets one prompt line and **zero requests**;
* a deleted project (``404 project_not_found``) falls back to all projects and
  says so once;
* the status row names the active filter (中英), and the CLI's ``nini --project``
  keeps its old meaning — the TUI selection only wins while it is set.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import pytest
from nini_cli import i18n
from nini_cli.i18n import t
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.keymap import Keymap
from nini_cli.tui.session_timeline import SessionPage
from nini_cli.tui.widgets import ProjectsScreen, SessionsScreen
from test_tui_app import FakeClient, settle
from textual.widgets import OptionList, Static

pytestmark = pytest.mark.asyncio

PROJECTS: list[dict[str, Any]] = [
    {
        "id": "6a44f17c0000",
        "path": "/Users/me/nini",
        "name": "nini-6a44f17c",
        "remote": "github.com/me/nini",
        "last_used": "2026-12-07T10:00:00Z",
        "sessions": 3,
    },
    {
        "id": "0b12cd340000",
        "path": "/Users/me/web",
        "name": "web-0b12cd34",
        "remote": None,
        "last_used": "2026-12-06T10:00:00Z",
        "sessions": 1,
    },
]


def rows_for(project_id: str, count: int) -> list[dict[str, Any]]:
    # The `cwd` is what the picker's cross-project alignment resolves against
    # (T444): a row files under the project whose root contains it.
    root = "/Users/me/nini" if project_id.startswith("6a44") else "/Users/me/web"
    return [
        {
            "id": f"ses_{project_id}_{index}",
            "title": f"{project_id} 会话 {index}",
            "status": "idle",
            "cwd": root,
            "updated_at": f"2026-12-07T0{index}:00:00Z",
        }
        for index in range(count)
    ]


class NotFound(Exception):
    """Minimal stand-in for ``NiniHTTPError`` (only ``.code`` is read)."""

    def __init__(self, code: str = "project_not_found") -> None:
        super().__init__(code)
        self.code = code
        self.status_code = 404


class ProjectClient(FakeClient):
    """Paged + project-aware protocol double with call recording."""

    def __init__(
        self,
        *,
        projects: list[dict[str, Any]] | None = None,
        capabilities: list[str] | None = None,
    ) -> None:
        self.all_rows = [
            *rows_for("6a44f17c0000", 3),
            *rows_for("0b12cd340000", 1),
        ]
        super().__init__(
            sessions=self.all_rows,
            messages=[],
            last_seq=1,
            capabilities=list(capabilities if capabilities is not None else ["projects.list"]),
        )
        self.project_rows = [dict(item) for item in (projects or PROJECTS)]
        self.page_calls: list[dict[str, Any]] = []
        self.project_calls = 0
        #: A project id whose pages answer ``404 project_not_found``.
        self.vanished: str | None = None

    # -- protocol --------------------------------------------------------
    async def list_projects(self) -> list[dict[str, Any]]:
        self.project_calls += 1
        return [dict(item) for item in self.project_rows]

    async def page_sessions(
        self, limit: int = 30, before: str | None = None, **kwargs: Any
    ) -> dict[str, Any]:
        project = kwargs.get("project")
        # `project_kwarg` distinguishes "sent project=None" from "omitted it" —
        # the unfiltered request must not even carry the parameter.
        self.page_calls.append(
            {
                "limit": limit,
                "before": before,
                "project": project,
                "project_kwarg": "project" in kwargs,
            }
        )
        if project is not None and project == self.vanished:
            raise NotFound()
        rows = [
            row
            for row in self.all_rows
            if (project is None and row["id"].startswith("ses_"))
            or (project is not None and row["id"].startswith(f"ses_{project}_"))
        ]
        return {
            "items": [dict(row) for row in rows[:limit]],
            "pinned": [],
            "has_more": False,
            "next_before": None,
        }


@asynccontextmanager
async def project_tui(
    client: ProjectClient,
    *,
    project: str = "",
    workspace_root: str = "",
) -> AsyncIterator[tuple[NiniTUIApp, Any]]:
    app = NiniTUIApp(
        client=client,
        keymap=Keymap.default(),
        project=project,
        workspace_root=workspace_root,
        reconnect_initial=0.05,
        flush_interval=0.02,
    )
    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        yield app, pilot


async def run_slash(app: NiniTUIApp, pilot: Any, line: str) -> None:
    app.prompt.focus()
    app.prompt.load_text(line)
    await pilot.press("enter")
    await settle(pilot, 0.2)


def option_labels(screen: ProjectsScreen) -> list[str]:
    options = screen.query_one("#projects-list", OptionList)
    return [str(option.prompt) for option in options.options]


def notices(app: NiniTUIApp) -> list[str]:
    """The local system lines, whether a session is open or not."""

    if app.store.active_session:
        return [
            part.text
            for message in app.store.active_messages()
            if message.role == "system"
            for part in app.store.parts_of(message)
            if part.type == "text"
        ]
    return list(app.store.pending_notices)


# ------------------------------------------------------------------ picker
async def test_project_command_opens_picker_with_counts_in_service_order() -> None:
    client = ProjectClient()
    async with project_tui(client) as (app, pilot):
        await run_slash(app, pilot, "/project")

        assert isinstance(app.screen, ProjectsScreen)
        labels = option_labels(app.screen)
        assert labels[0].endswith(t("tui.project.allProjects"))
        assert "nini-6a44f17c (3)" in labels[1]
        assert "web-0b12cd34 (1)" in labels[2]
        # Service order (`last_used DESC`, unused last) is kept verbatim — the
        # picker does not invent a second ordering.
        assert labels[1:] == ["○ nini-6a44f17c (3)", "○ web-0b12cd34 (1)"]
        assert client.project_calls == 1


# ------------------------------------------------------- direct switch / all
async def test_project_id_switches_and_next_page_carries_project() -> None:
    client = ProjectClient()
    async with project_tui(client) as (app, pilot):
        client.page_calls.clear()
        await run_slash(app, pilot, "/project 6a44f17c0000")

        assert client.page_calls[-1]["project"] == "6a44f17c0000"
        assert client.page_calls[-1]["project_kwarg"] is True
        assert app.project_filter_id() == "6a44f17c0000"
        assert set(app.store.session_order) == {
            "ses_6a44f17c0000_0",
            "ses_6a44f17c0000_1",
            "ses_6a44f17c0000_2",
        }
        assert t("tui.project.filter", name="nini-6a44f17c") in app.status_bar.plain_text
        assert any("nini-6a44f17c" in note for note in notices(app))


async def test_project_all_clears_the_filter_and_the_request() -> None:
    client = ProjectClient()
    async with project_tui(client) as (app, pilot):
        await run_slash(app, pilot, "/project 6a44f17c0000")
        assert app.project_filter_id() == "6a44f17c0000"
        client.page_calls.clear()

        await run_slash(app, pilot, "/project all")

        assert app.project_filter_id() is None
        assert client.page_calls[-1]["project"] is None
        assert client.page_calls[-1]["project_kwarg"] is False
        assert t("tui.project.filter", name=t("tui.project.all")) in app.status_bar.plain_text


# -------------------------------------------------------- capability gate
async def test_project_without_capability_prompts_and_sends_no_request() -> None:
    client = ProjectClient(capabilities=[])  # old daemon: no `projects.list`
    async with project_tui(client) as (app, pilot):
        client.page_calls.clear()
        await run_slash(app, pilot, "/project")
        await run_slash(app, pilot, "/project 6a44f17c0000")

        assert app.prompt_notice.visible
        assert t("tui.project.unsupported") in str(app.prompt_notice.render())
        # One line, no picker, and — the point — not one request.
        assert not isinstance(app.screen, ProjectsScreen)
        assert client.project_calls == 0
        assert client.page_calls == []
        assert len(app.screen_stack) == 1


# ------------------------------------------------------------ 404 fallback
async def test_vanished_project_falls_back_to_all_and_notices_once() -> None:
    client = ProjectClient()
    async with project_tui(client) as (app, pilot):
        client.vanished = "6a44f17c0000"
        await run_slash(app, pilot, "/project 6a44f17c0000")

        assert app.project_filter_id() is None
        assert t("tui.project.gone") in "\n".join(notices(app))
        # The fallback list is the machine-wide one again.
        assert {"ses_6a44f17c0000_0", "ses_0b12cd340000_0"} <= set(app.store.session_order)
        assert client.page_calls[-1]["project"] is None

        # A later page never hits the gone project again, so the line is not
        # repeated (and no second 404 is produced).
        before = len(client.page_calls)
        await app._load_session_page(None)
        assert client.page_calls[before]["project"] is None
        assert "\n".join(notices(app)).count(t("tui.project.gone")) == 1


# ------------------------------------------------------------------ paging
async def test_every_page_keeps_the_active_project() -> None:
    client = ProjectClient()
    async with project_tui(client) as (app, pilot):
        await run_slash(app, pilot, "/project 6a44f17c0000")
        client.page_calls.clear()

        first = await app._load_session_page(None)
        second = await app._load_session_page("cursor-2")

        assert isinstance(first, SessionPage) and isinstance(second, SessionPage)
        assert [call["project"] for call in client.page_calls] == [
            "6a44f17c0000",
            "6a44f17c0000",
        ]
        assert all(call["project_kwarg"] for call in client.page_calls)
        assert client.page_calls[1]["before"] == "cursor-2"


# -------------------------------------------------------------- status row
async def test_status_row_names_the_filter_and_all_in_both_languages() -> None:
    client = ProjectClient()
    async with project_tui(client) as (app, pilot):
        try:
            assert "项目：全部" in app.status_bar.plain_text

            await run_slash(app, pilot, "/project 6a44f17c0000")
            assert "项目：nini-6a44f17c" in app.status_bar.plain_text

            i18n.set_language("en", source=i18n.SOURCE_RUNTIME)
            app._refresh_status()
            await pilot.pause()
            assert "Project: nini-6a44f17c" in app.status_bar.plain_text

            await run_slash(app, pilot, "/project all")
            assert "Project: All" in app.status_bar.plain_text
        finally:
            i18n.clear_language()
            app._refresh_status()


# ------------------------------------- CLI `--project` vs the TUI selection
async def test_tui_selection_wins_over_cli_project_until_cleared() -> None:
    client = ProjectClient()
    cli_project = "nini-6a44f17c"
    cli_root = "/Users/me/nini"
    async with project_tui(client, project=cli_project, workspace_root=cli_root) as (app, pilot):
        # The CLI label is a *display* default: the TUI filter still starts at 全部.
        assert app.project == cli_project
        assert app._sidebar_root() == cli_root
        assert t("tui.project.filter", name=t("tui.project.all")) in app.status_bar.plain_text

        await run_slash(app, pilot, "/project 0b12cd340000")

        # The TUI selection now drives the sidebar root and the new-session cwd…
        assert app._sidebar_root() == "/Users/me/web"
        assert app._default_cwd() == "/Users/me/web"
        # …without touching the CLI's own label.
        assert app.project == cli_project

        await pilot.press("ctrl+n")
        await settle(pilot, 0.25)
        assert client.created_cwds[-1] == "/Users/me/web"
        assert client.registered[-1] == "/Users/me/web"

        # Clearing the filter returns to the CLI default, not to nothing.
        await run_slash(app, pilot, "/project all")
        assert app._sidebar_root() == cli_root
        assert app._default_cwd() != "/Users/me/web"
        assert app.project == cli_project


@pytest.mark.parametrize("term", ["nini-6a44f17c", "6a44f17c", "/Users/me/nini"])
async def test_project_term_matches_name_id_prefix_and_path(term: str) -> None:
    client = ProjectClient()
    async with project_tui(client) as (app, pilot):
        await run_slash(app, pilot, f"/project {term}")

        assert app.project_filter_id() == "6a44f17c0000"
        assert client.page_calls[-1]["project"] == "6a44f17c0000"


# ------------------------------------- T444: picker spans every project
def scope_text(screen: SessionsScreen) -> str:
    return str(screen.query_one("#sessions-scope", Static).render())


async def test_picker_spans_every_project_when_one_is_filtered() -> None:
    """`/project A` scopes the sidebar, never the switcher (T444).

    The important half is the cursor: page one of the picker is requested
    **without** `project=` (the store's page and cursor were issued inside the
    filter, so seeding them would splice two scopes), while the sidebar's own
    reader keeps sending its filter on every page.
    """

    client = ProjectClient()
    async with project_tui(client) as (app, pilot):
        await run_slash(app, pilot, "/project 6a44f17c0000")
        client.page_calls.clear()

        app._open_sessions()
        await settle(pilot, 0.25)
        screen = app.screen
        assert isinstance(screen, SessionsScreen)
        # Its own page one: no `project` keyword at all (not even project=None).
        assert client.page_calls == [
            {"limit": 30, "before": None, "project": None, "project_kwarg": False}
        ]
        # Both projects' rows are in the panel…
        assert {row.id for row in screen.timeline.rows} == {
            "ses_6a44f17c0000_0",
            "ses_6a44f17c0000_1",
            "ses_6a44f17c0000_2",
            "ses_0b12cd340000_0",
        }
        # …and the scope line says so, while naming the sidebar's own filter.
        line = scope_text(screen)
        assert t("tui.sessions.scope.all") in line
        assert t("tui.sessions.scope.sidebarNote", name="nini-6a44f17c") in line

        # The sidebar's list is untouched by opening the panel.
        assert set(app.store.session_order) == {
            "ses_6a44f17c0000_0",
            "ses_6a44f17c0000_1",
            "ses_6a44f17c0000_2",
        }

        # Picker continuations stay in the picker's scope…
        await screen._loader("picker-cursor-9")
        assert client.page_calls[-1] == {
            "limit": 30,
            "before": "picker-cursor-9",
            "project": None,
            "project_kwarg": False,
        }
        # …and the sidebar's reader still carries the filter on its next page.
        await app._load_session_page("sidebar-cursor-7")
        assert client.page_calls[-1]["project"] == "6a44f17c0000"
        assert client.page_calls[-1]["before"] == "sidebar-cursor-7"
        # Two scopes, two cursors: neither request ever reused the other's.
        assert [call["project"] for call in client.page_calls] == [
            None,
            None,
            "6a44f17c0000",
        ]


async def test_picker_without_a_filter_reuses_the_store_page() -> None:
    """No filter → the store's page *is* page one of the picker's scope."""

    client = ProjectClient()
    async with project_tui(client) as (app, pilot):
        client.page_calls.clear()
        cursor = app.store.sessions_cursor
        app._open_sessions()
        await settle(pilot, 0.2)
        screen = app.screen
        assert isinstance(screen, SessionsScreen)
        # No request: the startup page is already the all-projects page one.
        assert client.page_calls == []
        assert screen.timeline.cursor == cursor
        assert [row.id for row in screen.timeline.rows] == app.store.session_order
        assert screen.timeline.has_more == app.store.sessions_has_more
        assert scope_text(screen) == t("tui.sessions.scope.all")


# ------------------------------------- T444: picking a foreign session
async def test_picking_another_projects_session_aligns_the_project() -> None:
    """The panel spans every project, so a pick can be foreign to the filter.

    One daemon serves every project (`?project=` filters the list, the snapshot
    route has no project at all), so the session opens on the same connection —
    what must move is the sidebar's context: it is aligned to that session's
    project (never left highlighting the old one) and the status row says so.
    """

    client = ProjectClient()
    async with project_tui(client) as (app, pilot):
        await run_slash(app, pilot, "/project 6a44f17c0000")
        app._open_sessions()
        await settle(pilot, 0.25)
        screen = app.screen
        assert isinstance(screen, SessionsScreen)

        screen.select("ses_0b12cd340000_0")
        await settle(pilot, 0.35)

        # The context moved to the session's project, not to "all projects".
        assert app.project_filter_id() == "0b12cd340000"
        assert t("tui.project.filter", name="web-0b12cd34") in app.status_bar.plain_text
        assert app.store.active_session == "ses_0b12cd340000_0"
        # The transcript really loaded — not a silent blank pane.
        assert app.store.has_transcript("ses_0b12cd340000_0")
        assert t("tui.project.switched", name="web-0b12cd34") in "\n".join(notices(app))
        # The sidebar's list is now that project's page one.
        assert set(app.store.session_order) == {"ses_0b12cd340000_0"}
        assert app._sidebar_root() == "/Users/me/web"


async def test_picking_a_session_of_the_filtered_project_changes_nothing() -> None:
    """The common case costs nothing: same project → no lookup, no reload."""

    client = ProjectClient()
    async with project_tui(client) as (app, pilot):
        await run_slash(app, pilot, "/project 6a44f17c0000")
        app._open_sessions()
        await settle(pilot, 0.25)
        screen = app.screen
        assert isinstance(screen, SessionsScreen)
        client.project_calls = 0
        client.page_calls.clear()

        screen.select("ses_6a44f17c0000_1")
        await settle(pilot, 0.3)

        assert app.project_filter_id() == "6a44f17c0000"
        # No `GET /api/projects`, no page reload: the filter already holds it.
        assert client.project_calls == 0
        assert client.page_calls == []
        assert app.store.active_session == "ses_6a44f17c0000_1"
        assert app.store.has_transcript("ses_6a44f17c0000_1")


async def test_picking_a_session_without_a_project_falls_back_to_all() -> None:
    """An unresolvable `cwd` falls back to 全部项目 and says why (no guessing)."""

    client = ProjectClient()
    orphan = {
        "id": "ses_orphan_0",
        "title": "no project",
        "status": "idle",
        "cwd": "/tmp/nowhere",
        "updated_at": "2026-12-07T09:30:00Z",
    }
    # The page list and the snapshot list are separate copies in the double.
    client.all_rows.append(orphan)
    client.sessions.append(dict(orphan))
    async with project_tui(client) as (app, pilot):
        await run_slash(app, pilot, "/project 6a44f17c0000")
        app._open_sessions()
        await settle(pilot, 0.25)
        screen = app.screen
        assert isinstance(screen, SessionsScreen)

        screen.select("ses_orphan_0")
        await settle(pilot, 0.35)

        assert app.project_filter_id() is None
        assert t("tui.project.filter", name=t("tui.project.all")) in app.status_bar.plain_text
        assert t("tui.sessions.scopeFellBack") in "\n".join(notices(app))
        assert app.store.active_session == "ses_orphan_0"
