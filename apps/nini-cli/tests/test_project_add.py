"""``/project`` → 「＋ 新建项目…」 — registering a root from the TUI.

The service half already exists (``POST /api/workspaces``, capability
``workspaces``, loopback only, idempotent); the picker had no entry for it.
These cases pin the client half:

* the picker grows a **last** row 「＋ 新建项目…」 only when the daemon
  advertises ``workspaces`` (an older daemon keeps exactly the rows it had);
* entering a path posts that path (the adapter speaks
  ``POST /api/workspaces {"path"}``) and the panel selects the registered
  project afterwards;
* a refusal is written **inside** the panel and the panel stays open — the
  ``403 local_only`` sentence, not a raw HTTP status.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import httpx
import pytest
from nini_cli.i18n import t
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.keymap import Keymap
from nini_cli.tui.widgets import ProjectAddScreen, ProjectsScreen
from test_tui_app import settle
from test_tui_projects import PROJECTS, ProjectClient
from textual.widgets import Input, OptionList, Static

pytestmark = pytest.mark.asyncio


class AddProjectClient(ProjectClient):
    """Project picker double that also records registrations."""

    def __init__(self, *, capabilities: list[str] | None = None) -> None:
        super().__init__(
            capabilities=list(
                capabilities if capabilities is not None else ["projects.list", "workspaces"]
            )
        )
        #: Paths handed to ``register_workspace``, in order.
        self.register_calls: list[str] = []
        #: When set, ``register_workspace`` raises it (a refusal to render).
        self.register_error: Exception | None = None

    async def register_workspace(self, path: str) -> dict[str, Any]:
        self.register_calls.append(path)
        if self.register_error is not None:
            raise self.register_error
        row = {
            "id": "prj_added",
            "path": path,
            "name": path.rstrip("/").rsplit("/", 1)[-1],
            "sessions": 0,
            "last_used": "2026-12-08T10:00:00Z",
        }
        self.project_rows.insert(0, row)
        return {"root": dict(row)}


class HTTPError(Exception):
    """Stand-in for ``nini_client.NiniHTTPError`` (only 3 attributes are read)."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.body = {"code": code, "message": message}


@asynccontextmanager
async def add_tui(client: AddProjectClient) -> AsyncIterator[tuple[NiniTUIApp, Any]]:
    app = NiniTUIApp(
        client=client,
        keymap=Keymap.default(),
        project="",
        workspace_root="",
        reconnect_initial=0.05,
        flush_interval=0.02,
    )
    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        yield app, pilot


async def open_add_panel(app: NiniTUIApp, pilot: Any) -> ProjectAddScreen:
    """``/project`` → highlight 「＋ 新建项目…」 → enter."""

    app.prompt.focus()
    app.prompt.load_text("/project")
    await pilot.press("enter")
    await settle(pilot, 0.2)
    assert isinstance(app.screen, ProjectsScreen)
    options = app.screen.query_one("#projects-list", OptionList)
    options.highlighted = len(options.options) - 1
    await pilot.press("enter")
    await settle(pilot, 0.2)
    assert isinstance(app.screen, ProjectAddScreen)
    return app.screen


# ------------------------------------------------------------------ the row
async def test_picker_offers_the_add_row_only_with_workspaces() -> None:
    client = AddProjectClient()
    async with add_tui(client) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("/project")
        await pilot.press("enter")
        await settle(pilot, 0.2)
        options = app.screen.query_one("#projects-list", OptionList)
        ids = [str(option.id) for option in options.options]
        assert ids[-1] == ProjectsScreen.NEW_ID
        assert str(options.options[-1].prompt) == t("tui.project.add")

    older = AddProjectClient(capabilities=["projects.list"])
    async with add_tui(older) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("/project")
        await pilot.press("enter")
        await settle(pilot, 0.2)
        ids = [
            str(option.id) for option in app.screen.query_one("#projects-list", OptionList).options
        ]
        assert ProjectsScreen.NEW_ID not in ids
        assert len(ids) == len(PROJECTS) + 1


# ------------------------------------------------------------ happy path
async def test_entering_a_path_registers_it_and_selects_the_project() -> None:
    client = AddProjectClient()
    async with add_tui(client) as (app, pilot):
        panel = await open_add_panel(app, pilot)
        panel.query_one("#project-add-input", Input).value = "  /Users/me/newrepo  "
        await pilot.press("enter")
        await settle(pilot, 0.3)

        # The trimmed path went out exactly once…
        assert client.register_calls == ["/Users/me/newrepo"]
        # …the panel closed on success and the new project became the filter.
        assert not isinstance(app.screen, ProjectAddScreen)
        assert app.project_filter_id() == "prj_added"
        assert client.page_calls[-1]["project"] == "prj_added"
        assert t("tui.project.filter", name="newrepo") in app.status_bar.plain_text


# ------------------------------------------------------------- refusals
async def test_a_refusal_stays_in_the_panel_and_says_why() -> None:
    client = AddProjectClient()
    client.register_error = HTTPError(
        403, "local_only", "registering a workspace writes to this machine"
    )
    async with add_tui(client) as (app, pilot):
        panel = await open_add_panel(app, pilot)
        panel.query_one("#project-add-input", Input).value = "/Users/me/nope"
        await pilot.press("enter")
        await settle(pilot, 0.3)

        # Still the same panel, with the readable reason inside it.
        assert isinstance(app.screen, ProjectAddScreen)
        error = app.screen.query_one("#project-add-error", Static)
        assert t("tui.project.addLocalOnly") in str(error.render())
        assert client.register_calls == ["/Users/me/nope"]
        # Nothing was selected: the filter is still 全部项目.
        assert app.project_filter_id() is None

        # A blank path is refused locally — no second request.
        app.screen.query_one("#project-add-input", Input).value = "   "
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert isinstance(app.screen, ProjectAddScreen)
        assert t("tui.project.addRequired") in str(
            app.screen.query_one("#project-add-error", Static).render()
        )
        assert client.register_calls == ["/Users/me/nope"]


# ------------------------------------------------------------ the wire
async def test_adapter_posts_the_path_to_workspaces(respx_mock: Any) -> None:
    from nini_cli.tui.client import NiniClientAdapter
    from nini_client import NiniClient

    base = "http://127.0.0.1:4096"
    route = respx_mock.post(f"{base}/api/workspaces").mock(
        return_value=httpx.Response(
            200,
            json={
                "root": {
                    "id": "prj_added",
                    "path": "/Users/me/newrepo",
                    "name": "newrepo",
                }
            },
        )
    )
    adapter = NiniClientAdapter(NiniClient(base, token="tok"))
    try:
        body = await adapter.register_workspace("/Users/me/newrepo")
    finally:
        await adapter.aclose()

    assert route.called
    assert str(route.calls[0].request.url).endswith("/api/workspaces")
    assert json.loads(route.calls[0].request.content) == {"path": "/Users/me/newrepo"}
    assert body["root"]["id"] == "prj_added"
