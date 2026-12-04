"""Background shell jobs: a command that outlives the request that started it.

An interactive terminal (`POST /api/pty`) is the wrong tool for "run this and
tell me when it is done": the client has to hold a WebSocket open, and the
shell dies with the socket. A *job* is the other half — started with one POST,
detached from any connection, its output replayed from a ring buffer and
streamed live on `/ws` as `shell.output`, its exit as `shell.exited`.

That is what `!cmd` in the TUI runs (opencode's shell mode): the prompt is free
again the moment the POST returns, so a `npm run dev` no longer blocks the
conversation, and three long commands can run side by side.

Deliberately **not** persisted. A job is a child of this daemon process: it dies
with it, and `GET /api/shell/jobs` after a restart is honestly empty rather than
a list of corpses.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import signal
import time
import uuid
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nini_core.roots import RootSet

from nini_service.errors import ApiError, not_found
from nini_service.pty import resolve_shell_cwd
from nini_service.stream import Publisher

#: Lines kept per job. Enough for a build log; not enough to grow without bound
#: when `npm run dev` prints for a week.
BUFFER_CHARS = 200_000
#: Concurrent running jobs. A client that starts more is told so, instead of
#: quietly forking the machine to death.
MAX_RUNNING = 16
#: Finished jobs kept for inspection before the oldest is dropped.
KEEP_FINISHED = 40
#: Default wall-clock cap. `timeout` on the request can shorten it, and 0 means
#: "run until it exits or the daemon does".
DEFAULT_TIMEOUT = 0.0


@dataclass
class ShellJob:
    id: str
    command: str
    cwd: str
    session: str | None
    pid: int | None = None
    proc: asyncio.subprocess.Process | None = None
    started_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    exit_code: int | None = None
    #: `running` → `exited`, or `killed` when somebody asked for it (or when
    #: `timeout` expired, which reports `killed` + `timed_out`).
    status: str = "running"
    timed_out: bool = False
    buffer: deque[str] = field(default_factory=deque)
    buffered: int = 0
    pump: asyncio.Task[None] | None = None
    exit_event: asyncio.Event = field(default_factory=asyncio.Event)

    @property
    def running(self) -> bool:
        return self.status == "running" and not self.exit_event.is_set()

    def push_output(self, text: str) -> None:
        self.buffer.append(text)
        self.buffered += len(text)
        while self.buffered > BUFFER_CHARS and self.buffer:
            self.buffered -= len(self.buffer.popleft())

    def output(self) -> str:
        return "".join(self.buffer)

    def snapshot(self) -> dict[str, Any]:
        """The wire shape shared by POST, GET list and GET detail.

        `output` is deliberately absent: the list of jobs is polled, and three
        buffers of 200 KB each is not a list response.
        """

        return {
            "job_id": self.id,
            "command": self.command,
            "cwd": self.cwd,
            "session": self.session,
            "pid": self.pid,
            "status": self.status,
            "exit_code": self.exit_code,
            "timed_out": self.timed_out,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "output_chars": self.buffered,
        }


class ShellJobManager:
    """Start, list, read and kill background commands for one daemon."""

    def __init__(
        self,
        workspace: str | Path,
        stream: Publisher,
        *,
        shell: str | None = None,
        roots: Callable[[], Awaitable[RootSet]] | None = None,
    ) -> None:
        self.workspace = Path(workspace).expanduser().resolve()
        self.stream = stream
        self.shell = shell or os.environ.get("SHELL") or "/bin/sh"
        self._roots = roots
        self._jobs: dict[str, ShellJob] = {}

    # ------------------------------------------------------------------ lifecycle
    async def create(
        self,
        command: str,
        *,
        cwd: str | None = None,
        session: str | None = None,
        timeout: float = DEFAULT_TIMEOUT,
    ) -> ShellJob:
        """Start `command` and return immediately — the caller does not wait.

        The command runs through `$SHELL -c` in `cwd` (validated against the
        same writable roots as an interactive terminal), in its own session so a
        kill takes the whole process group with it.
        """

        text = command.strip()
        if not text:
            raise ApiError(422, "invalid_command", "command must not be empty")
        running = sum(1 for job in self._jobs.values() if job.running)
        if running >= MAX_RUNNING:
            raise ApiError(
                429,
                "too_many_jobs",
                f"{running} background jobs are already running (limit {MAX_RUNNING})",
                extra={"limit": MAX_RUNNING},
            )
        cwd_path = await self._resolve_cwd(cwd)
        job = ShellJob(
            id=f"job_{uuid.uuid4().hex[:16]}",
            command=text,
            cwd=str(cwd_path),
            session=session,
        )
        env = dict(os.environ)
        env.setdefault("TERM", "dumb")
        try:
            job.proc = await asyncio.create_subprocess_exec(
                self.shell,
                "-c",
                text,
                cwd=str(cwd_path),
                env=env,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                start_new_session=True,
            )
        except OSError as exc:
            raise ApiError(
                400, "shell_unavailable", f"cannot start {self.shell!r}: {exc}"
            ) from None
        job.pid = job.proc.pid
        self._jobs[job.id] = job
        self._prune()
        job.pump = asyncio.create_task(self._pump(job, timeout), name=f"shelljob-{job.id}")
        await self._publish("shell.started", job)
        return job

    def get(self, job_id: str) -> ShellJob:
        job = self._jobs.get(job_id)
        if job is None:
            raise not_found(f"no such job: {job_id}")
        return job

    def list(self, *, session: str | None = None) -> list[dict[str, Any]]:
        """Newest first. `session` narrows to one conversation's jobs."""

        jobs = [
            job.snapshot()
            for job in self._jobs.values()
            if session is None or job.session == session
        ]
        jobs.sort(key=lambda item: item["started_at"], reverse=True)
        return jobs

    async def kill(self, job_id: str) -> ShellJob:
        """Stop a job: SIGTERM to the group, SIGKILL after a grace period.

        Killing an already-finished job is not an error — it is a no-op that
        returns the final state, so a UI can offer one "stop" button that never
        has to check first.
        """

        job = self.get(job_id)
        if not job.running:
            return job
        job.status = "killed"
        await self._terminate(job)
        job.exit_event.set()
        return job

    async def stop_all(self) -> None:
        """Daemon shutdown: do not leave orphans behind."""

        for job in list(self._jobs.values()):
            if not job.running:
                continue
            job.status = "killed"
            with contextlib.suppress(Exception):
                await self._terminate(job)
            if job.pump is not None:
                job.pump.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await job.pump

    # ------------------------------------------------------------------ plumbing
    async def _pump(self, job: ShellJob, timeout: float) -> None:
        proc = job.proc
        assert proc is not None and proc.stdout is not None
        deadline = (asyncio.get_running_loop().time() + timeout) if timeout > 0 else None
        code: int | None = None
        try:
            while True:
                try:
                    chunk = await (
                        proc.stdout.read(65536)
                        if deadline is None
                        else asyncio.wait_for(proc.stdout.read(65536), self._left(deadline))
                    )
                except TimeoutError:
                    # `timeout` expired with output still streaming: kill and
                    # report, rather than silently keeping a runaway process.
                    await self._expire(job)
                    break
                if not chunk:
                    # EOF: the child closed or redirected its stdout. It can
                    # still be alive (`exec 1>build.log 2>&1; make` is the usual
                    # shape), so the deadline has to keep applying while we wait
                    # for it. Without that, such a job outlives its own `timeout`
                    # and holds a `running` slot against MAX_RUNNING for good.
                    try:
                        code = await self._await_exit(proc, deadline)
                    except TimeoutError:
                        await self._expire(job)
                    break
                text = chunk.decode("utf-8", "replace")
                job.push_output(text)
                await self._publish("shell.output", job, {"data": text})
            if code is None:
                # Set on every path out of the loop: the process was reaped by
                # `_expire`'s kill, or it exited on its own.
                code = await proc.wait()
        except asyncio.CancelledError:
            raise
        finally:
            with contextlib.suppress(Exception):
                proc.stdout and proc.stdout.close()  # noqa: B015 - best-effort close
        job.exit_code = code
        job.finished_at = time.time()
        if job.status == "running":
            job.status = "exited"
        job.exit_event.set()
        await self._publish(
            "shell.exited",
            job,
            {"exit_code": code, "timed_out": job.timed_out, "status": job.status},
        )

    async def _expire(self, job: ShellJob) -> None:
        """`timeout` ran out: mark it, kill the group, let the caller read the code."""

        job.timed_out = True
        job.status = "killed"
        await self._terminate(job)

    @staticmethod
    async def _await_exit(proc: asyncio.subprocess.Process, deadline: float | None) -> int | None:
        """Wait for exit, but never past `deadline`.

        Raises `asyncio.TimeoutError` when the process is still alive at the
        deadline, so the caller can kill it. With no deadline (`timeout=0`,
        documented as "run until it exits or the daemon does") this is a plain
        `wait()`.
        """

        if deadline is None:
            return await proc.wait()
        return await asyncio.wait_for(proc.wait(), ShellJobManager._left(deadline))

    @staticmethod
    def _left(deadline: float) -> float:
        return max(deadline - asyncio.get_running_loop().time(), 0.001)

    async def _terminate(self, job: ShellJob) -> None:
        proc = job.proc
        if proc is None or proc.returncode is not None:
            return
        for sig, grace in ((signal.SIGTERM, 3.0), (signal.SIGKILL, 2.0)):
            with contextlib.suppress(ProcessLookupError, OSError):
                os.killpg(os.getpgid(proc.pid), sig)
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(proc.wait(), grace)
                return
        with contextlib.suppress(Exception):
            await proc.wait()

    def _prune(self) -> None:
        finished = [job for job in self._jobs.values() if not job.running]
        if len(finished) <= KEEP_FINISHED:
            return
        finished.sort(key=lambda job: job.finished_at or job.started_at)
        for job in finished[: len(finished) - KEEP_FINISHED]:
            self._jobs.pop(job.id, None)

    async def _publish(
        self, type_: str, job: ShellJob, extra: dict[str, Any] | None = None
    ) -> None:
        data = {"job_id": job.id, "command": job.command, "cwd": job.cwd}
        data.update(extra or {})
        with contextlib.suppress(RuntimeError):
            await self.stream.publish(type_, job.session, data)

    async def _resolve_cwd(self, cwd: str | None) -> Path:
        return resolve_shell_cwd(cwd, await self._root_set())

    async def _root_set(self) -> RootSet:
        if self._roots is None:
            return RootSet(self.workspace, ())
        try:
            return await self._roots()
        except Exception:  # noqa: BLE001 - a broken registry must not break shells
            return RootSet(self.workspace, ())


__all__ = ["DEFAULT_TIMEOUT", "MAX_RUNNING", "ShellJob", "ShellJobManager"]
