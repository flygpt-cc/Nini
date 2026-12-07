"""File and terminal paths follow the session's project path, not the launch dir.

One rule is pinned here, for every start directory the TUI owns:

* `!cmd` (blocking `run_shell` and background `start_shell_job`) runs in
  ``session.cwd``;
* the PTY behind `run_shell` is created for that same directory;
* `@` completion and `/files` list that directory (``root=`` on the daemon);
* no session → the workspace, exactly like before this rule existed;
* switching sessions changes where **new** shells start, never where a running
  one says it started;
* the shell header shows the directory relative to the project root (the
  project name on the root), so two panes cannot look identical.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import pytest
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.client import NiniClientAdapter
from nini_cli.tui.keymap import Keymap
from nini_cli.tui.paths import cwd_label
from nini_cli.tui.widgets import FilesScreen

pytestmark = pytest.mark.asyncio

WORKSPACE = "/tmp/nini-ws"

SESSIONS: list[dict[str, Any]] = [
    {
        "id": "ses_a",
        "title": "Alpha",
        "status": "idle",
        "model": "echo",
        "cwd": f"{WORKSPACE}/alpha",
        "created_at": "2026-12-07T09:00:00Z",
        "updated_at": "2026-12-07T10:00:00Z",
    },
    {
        "id": "ses_b",
        "title": "Beta",
        "status": "idle",
        "model": "echo",
        "cwd": f"{WORKSPACE}/beta",
        "created_at": "2026-12-07T09:00:00Z",
        "updated_at": "2026-12-07T09:30:00Z",
    },
]


class PathClient:
    """Protocol double with the path-sensitive calls recorded.

    Subclasses add/remove ``run_shell`` or ``start_shell_job`` to choose the
    blocking or background path — ``supports`` is a plain ``hasattr`` check.
    """

    def __init__(
        self,
        *,
        sessions: list[dict[str, Any]] | None = None,
        workspace: str = WORKSPACE,
    ) -> None:
        self.sessions = [dict(item) for item in (SESSIONS if sessions is None else sessions)]
        self.workspace = workspace
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._seq = 1
        self.shell_calls: list[tuple[str, str | None]] = []
        self.jobs: list[tuple[str, str | None, str | None]] = []
        self.searches: list[tuple[str, int, str | None]] = []
        self.trees: list[tuple[str, int, str | None]] = []
        self.created_cwds: list[str | None] = []

    # -- event plumbing --------------------------------------------------
    def make(self, type_: str, data: dict[str, Any], session: str = "ses_a") -> dict[str, Any]:
        self._seq += 1
        return {
            "v": 1,
            "seq": self._seq,
            "ts": "2026-12-07T10:00:01.000Z",
            "type": type_,
            "session": session,
            "data": data,
        }

    async def info(self) -> dict[str, Any]:
        return {"workspace": self.workspace, "protocol": 1, "version": "test"}

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return [dict(item) for item in self.sessions]

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        session = self._session(session_id)
        return {"session": dict(session), "messages": [], "last_seq": self._seq}

    async def create_session(
        self, title: str | None = None, *, model: str | None = None, cwd: str | None = None
    ) -> dict[str, Any]:
        # A created session carries no cwd in this double: the TUI must fall
        # back to the workspace, not to its own process directory.
        self.created_cwds.append(cwd)
        session = {"id": "ses_new", "title": title or "New session", "status": "idle"}
        self.sessions.insert(0, session)
        return dict(session)

    async def register_workspace(self, path: str) -> dict[str, Any]:
        return {"root": {"path": path}}

    async def prompt(self, session_id: str, text: str) -> str:
        return "m_user"

    async def abort(self, session_id: str) -> None:
        return None

    async def resolve_permission(
        self, request_id: str, decision: str, *, scope: str = "once"
    ) -> None:
        return None

    async def relay_status(self) -> dict[str, Any]:
        return {"paired_clients": 0}

    # -- path-sensitive seams -------------------------------------------
    async def files_search(
        self, query: str, limit: int = 10, *, root: str | None = None
    ) -> list[dict[str, Any]]:
        self.searches.append((query, limit, root))
        return [
            {"path": "src/api.py", "kind": "file", "size": 10},
            {"path": "src", "kind": "dir"},
        ]

    async def files_tree(self, path: str = ".", depth: int = 1, *, root: str | None = None) -> Any:
        self.trees.append((path, depth, root))
        return {"children": [{"name": "api.py", "path": "src/api.py", "type": "file"}]}

    async def aclose(self) -> None:
        return None

    def events(self, since: int = 0, *, reconnect: bool = True) -> AsyncIterator[dict[str, Any]]:
        return self._events(since)

    async def _events(self, since: int) -> AsyncIterator[dict[str, Any]]:
        yield {
            "v": 1,
            "seq": 0,
            "ts": "2026-12-07T10:00:00.000Z",
            "type": "server.hello",
            "session": None,
            "data": {"workspace": self.workspace, "protocol": 1},
        }
        while True:
            try:
                event = await asyncio.wait_for(self.queue.get(), 0.02)
            except TimeoutError:
                continue
            yield event

    # -- helpers ---------------------------------------------------------
    def _session(self, session_id: str) -> dict[str, Any]:
        for item in self.sessions:
            if item["id"] == session_id:
                return item
        raise RuntimeError(f"unknown session {session_id}")


class BlockingClient(PathClient):
    """Older daemon: `run_shell` only."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.run_calls: list[tuple[str, str | None]] = []

    async def run_shell(self, command: str, cwd: str | None = None) -> str:
        self.run_calls.append((command, cwd))
        return f"ran {command}\n"


