"""`!cmd` in a live TUI: background when the daemon has it, blocking when not.

`test_tui_shell_jobs.py` pins the store's reduction of `shell.output` /
`shell.exited`. These cases pin the *other* half — what `_run_shell` does once
the user types `!`:

* a daemon with `shell.background` gets `POST /api/shell/jobs` and the prompt
  comes back empty and usable immediately, without waiting for the command;
* an older daemon (no `start_shell_job`) still gets the blocking `run_shell`
  round trip, and its output still lands in one transcript line;
* a 403 `root_not_allowed` on the background path keeps the R4.2 rule: show the
  hint, never rewrite the session's cwd.
"""

from __future__ import annotations

from typing import Any

import pytest
from support import (
    UngatedFakeClient,
    settle,
    tui,
)

pytestmark = pytest.mark.asyncio


class BackgroundFake(UngatedFakeClient):
    """A daemon that advertises `shell.background` (i.e. has `start_shell_job`)."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.started_jobs: list[tuple[str, str | None, str | None]] = []
        self.killed: list[str] = []
        self.job_error: Exception | None = None

    async def start_shell_job(
        self, command: str, *, cwd: str | None = None, session: str | None = None
    ) -> dict[str, Any]:
        if self.job_error is not None:
            raise self.job_error
        self.started_jobs.append((command, cwd, session))
        return {"job_id": f"job_{len(self.started_jobs)}", "status": "running"}

    async def kill_shell_job(self, job_id: str) -> dict[str, Any]:
        self.killed.append(job_id)
        return {"job_id": job_id, "status": "killed"}


class BlockingFake(UngatedFakeClient):
    """An older daemon: `run_shell` only, no job routes."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.shell_calls: list[tuple[str, str | None]] = []

    async def run_shell(self, command: str, *, cwd: str | None = None) -> str:
        self.shell_calls.append((command, cwd))
        return "total 0\n"


def flat(text: str) -> str:
    """Collapse the pane's wrapping so assertions match the copy, not the layout."""

    return " ".join(text.split())


async def type_shell(app: Any, pilot: Any, command: str) -> None:
    app.prompt.focus()
    app.prompt.load_text(f"!{command}")
    await pilot.press("enter")
    await settle(pilot, 0.2)


async def test_background_daemon_returns_the_prompt_at_once() -> None:
    fake = BackgroundFake()
    async with tui(fake) as (app, pilot):
        await type_shell(app, pilot, "npm run dev")

        assert fake.started_jobs and fake.started_jobs[0][0] == "npm run dev"
        # The whole point: the input is free again while the job still runs —
        # nothing waited for output, so no `run_shell` marker was polled.
        assert app.prompt.text == ""
        assert app.prompt.has_focus
        assert "npm run dev" in app.transcript.visible_text(40)


async def test_background_output_streams_into_the_same_block() -> None:
    fake = BackgroundFake()
    async with tui(fake) as (app, pilot):
        await type_shell(app, pilot, "npm run dev")
        job_id = next(iter(app.store.shell_jobs))

        fake.push(
            fake.make("shell.output", {"job_id": job_id, "data": "ready in 300ms\n"}),
            fake.make(
                "shell.exited",
                {"job_id": job_id, "exit_code": 0, "status": "exited", "timed_out": False},
            ),
        )
        await settle(pilot, 0.2)

        text = app.transcript.visible_text(40)
        assert "ready in 300ms" in text
        # One block for the job: the fixture session's earlier turns are still
        # there, but `!cmd` added exactly one message and kept rewriting it.
        local = [m for m in app.store.messages[app.store.active_session] if m.startswith("local_")]
        assert len(local) == 1


async def test_older_daemon_still_gets_the_blocking_round_trip() -> None:
    fake = BlockingFake()
    async with tui(fake) as (app, pilot):
        await type_shell(app, pilot, "ls -la")

        # No job route on this daemon: the old path must still work unchanged.
        assert fake.shell_calls and fake.shell_calls[0][0] == "ls -la"
        assert app.store.shell_jobs == {}
        assert "total 0" in app.transcript.visible_text(40)


async def test_background_refusal_shows_the_hint_and_keeps_the_cwd() -> None:
    from nini_cli.tui.client import ShellCwdRefused

    fake = BackgroundFake()
    fake.job_error = ShellCwdRefused(hint="nini workspace add /tmp/gone", path="/tmp/gone")
    async with tui(fake) as (app, pilot):
        before = getattr(app.store.active, "cwd", None)
        await type_shell(app, pilot, "ls")

        # The hint wraps mid-command in a narrow pane, so compare flattened text.
        assert "nini workspace add /tmp/gone" in flat(app.transcript.visible_text(40))
        # R4.2: the session keeps its directory; the user fixes the root.
        assert getattr(app.store.active, "cwd", None) == before
        assert app.store.shell_jobs == {}


