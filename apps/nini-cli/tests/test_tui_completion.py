"""Inline completion (`/` and `@`), prompt prefixes (`!`, `#`) and history search.

The service is a protocol double, so these tests pin the *interaction*: which
panel opens, what Tab/Enter insert, what stays in the draft when something goes
wrong. Ranking lives in `apps/nini-service`, rendering in `widgets.py`.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
from nini_cli.tui.app import NiniTUIApp

pytestmark = pytest.mark.asyncio

SESSION: dict[str, Any] = {
    "id": "ses_1",
    "title": "Completion",
    "status": "idle",
    "model": "echo",
    "cwd": "/tmp/nini-ws",
    "created_at": "2026-12-03T09:00:00Z",
    "updated_at": "2026-12-03T10:00:00Z",
}

INDEX: list[dict[str, Any]] = [
    {"path": "src/composer.ts", "kind": "file", "size": 10},
    {"path": "src", "kind": "dir"},
    {"path": "docs/notes.md", "kind": "file", "size": 6},
]

SKILLS: list[dict[str, Any]] = [
    {
        "name": "skill-runner",
        "description": "Run a skill end to end",
        "source": "nini",
        "path": "/home/skills/skill-runner/SKILL.md",
        "triggers": ["skill"],
    },
    {
        "name": "deploy",
        "description": "Ship a build",
        "source": "opencode",
        "path": "/opencode/skills/deploy/SKILL.md",
        "triggers": ["release"],
    },
]


class FakeClient:
    def __init__(self) -> None:
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.prompts: list[tuple[str, str]] = []
        self.aborts: list[str] = []
        self.shells: list[tuple[str, str | None]] = []
        self.shell_error: Exception | None = None
        self.skill_calls = 0
        self.skill_items: list[dict[str, Any]] | None = None
        self._seq = 1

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

    async def snapshot_page(self, session_id: str, limit: int = 50) -> dict[str, Any]:
        return await self.snapshot(session_id)

    async def messages_page(self, session_id: str, limit: int = 50, before: Any = None):
        return {"messages": [], "has_more": False}

    async def prompt(self, session_id: str, text: str) -> str:
        self.prompts.append((session_id, text))
        return "m_user"

    async def abort(self, session_id: str) -> None:
        self.aborts.append(session_id)

    async def resolve_permission(
        self, request_id: str, decision: str, *, scope: str = "once"
    ) -> None:
        return None

    async def relay_status(self) -> dict[str, Any]:
        return {"paired_clients": 0}

    async def files_tree(self, path: str = ".", depth: int = 1) -> Any:
        return {"children": []}

    async def files_search(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        needle = query.strip().lower()
        return [item for item in INDEX if not needle or needle in item["path"].lower()][:limit]

    async def skills(self) -> list[dict[str, Any]]:
        self.skill_calls += 1
        source = self.skill_items if self.skill_items is not None else SKILLS
        return [dict(item) for item in source]

    async def run_shell(self, command: str, cwd: str | None = None) -> str:
        self.shells.append((command, cwd))
        if self.shell_error is not None:
            raise self.shell_error
        return "hi\n"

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


async def settle(pilot: Any, delay: float = 0.25) -> None:
    await asyncio.sleep(delay)
    await pilot.pause()


def option_labels(app: NiniTUIApp) -> list[str]:
    options = app.file_complete.query_one("#file-complete-list").options
    return [str(option.prompt.plain) for option in options if not option.disabled]


def header_labels(app: NiniTUIApp) -> list[str]:
    options = app.file_complete.query_one("#file-complete-list").options
    return [str(option.prompt.plain) for option in options if option.disabled]


def transcript_text(app: NiniTUIApp, lines: int = 30) -> str:
    return app.transcript.visible_text(lines)


# ------------------------------------------------------------------ / command
async def test_slash_lists_commands_with_descriptions_and_caps_at_eight_rows() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("/")
        await settle(pilot, 0.15)
        assert app.file_complete.visible
        assert app.file_complete.mode == "command"
        options = app.file_complete.query_one("#file-complete-list").options
        assert len(options) <= app.file_complete.MAX_ROWS
        labels = option_labels(app)
        assert any(label.startswith("/new") for label in labels)
        assert any("新建会话" in label for label in labels)


async def test_slash_query_filters_and_tab_then_enter_opens_the_model_panel() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("/", "m", "o")
        await settle(pilot, 0.15)
        assert app.file_complete.visible
        assert [label.split()[0] for label in option_labels(app)] == ["/model"]

        await pilot.press("tab")
        await settle(pilot, 0.1)
        assert app.prompt.text == "/model "
        assert not app.file_complete.visible

        await pilot.press("enter")
        await settle(pilot, 0.3)
        from nini_cli.tui.widgets import ModelsScreen

        assert isinstance(app.screen, ModelsScreen)
        await pilot.press("escape")
        await settle(pilot, 0.1)


async def test_arrow_keys_move_the_command_highlight() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("/")
        await settle(pilot, 0.15)
        first = app.file_complete.highlighted()
        await pilot.press("down")
        second = app.file_complete.highlighted()
        assert first is not None and second is not None
        assert first["name"] != second["name"]
        await pilot.press("up")
        assert app.file_complete.highlighted()["name"] == first["name"]


async def test_escape_closes_the_command_panel_and_keeps_slash() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("/", "m")
        await settle(pilot, 0.15)
        assert app.file_complete.visible
        await pilot.press("escape")
        await settle(pilot, 0.1)
        assert not app.file_complete.visible
        assert app.prompt.text == "/m"
        assert app.prompt.has_focus


async def test_unknown_command_keeps_the_draft_and_shows_a_red_line() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("/", "w", "i", "l", "d")
        await settle(pilot, 0.15)
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert app.prompt.text == "/wild"
        assert app.prompt_notice.visible
        assert "未知命令 /wild" in str(app.prompt_notice.render())
        # Typing again clears the line instead of stacking errors.
        await pilot.press("x")
        await pilot.pause()
        assert not app.prompt_notice.visible


# --------------------------------------------------------------- @ skills/files
async def test_at_sk_shows_only_the_skills_group_and_enter_inserts_the_ref() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("@", "s", "k")
        await settle(pilot, 0.4)
        assert app.file_complete.visible
        # Group headers only — the paging footer is a disabled row too.
        assert [label for label in header_labels(app) if label.startswith("—")] == ["— Skills —"]
        labels = option_labels(app)
        assert any("skill-runner" in label for label in labels)
        assert not any("src" in label for label in labels)

        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert app.prompt.text == "@skill:skill-runner "
        assert not app.file_complete.visible


async def test_at_src_lists_files_and_enter_inserts_a_path() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("@", "s", "r", "c")
        await settle(pilot, 0.4)
        assert app.file_complete.visible
        assert any("src/composer.ts" in label for label in option_labels(app))
        # Files first: press Enter on the first selectable row.
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert app.prompt.text.startswith("@src")
        assert app.prompt.text.endswith(" ")


async def test_at_with_empty_query_groups_files_and_skills() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("@")
        await settle(pilot, 0.4)
        assert app.file_complete.visible
        headers = header_labels(app)
        assert "— 文件 —" in headers
        assert "— Skills —" in headers
        options = app.file_complete.query_one("#file-complete-list").options
        assert len(options) <= app.file_complete.MAX_ROWS


async def test_match_skills_ranks_project_and_nini_before_remote() -> None:
    fake = FakeClient()
    fake.skill_items = [
        {"name": "aaa-remote", "description": "remote", "source": "remote-x"},
        {"name": "zzz-project", "description": "project", "source": "project"},
        {"name": "mmm-nini", "description": "nini", "source": "nini"},
    ]
    async with tui(fake) as (app, pilot):
        app._skills = await app._load_skills()
        assert [item["name"] for item in app._skill_matches("")] == [
            "zzz-project",
            "mmm-nini",
            "aaa-remote",
        ]


async def test_skills_are_loaded_lazily_not_at_boot() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        assert fake.skill_calls == 0
        app.prompt.focus()
        await pilot.press("@", "s", "k")
        await settle(pilot, 0.4)
        assert fake.skill_calls == 1


async def test_a_space_after_the_path_closes_the_panel() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("@", "s", "r", "c")
        await settle(pilot, 0.4)
        assert app.file_complete.visible
        await pilot.press("space")
        await settle(pilot, 0.3)
        assert not app.file_complete.visible
        assert app.prompt.text == "@src "


# ----------------------------------------------------------------- compositions
async def test_ime_composition_never_opens_the_panel() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        app.prompt.set_composing(True)
        await pilot.press("/", "m")
        await settle(pilot, 0.3)
        assert not app.file_complete.visible
        app.prompt.set_composing(False)
        await settle(pilot, 0.3)
        assert app.file_complete.visible


# ------------------------------------------------------------- shell & memory
async def test_bang_command_runs_in_the_pty_and_prints_in_the_main_pane() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("!", "e", "c", "h", "o", "space", "h", "i")
        await settle(pilot, 0.1)
        await pilot.press("enter")
        await settle(pilot, 0.4)
        assert fake.shells == [("echo hi", "/tmp/nini-ws")]
        text = transcript_text(app)
        assert "echo hi" in text and "hi" in text
        assert app.prompt.text == ""


async def test_bang_command_refused_cwd_shows_the_hint_and_keeps_cwd() -> None:
    """R4.2: a 403 root_not_allowed becomes one actionable line, not HTTP 403.

    The session's cwd is *not* silently swapped for another root: the user is
    told how to make the directory writable again.
    """
    from nini_cli.tui.client import ShellCwdRefused

    fake = FakeClient()
    fake.shell_error = ShellCwdRefused(hint="nini workspace add /tmp/gone", path="/tmp/gone")
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("!", "l", "s")
        await settle(pilot, 0.1)
        await pilot.press("enter")
        await settle(pilot, 0.4)
        # The full line (the pane ellipsizes long lines, the stored text does not).
        system = [
            app.store.parts[pid].text
            for mid in app.store.messages.get("ses_1", [])
            for pid in app.store.part_order.get(mid, [])
            if app.store.parts[pid].type == "text" and app.store.parts[pid].text.startswith("!")
        ]
        assert system, app.store.messages
        line = system[-1]
        assert "/tmp/gone" in line
        assert "nini workspace add /tmp/gone" in line
        assert "不会自动切换目录" in line
        # The session still points at its own cwd.
        assert app.store.active is not None
        assert str(app.store.active.cwd) == "/tmp/nini-ws"


async def test_hash_note_appends_to_memory_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("#测试结论")
        await pilot.press("enter")
        await settle(pilot, 0.3)
        memory = tmp_path / "MEMORY.md"
        assert memory.read_text(encoding="utf-8").splitlines() == ["测试结论"]
        assert "已记入记忆" in transcript_text(app)
        assert app.prompt.text == ""


# ------------------------------------------------------------------- history
async def test_ctrl_r_searches_history_once_something_was_sent() -> None:
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("remember me")
        await pilot.press("enter")
        await settle(pilot, 0.2)
        await pilot.press("ctrl+r")
        await settle(pilot, 0.2)
        from nini_cli.tui.widgets import HistorySearchScreen

        assert isinstance(app.screen, HistorySearchScreen)
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert app.prompt.text == "remember me"


# ---------------------------------------------------------- shortcut dialogs
async def test_leader_f_opens_the_files_dialog() -> None:
    async with tui(FakeClient()) as (app, pilot):
        await pilot.press("ctrl+x")
        await pilot.press("f")
        await settle(pilot, 0.3)
        from nini_cli.tui.widgets import FilesScreen

        assert isinstance(app.screen, FilesScreen)
        await pilot.press("escape")
        await settle(pilot, 0.1)


async def test_leader_i_explains_the_import() -> None:
    async with tui(FakeClient()) as (app, pilot):
        await pilot.press("ctrl+x")
        await pilot.press("i")
        await settle(pilot, 0.3)
        assert "导入" in transcript_text(app)


# ------------------------------------------------------------------ @ paging
def _many_skills(count: int) -> list[dict[str, Any]]:
    return [
        {"name": f"skill-{index:02d}", "description": "", "source": "opencode"}
        for index in range(count)
    ]


async def test_match_skills_pages_ten_at_a_time() -> None:
    async with tui(FakeClient()) as (app, _pilot):
        app._skills = _many_skills(25)

        first = app._match_skills("", 0)
        assert len(first) == 10, "a page is ten rows"
        assert first[0]["name"] == "skill-00"

        second = app._match_skills("", 1)
        assert len(second) == 10
        assert second[0]["name"] == "skill-10", "page 1 starts at row 11"

        third = app._match_skills("", 2)
        assert [row["name"] for row in third] == [f"skill-{i:02d}" for i in range(20, 25)]
        assert app._match_skills("", 3) == [], "past the end is empty, not a crash"

        assert app._skill_has_more("", 0) is True
        assert app._skill_has_more("", 1) is True
        assert app._skill_has_more("", 2) is False, "the last page has no more"


async def test_scrolling_past_the_last_row_appends_the_next_skills_page() -> None:
    fake = FakeClient()
    fake.skill_items = _many_skills(25)
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("@", "s", "k")
        await settle(pilot, 0.4)
        assert app.file_complete.visible

        skill_labels = [label for label in option_labels(app) if "skill-" in label]
        assert len(skill_labels) == 10, "first page renders ten skill rows"
        assert any("还有 15 个" in label for label in header_labels(app))

        # Nine ↓ reach the last row; the tenth is "past the last row" and must
        # append page 2 (and land on its first skill) instead of wrapping.
        for _ in range(10):
            await pilot.press("down")
            await pilot.pause()

        skill_labels = [label for label in option_labels(app) if "skill-" in label]
        assert len(skill_labels) == 20, "page 2 was appended"
        highlighted = app.file_complete.highlighted()
        assert highlighted is not None and highlighted["name"] == "skill-10"
        assert any("还有 5 个" in label for label in header_labels(app))
