"""TUI `@` completion: popup, navigation, insertion, directories, Esc.

The service is a protocol double (`files_search` returns a fixed index), so the
tests pin the *interaction* — not ranking, which `apps/nini-service` owns.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import pytest
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.widgets import FileCompletePanel, at_token

pytestmark = pytest.mark.asyncio

SESSION: dict[str, Any] = {
    "id": "ses_1",
    "title": "At completion",
    "status": "idle",
    "model": "echo",
    "cwd": "/tmp/nini-ws",
    "created_at": "2026-12-03T09:00:00Z",
    "updated_at": "2026-12-03T10:00:00Z",
}

INDEX: list[dict[str, Any]] = [
    {"path": "src/composer.ts", "kind": "file", "size": 10},
    {"path": "src/components/Composer.tsx", "kind": "file", "size": 20},
    {"path": "src", "kind": "dir"},
    {"path": "src/components", "kind": "dir"},
    {"path": "docs/composer.md", "kind": "file", "size": 6},
    {"path": "README.md", "kind": "file", "size": 5},
]


class FakeClient:
    """Just enough of `TuiClient` for the prompt + completion paths."""

    def __init__(self) -> None:
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.prompts: list[tuple[str, str]] = []
        self.searches: list[tuple[str, int]] = []
        self._seq = 1
        self.search_fails = False
        self.search_delay = 0.0

    def make(self, type_: str, data: dict[str, Any]) -> dict[str, Any]:
        self._seq += 1
        return {
            "v": 1,
            "seq": self._seq,
            "ts": "2026-12-03T10:00:01.000Z",
            "type": type_,
            "session": "ses_1",
            "data": data,
        }

    def push(self, *events: dict[str, Any]) -> None:
        for event in events:
            self.queue.put_nowait(event)

    async def info(self) -> dict[str, Any]:
        return {"workspace": "/tmp/nini-ws", "protocol": 1, "version": "test"}

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return [dict(SESSION)]

    async def create_session(self, title: str | None = None, *, model: str | None = None):
        return {**SESSION, "id": "ses_new", "title": title or "New session"}

    async def delete_session(self, session_id: str) -> None:
        return None

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        return {"session": dict(SESSION), "messages": [], "last_seq": self._seq}

    async def prompt(self, session_id: str, text: str) -> str:
        self.prompts.append((session_id, text))
        return "m_user"

    async def abort(self, session_id: str) -> None:
        return None

    async def resolve_permission(
        self, request_id: str, decision: str, *, scope: str = "once"
    ) -> None:
        return None

    async def relay_status(self) -> dict[str, Any]:
        return {"paired_clients": 0}

    async def files_tree(self, path: str = ".", depth: int = 1) -> Any:
        return {"children": []}

    async def files_search(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        self.searches.append((query, limit))
        if self.search_delay:
            await asyncio.sleep(self.search_delay)
        if self.search_fails:
            return []
        needle = query.strip().lower()
        return [
            item
            for item in INDEX
            if not needle or needle in item["path"].lower() or item["kind"] == "dir"
        ][:limit]

    async def aclose(self) -> None:
        return None

    def events(self, since: int = 0, *, reconnect: bool = True):
        return self._events(since)

    async def _events(self, since: int) -> AsyncIterator[dict[str, Any]]:
        yield {
            "v": 1,
            "seq": 0,
            "ts": "2026-12-03T10:00:00.000Z",
            "type": "server.hello",
            "session": None,
            "data": {"workspace": "/tmp/nini-ws", "protocol": 1},
        }
        while True:
            try:
                event = await asyncio.wait_for(self.queue.get(), 0.02)
            except TimeoutError:
                continue
            yield event


@asynccontextmanager
async def tui(client: FakeClient) -> AsyncIterator[tuple[NiniTUIApp, Any]]:
    from nini_cli.tui.keymap import Keymap

    app = NiniTUIApp(
        client=client,
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
    )
    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        if app.store.session_order:
            await app.open_session(app.store.session_order[0])
            await pilot.pause()
        yield app, pilot


async def settle(pilot: Any, delay: float = 0.2) -> None:
    await asyncio.sleep(delay)
    await pilot.pause()


# ------------------------------------------------------------------ pure unit
async def test_at_token_matches_the_web_rules() -> None:
    assert at_token("@") == (0, "")
    assert at_token("look at @src/") == (8, "src/")
    assert at_token("look at @src/ma") == (8, "src/ma")
    assert at_token("look at @src/ma ") is None
    assert at_token("jerry@example.com") is None
    assert at_token("/files @re") == (7, "re")


# ------------------------------------------------------------------ popup flow
async def test_typing_at_opens_panel_list_of_workspace_files() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("@")
        await settle(pilot, 0.4)
        assert isinstance(app.file_complete, FileCompletePanel)
        assert app.file_complete.visible
        labels = [
            str(option.prompt.plain)
            for option in app.file_complete.query_one("#file-complete-list").options
        ]
        assert any("src/composer.ts" in label for label in labels)
        # Directories are marked as such so drilling down is discoverable.
        assert any("目录" in label for label in labels)
        assert fake.searches and fake.searches[0] == ("", 10)


async def test_typing_after_at_filters_and_escape_keeps_the_draft() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("@")
        await settle(pilot, 0.4)
        assert app.file_complete.visible
        await pilot.press("escape")
        await settle(pilot, 0.1)
        assert not app.file_complete.visible
        assert app.prompt.text == "@"
        assert app.prompt.has_focus

        # Typing continues in the prompt (the panel is docked, not modal) and
        # narrows the query.
        await pilot.press("r", "e")
        await settle(pilot, 0.5)
        assert app.file_complete.visible
        assert app.prompt.text == "@re"
        assert fake.searches[-1] == ("re", 10)


async def test_enter_inserts_at_path_and_closes_the_panel() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("@", "r", "e")
        await settle(pilot, 0.4)
        assert app.file_complete.visible
        # Move onto the file (directories sort first in this fixture).
        items = app.file_complete.items
        file_index = next(index for index, item in enumerate(items) if item["kind"] == "file")
        for _ in range(file_index):
            await pilot.press("down")
        await pilot.pause()
        await pilot.press("enter")
        await settle(pilot, 0.3)
        assert not app.file_complete.visible
        assert app.prompt.text.startswith("@") and app.prompt.text.endswith(" ")
        assert "composer" in app.prompt.text or "README" in app.prompt.text
        assert app.prompt.has_focus
        # The inserted text is plain `@path` — the message protocol is untouched.
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert fake.prompts and fake.prompts[0][1].startswith("@")


async def test_tab_inserts_and_directory_drills_down() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("@", "s", "r", "c")
        await settle(pilot, 0.4)
        assert app.file_complete.visible
        # Move onto the `src` directory row, then Tab accepts it.
        items = app.file_complete.items
        dir_index = next(index for index, item in enumerate(items) if item["kind"] == "dir")
        for _ in range(dir_index):
            await pilot.press("down")
        await pilot.pause()
        await pilot.press("tab")
        await settle(pilot, 0.4)
        assert app.prompt.text.startswith("@src")
        assert app.prompt.text.endswith("/")
        assert app.file_complete.visible, "a directory keeps the panel open"
        assert fake.searches[-1] == ("src/", 10)
        await pilot.press("escape")
        await settle(pilot, 0.1)
        assert app.prompt.text.endswith("/")


async def test_no_matches_is_a_notice_not_a_panel() -> None:
    fake = FakeClient()
    fake.search_fails = True
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("@", "z")
        await settle(pilot, 0.5)
        assert not app.file_complete.visible
        assert app.prompt.text == "@z"


# ------------------------------------------------------------ command parity
async def test_slash_commands_match_the_web_catalogue() -> None:
    from nini_cli.tui.widgets import COMMANDS

    names = [command.name for command in COMMANDS]
    expected = (
        "new",
        "sessions",
        "model",
        "files",
        "terminal",
        "mcp",
        "import",
        "clear",
        "help",
    )
    for name in expected:
        assert name in names, name


async def test_clear_terminal_and_help_commands_behave() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("draft text")
        app.prompt.load_text("/clear")
        await pilot.press("enter")
        await settle(pilot)
        assert app.prompt.text == ""

        app.prompt.load_text("/terminal")
        await pilot.press("enter")
        await settle(pilot)
        assert "内嵌终端尚未实现" in app.transcript.visible_text(20)

        app.prompt.load_text("/help")
        await pilot.press("enter")
        await settle(pilot, 0.2)
        from nini_cli.tui.widgets import HelpScreen

        assert isinstance(app.screen, HelpScreen)
        await pilot.press("escape")
        await settle(pilot, 0.1)
