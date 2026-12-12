"""PTY sessions: stdlib `pty` + a real shell, bridged to WebSocket clients.

`POST /api/pty` allocates a pseudo-terminal; `WS /api/pty/{id}` forwards text
frames both ways and accepts `{"resize": {"cols": n, "rows": m}}`. Output is also
mirrored into the event stream as `pty.data` (base64) and the child's exit as
`pty.exit`, so a client that only listens on `/ws` never misses the lifecycle.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import fcntl
import os
import pty
import signal
import struct
import subprocess
import termios
import time
import uuid
from collections import deque
from collections.abc import Awaitable, Callable, Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nini_core.roots import RootNotAllowed, RootSet

from nini_service.errors import ApiError, forbidden
from nini_service.stream import Publisher

BUFFER_CHARS = 256 * 1024


@dataclass
class PtyHandle:
    id: str
    pid: int
    master_fd: int
    proc: subprocess.Popen[bytes]
    cols: int
    rows: int
    cwd: str
    # Wall clock, used by `GET /api/activity` ("running since 12:04").
    started_at: float = field(default_factory=time.time)
    viewers: set[asyncio.Queue[str | None]] = field(default_factory=set)
    buffer: deque[str] = field(default_factory=deque)
    buffered: int = 0
    exit_code: int | None = None
    exit_published: bool = False
    exit_event: asyncio.Event = field(default_factory=asyncio.Event)
    pump: asyncio.Task[None] | None = None

    def snapshot(self) -> str:
        return "".join(self.buffer)

    def push_output(self, text: str) -> None:
        self.buffer.append(text)
        self.buffered += len(text)
        while self.buffered > BUFFER_CHARS and self.buffer:
            self.buffered -= len(self.buffer.popleft())
        for viewer in list(self.viewers):
            viewer.put_nowait(text)


class PtyManager:
    """Shell sessions, one per `POST /api/pty`.

    TODO(contract §30): a PTY is **not** linked to a chat session — `PtyHandle`
    carries no session id and `POST /api/pty` does not take one — so
    `DELETE /api/sessions/{id}` cannot know "which terminal belongs to this
    conversation" without guessing by cwd (wrong: several sessions share one
    workspace). Closing them together needs an explicit `session` field on
    `POST /api/pty` plus a contract change, not a heuristic here.
    """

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
        # R1: `workspace` ∪ registered project roots. None keeps the pre-R1
        # single-root behaviour for a caller that builds a manager directly.
        self._roots = roots
        self._sessions: dict[str, PtyHandle] = {}

    # ------------------------------------------------------------------ lifecycle
    async def create(
        self,
        cwd: str | None = None,
        cols: int = 80,
        rows: int = 24,
        *,
        extra: Sequence[str | Path] = (),
    ) -> PtyHandle:
        cwd_path = self._resolve_cwd(cwd, await self._root_set(), extra=extra)
        cols = _clamp(cols, 2, 500, 80)
        rows = _clamp(rows, 2, 300, 24)
        master, slave = pty.openpty()
        try:
            _set_winsize(master, cols, rows)
            env = dict(os.environ)
            env.setdefault("TERM", "xterm-256color")
            env["PS1"] = "nini$ "
            proc = subprocess.Popen(  # noqa: S603 - argv is a fixed shell path
                [self.shell, "-i"],
                stdin=slave,
                stdout=slave,
                stderr=slave,
                cwd=str(cwd_path),
                env=env,
                preexec_fn=_make_session_leader(slave),
                close_fds=True,
            )
        except Exception:
            with contextlib.suppress(OSError):
                os.close(master)
            with contextlib.suppress(OSError):
                os.close(slave)
            raise
        os.close(slave)
        os.set_blocking(master, False)
        handle = PtyHandle(
            id=f"pty_{uuid.uuid4().hex[:16]}",
            pid=proc.pid,
            master_fd=master,
            proc=proc,
            cols=cols,
            rows=rows,
            cwd=str(cwd_path),
        )
        self._sessions[handle.id] = handle
        handle.pump = asyncio.create_task(self._pump(handle))
        return handle

    def get(self, pty_id: str) -> PtyHandle | None:
        handle = self._sessions.get(pty_id)
        if handle is not None and handle.exit_event.is_set():
            return None
        return handle

    def list(self) -> list[dict[str, Any]]:
        """Live shells only — an exited child is not "running" any more.

        Shape mirrors `POST /api/pty` so clients can feed both into one store
        (the web console's bottom-left indicator does exactly that).
        """
        return [
            {
                "pty_id": handle.id,
                "pid": handle.pid,
                "cwd": handle.cwd,
                "cols": handle.cols,
                "rows": handle.rows,
                "started_at": handle.started_at,
                "viewers": len(handle.viewers),
            }
            for handle in list(self._sessions.values())
            if not handle.exit_event.is_set()
        ]

    def attach(self, handle: PtyHandle) -> asyncio.Queue[str | None]:
        queue: asyncio.Queue[str | None] = asyncio.Queue(maxsize=1024)
        handle.viewers.add(queue)
        return queue

    def detach(self, handle: PtyHandle, queue: asyncio.Queue[str | None]) -> None:
        handle.viewers.discard(queue)

    async def write(self, handle: PtyHandle, text: str) -> None:
        data = text.encode("utf-8", "replace")
        with contextlib.suppress(BlockingIOError):
            os.write(handle.master_fd, data)

    def resize(self, handle: PtyHandle, cols: int, rows: int) -> None:
        handle.cols = _clamp(cols, 2, 500, handle.cols)
        handle.rows = _clamp(rows, 2, 300, handle.rows)
        _set_winsize(handle.master_fd, handle.cols, handle.rows)

    async def close(self, pty_id: str) -> None:
        """Owner-initiated shutdown; always lands as one `pty.exit` (§18)."""
        handle = self._sessions.pop(pty_id, None)
        if handle is None:
            return
        try:
            await self._terminate(handle)
        finally:
            # "Always" includes the case where this task is *itself* cancelled
            # (relay channel teardown, uvicorn shutdown): `_terminate` has
            # already killed and released the PTY, so the only thing left is
            # the client-visible half of the promise. `_publish_exit` is
            # idempotent — it flips `exit_published` before it awaits.
            with contextlib.suppress(Exception):
                await self._publish_exit(handle, handle.exit_code)

    async def stop_all(self) -> None:
        await self.close_many(list(self._sessions))

    async def close_many(self, pty_ids: Iterable[str]) -> None:
        """Close every id, even while this task is being cancelled.

        Called from `PtyBridge.close_all` inside the socket handler's
        `finally`, which is exactly where a cancelled handler sits. Stopping at
        the first `CancelledError` there would leave every *later* shell alive —
        the leak §18 forbids — so the loop finishes and the cancellation is
        re-raised afterwards.
        """
        cancelled: asyncio.CancelledError | None = None
        for pty_id in list(pty_ids):
            try:
                await self.close(pty_id)
            except asyncio.CancelledError as exc:
                cancelled = exc
            except Exception:  # noqa: BLE001 - one broken PTY must not spare the rest
                pass
        if cancelled is not None:
            raise cancelled

    async def _terminate(self, handle: PtyHandle) -> None:
        """SIGHUP → cancel the pump → SIGKILL → reap. Never leaves bookkeeping behind.

        `CancelledError` is a `BaseException`, so `suppress(Exception)` on the
        awaits below does not protect the statements *after* them: before this
        `finally` existed, a `close()` cancelled while parked on the reap left
        the handle "live" forever (`exit_event` unset, so `get()`/`list()` could
        never retire it), the `pty.exit` unsent, and the master fd unclosed —
        one leaked descriptor per dropped connection. The kill and the release
        are therefore synchronous and unconditional.
        """
        reaped = False
        try:
            if not handle.exit_event.is_set():
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    os.killpg(os.getpgid(handle.pid), signal.SIGHUP)
            if handle.pump is not None and not handle.pump.done():
                handle.pump.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await handle.pump
            if not handle.exit_event.is_set():
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    os.killpg(os.getpgid(handle.pid), signal.SIGKILL)
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(asyncio.to_thread(handle.proc.wait), timeout=2)
            reaped = True
        finally:
            if not handle.exit_event.is_set():
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    os.killpg(os.getpgid(handle.pid), signal.SIGKILL)
            if handle.exit_code is None:
                handle.exit_code = handle.proc.returncode
            if handle.exit_code is None and not reaped:
                # Interrupted before the reap landed (cancellation): SIGKILL is
                # already on the wire, so one *bounded* blocking wait keeps
                # `pty.exit.code` truthful. Only that path pays the 0.5 s.
                with contextlib.suppress(Exception):
                    handle.exit_code = handle.proc.wait(timeout=0.5)
            handle.exit_event.set()
            with contextlib.suppress(OSError):
                os.close(handle.master_fd)
            # Idempotent: the pump's own tail and this path may both run, and a
            # descriptor number that has been recycled must never be closed twice.
            handle.master_fd = -1

    # ------------------------------------------------------------------ plumbing
    async def _pump(self, handle: PtyHandle) -> None:
        loop = asyncio.get_running_loop()
        chunks: asyncio.Queue[bytes | None] = asyncio.Queue()

        def on_readable() -> None:
            try:
                data = os.read(handle.master_fd, 65536)
            except BlockingIOError:
                return
            except OSError:
                data = b""
            if not data:
                loop.remove_reader(handle.master_fd)
                chunks.put_nowait(None)
            else:
                chunks.put_nowait(data)

        loop.add_reader(handle.master_fd, on_readable)
        try:
            while True:
                chunk = await chunks.get()
                if chunk is None:
                    break
                handle.push_output(chunk.decode("utf-8", "replace"))
                with contextlib.suppress(RuntimeError):
                    await self.stream.publish(
                        "pty.data",
                        None,
                        {
                            "pty_id": handle.id,
                            "data": base64.b64encode(chunk).decode("ascii"),
                        },
                    )
        finally:
            with contextlib.suppress(Exception):
                loop.remove_reader(handle.master_fd)
        code = await asyncio.to_thread(handle.proc.wait)
        handle.exit_code = code
        handle.exit_event.set()
        self._sessions.pop(handle.id, None)
        await self._publish_exit(handle, code)
        for viewer in list(handle.viewers):
            viewer.put_nowait(None)
        with contextlib.suppress(OSError):
            os.close(handle.master_fd)
        handle.master_fd = -1

    async def _publish_exit(self, handle: PtyHandle, code: int | None) -> None:
        """Idempotent `pty.exit`: the pump and an explicit close cannot both send it."""
        if handle.exit_published:
            return
        handle.exit_published = True
        with contextlib.suppress(RuntimeError):
            await self.stream.publish("pty.exit", None, {"pty_id": handle.id, "code": code})

    async def _root_set(self) -> RootSet:
        if self._roots is None:
            return RootSet(self.workspace, ())
        try:
            return await self._roots()
        except Exception:  # noqa: BLE001 - a broken registry must not break terminals
            return RootSet(self.workspace, ())

    def _resolve_cwd(
        self,
        cwd: str | None,
        roots: RootSet,
        *,
        extra: Sequence[str | Path] = (),
    ) -> Path:
        return resolve_shell_cwd(cwd, roots, extra=extra)


def resolve_shell_cwd(
    cwd: str | None,
    roots: RootSet,
    *,
    extra: Sequence[str | Path] = (),
) -> Path:
    """A terminal (or a background job) may open in any writable root (R4.2).

    A refusal is ``403 root_not_allowed`` with the registry's `hint` and the
    rejected `path` on the body, so a client can print "nini workspace add
    <path>" instead of an HTTP status. Older daemons answered the same 403
    with `code: forbidden`; both are handled by clients.

    ``extra`` is the active session's cwd (user decision 2026-12-09): a session's
    mapped directory is not a boundary, so an ACP agent that runs in ``$HOME``
    still gets its terminal.

    Shared by :class:`~nini_service.pty.PtyManager` and
    :mod:`nini_service.shelljobs` on purpose: a background command must be
    refused exactly where an interactive terminal would be, or the sandbox has
    a hole that only `!cmd` can reach.
    """
    try:
        resolved = roots.resolve(cwd)
    except RootNotAllowed as exc:
        candidate = None
        if cwd:
            candidate = Path(cwd).expanduser().resolve()
            if not any(_within(Path(item).expanduser().resolve(), candidate) for item in extra):
                candidate = None
        if candidate is None or not candidate.is_dir():
            raise ApiError(
                403,
                "root_not_allowed",
                str(exc),
                extra={"hint": exc.hint, **({"path": exc.path} if exc.path else {})},
            ) from None
        return candidate
    if not resolved.is_dir():
        raise forbidden(f"cwd {cwd!r} is not a directory")
    return resolved


def _within(base: Path, target: Path) -> bool:
    return target == base or base in target.parents


def _clamp(value: Any, low: int, high: int, fallback: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return fallback
    return max(low, min(high, number))


def _set_winsize(fd: int, cols: int, rows: int) -> None:
    with contextlib.suppress(OSError):
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def _make_session_leader(slave: int) -> Any:
    def setup() -> None:
        os.setsid()
        with contextlib.suppress(OSError):
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)

    return setup