class BackgroundClient(PathClient):
    """Daemon with `shell.background`: `start_shell_job` returns at once."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.started: list[tuple[str, str | None, str | None]] = []

    async def start_shell_job(
        self, command: str, *, cwd: str | None = None, session: str | None = None
    ) -> dict[str, Any]:
        self.started.append((command, cwd, session))
        return {"job_id": f"job_{len(self.started)}", "status": "running"}

    async def kill_shell_job(self, job_id: str) -> dict[str, Any]:
        return {"job_id": job_id, "status": "killed"}


@asynccontextmanager
async def tui(client: Any) -> AsyncIterator[tuple[NiniTUIApp, Any]]:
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


async def type_shell(app: NiniTUIApp, pilot: Any, command: str) -> None:
    app.prompt.focus()
    app.prompt.load_text(f"!{command}")
    await pilot.press("enter")
    await settle(pilot, 0.2)


def flat(text: str) -> str:
    return " ".join(text.split())


# ---------------------------------------------------------------- !cmd paths
async def test_blocking_shell_runs_in_the_session_cwd() -> None:
    fake = BlockingClient()
    async with tui(fake) as (app, pilot):
        assert app.store.active is not None
        assert app.store.active.cwd == f"{WORKSPACE}/alpha"

        await type_shell(app, pilot, "ls -la")

        # The one source: the session's cwd, not `os.getcwd()` and not the
        # daemon's workspace.
        assert fake.run_calls == [("ls -la", f"{WORKSPACE}/alpha")]


async def test_background_job_runs_in_the_session_cwd() -> None:
    fake = BackgroundClient()
    async with tui(fake) as (app, pilot):
        await type_shell(app, pilot, "npm run dev")

        assert fake.started and fake.started[0][1] == f"{WORKSPACE}/alpha"
        assert fake.started[0][2] == "ses_a"


async def test_pty_behind_run_shell_is_created_for_the_session_cwd() -> None:
    """The daemon owns the PTY; `run_shell` must pass the session's directory.

    Returning no ``pty_id`` stops right after ``POST /api/pty`` — the assertion
    is about the cwd the TUI hands over, not about shell output.
    """

    class PtySDK:
        def __init__(self) -> None:
            self.cwds: list[str | None] = []

        async def create_pty(self, cwd: str | None = None, cols: int = 80, rows: int = 24) -> str:
            self.cwds.append(cwd)
            return ""

    sdk = PtySDK()
    adapter = NiniClientAdapter(sdk)  # type: ignore[arg-type]

    output = await adapter.run_shell("ls", cwd=f"{WORKSPACE}/alpha")

    assert output == ""
    assert sdk.cwds == [f"{WORKSPACE}/alpha"]


async def test_no_session_falls_back_to_the_workspace() -> None:
    fake = BlockingClient(sessions=[])
    async with tui(fake) as (app, pilot):
        # Nothing open and nothing to open: the helper says "workspace"…
        assert app.store.active_session is None
        assert app._session_cwd() == WORKSPACE

        # …and `!cmd` still runs there (it opens a fresh session first).
        await type_shell(app, pilot, "pwd")

        assert fake.run_calls == [("pwd", WORKSPACE)]


# ------------------------------------------------------ file listing paths
async def test_at_completion_lists_the_session_cwd() -> None:
    fake = BlockingClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("@")
        await settle(pilot, 0.4)

        assert fake.searches, "completion asked the daemon for files"
        assert fake.searches[0][2] == f"{WORKSPACE}/alpha"

        # `/files` resolves its relative argument against the same directory.
        app.prompt.load_text("/files src")
        await pilot.press("enter")
        await settle(pilot, 0.3)

        assert fake.trees[-1][0] == "src"
        assert fake.trees[-1][2] == f"{WORKSPACE}/alpha"
        assert isinstance(app.screen, FilesScreen)
        assert f"{WORKSPACE}/alpha/src" in " ".join(
            app.screen.query_one("#files-box > Static").render().plain.split()
        )


# ---------------------------------------------------------- switching paths
async def test_switching_sessions_moves_new_shells_but_not_running_ones() -> None:
    fake = BackgroundClient()
    async with tui(fake) as (app, pilot):
        await type_shell(app, pilot, "make a")
        first = app.store.shell_jobs["job_1"]
        first_text = app.store.parts[first.part_id].text
        assert first.cwd == f"{WORKSPACE}/alpha"

        await app.open_session("ses_b")
        await pilot.pause()
        assert app.store.active is not None and app.store.active.cwd == f"{WORKSPACE}/beta"

        await type_shell(app, pilot, "make b")

        assert fake.started[-1][1] == f"{WORKSPACE}/beta"
        second = app.store.shell_jobs["job_2"]
        assert second.cwd == f"{WORKSPACE}/beta"
        # The running job keeps the directory it actually started in — both in
        # the model and in the header the user reads.
        assert app.store.shell_jobs["job_1"] is first
        assert first.cwd == f"{WORKSPACE}/alpha"
        assert app.store.parts[first.part_id].text == first_text


# ------------------------------------------------------------- header labels
async def test_shell_header_shows_the_cwd_relative_to_the_project_root() -> None:
    # Pure label rules first: below the root, on the root, outside it.
    assert cwd_label(f"{WORKSPACE}/src/api", WORKSPACE) == "src/api"
    assert cwd_label(WORKSPACE, WORKSPACE) == "nini-ws"
    assert cwd_label("/elsewhere/project", WORKSPACE) == "/elsewhere/project"
    assert cwd_label("", WORKSPACE) == ""

    nested = [{**SESSIONS[0], "cwd": f"{WORKSPACE}/src/api"}]
    async with tui(BlockingClient(sessions=nested)) as (app, pilot):
        await type_shell(app, pilot, "pwd")
        assert "src/api" in flat(app.transcript.visible_text(40))

    root = [{**SESSIONS[0], "cwd": WORKSPACE}]
    async with tui(BlockingClient(sessions=root)) as (app, pilot):
        await type_shell(app, pilot, "pwd")
        text = flat(app.transcript.visible_text(40))
        # On the root the project name stands in for the relative path.
        assert "nini-ws" in text