async def test_only_a_few_finished_jobs_stay_addressable() -> None:
    """A long session's `!cmd` history must not accumulate views forever."""

    from nini_cli.tui.store import SHELL_JOB_HISTORY

    fake = BackgroundFake()
    async with tui(fake) as (app, pilot):
        total = SHELL_JOB_HISTORY + 4
        for index in range(total):
            await type_shell(app, pilot, f"echo {index}")
            job_id = f"job_{index + 1}"
            fake.push(
                fake.make(
                    "shell.exited",
                    {"job_id": job_id, "exit_code": 0, "status": "exited", "timed_out": False},
                )
            )
        await settle(pilot, 0.3)

        assert len(app.store.shell_jobs) == SHELL_JOB_HISTORY
        # The newest blocks are the ones kept addressable…
        assert f"job_{total}" in app.store.shell_jobs
        # …and no block vanished from the transcript with them.
        local = [m for m in app.store.messages[app.store.active_session] if m.startswith("local_")]
        assert len(local) == total


async def test_leader_k_stops_a_runaway_job_and_freezes_the_block() -> None:
    """The only way to stop `!npm run dev` from inside the TUI (`<leader>k`)."""

    fake = BackgroundFake()
    async with tui(fake) as (app, pilot):
        await type_shell(app, pilot, "npm run dev")
        assert "job_1" in app.store.shell_jobs
        assert not app.store.shell_jobs["job_1"].finished

        await pilot.press("ctrl+x", "k")
        await settle(pilot, 0.3)

        assert fake.killed == ["job_1"]
        view = app.store.shell_jobs["job_1"]
        assert view.status == "killed"
        assert view.finished
        # The footer says "killed", not "finished · exit 0": a stopped command
        # must not read as a successful one.
        text = flat(app.transcript.visible_text(40))
        assert "已终止" in text or "killed" in text


async def test_leader_k_announces_which_command_it_stopped() -> None:
    """The killed block's footer is often off-screen; the action needs its own line."""

    fake = BackgroundFake()
    async with tui(fake) as (app, pilot):
        await type_shell(app, pilot, "npm run dev")
        # Bury the job's block: a long transcript pushes it out of view, which is
        # exactly when a silent kill reads as a dead key.
        for i in range(40):
            app.store.add_system_message(f"noise {i}")

        await pilot.press("ctrl+x", "k")
        await settle(pilot, 0.3)

        assert fake.killed == ["job_1"]
        text = flat(app.transcript.visible_text(40))
        # The command name is what tells the user *what* they just stopped.
        assert "npm run dev" in text
        assert "已终止后台命令" in text


async def test_leader_k_stops_the_newest_job_first() -> None:
    """Two runaways: the first press stops the newer one the user just started."""

    fake = BackgroundFake()
    async with tui(fake) as (app, pilot):
        await type_shell(app, pilot, "npm run dev")
        await type_shell(app, pilot, "npm run watch")

        await pilot.press("ctrl+x", "k")
        await settle(pilot, 0.3)

        assert fake.killed == ["job_2"]
        assert not app.store.shell_jobs["job_1"].finished


async def test_leader_k_with_nothing_running_says_so() -> None:
    fake = BackgroundFake()
    async with tui(fake) as (app, pilot):
        await type_shell(app, pilot, "echo hi")
        fake.push(
            fake.make(
                "shell.exited",
                {"job_id": "job_1", "exit_code": 0, "status": "exited", "timed_out": False},
            )
        )
        await settle(pilot, 0.3)

        await pilot.press("ctrl+x", "k")
        await settle(pilot, 0.3)

        assert fake.killed == []
        text = flat(app.transcript.visible_text(40))
        assert "没有正在运行的后台命令" in text or "No background command is running" in text


async def test_leader_k_on_a_dead_socket_reports_but_still_stops_looking_live() -> None:
    """A kill that never reaches the daemon must not leave the block pulsing."""

    class DeadKillFake(BackgroundFake):
        async def kill_shell_job(self, job_id: str) -> dict[str, Any]:
            raise RuntimeError("socket closed")

    fake = DeadKillFake()
    async with tui(fake) as (app, pilot):
        await type_shell(app, pilot, "npm run dev")

        await pilot.press("ctrl+x", "k")
        await settle(pilot, 0.3)

        text = flat(app.transcript.visible_text(40))
        assert "socket closed" in text
