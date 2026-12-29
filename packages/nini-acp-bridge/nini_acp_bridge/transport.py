"""Newline-delimited JSON-RPC 2.0 client for the Agent Client Protocol (ACP).

One ACP agent is one child process. stdout carries frames (one JSON object per
line), stdin carries requests/notifications and responses to agent-originated
requests, stderr is only logs — drained into a bounded ring buffer so a crash
can be explained.

Responsibilities:

* correlate requests and responses by ``id`` (concurrent calls allowed);
* dispatch ``session/update`` notifications to :attr:`on_notification`;
* answer agent→client requests (``session/request_permission``, ``fs/*``) through
  :attr:`on_request`, returning either a result or a JSON-RPC error;
* a per-request timeout (30s by default), plus an *idle* budget for long calls
  (``session/prompt``): the clock restarts every time the agent shows progress
  for that session (any inbound frame carrying its ``sessionId``);
* a shutdown that leaves nothing behind: close stdin, then SIGTERM the child's
  **whole process group** (the agent may have spawned helpers), wait up to
  ``close_grace`` (3s), then SIGKILL the group.

Nothing here knows about Nini; see :mod:`nini_acp_bridge.mapping` and
:mod:`nini_acp_bridge.bridge` for the translation.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import shlex
import signal
from collections import deque
from collections.abc import Awaitable, Callable, Iterator, Mapping, Sequence
from typing import Any

log = logging.getLogger("nini_acp_bridge.transport")

JSONRPC = "2.0"
PROTOCOL_VERSION = 1
"""ACP protocol version this client speaks (`initialize.protocolVersion`)."""

DEFAULT_REQUEST_TIMEOUT = 30.0
DEFAULT_PROMPT_IDLE_TIMEOUT = 120.0
"""Idle budget for one ``session/prompt``: a turn that keeps streaming
``session/update`` frames is making progress and must not be cut off by the flat
30s request clock. Only *silence* for this many seconds fails the turn.

Rationale: a real turn ("model thinks, then runs tools") routinely outlives 30s
while never being stuck — the old flat budget turned that into
``ACP_ERROR ACP session/prompt did not answer within 30s`` on the app."""
STDERR_TAIL = 100
CLOSE_GRACE = 3.0
"""SIGTERM → SIGKILL budget for the agent's process group on shutdown."""
MAX_LINE = 8 * 1024 * 1024

JsonObject = dict[str, Any]
RequestHandler = Callable[[str, JsonObject, "int | str"], Awaitable[Any]]
NotificationHandler = Callable[[str, JsonObject], Awaitable[None] | None]
ExitHandler = Callable[[str], Awaitable[None] | None]


class AcpError(Exception):
    """A JSON-RPC error object returned by the agent (e.g. ``-32000``)."""

    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(message or f"ACP error {code}")
        self.code = int(code)
        self.message = message or f"ACP error {code}"
        self.data = data


class AcpRpcError(Exception):
    """Raise from :attr:`AcpTransport.on_request` to answer with an error object."""

    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = int(code)
        self.message = message
        self.data = data


class AcpTimeout(TimeoutError):
    """The agent did not answer a request within the budget."""


class AcpProcessExited(RuntimeError):
    """The agent process is gone (EOF, killed, or never started)."""


class AcpUnavailable(RuntimeError):
    """The agent could not be started/restarted within the supervisor budget."""


def _command_list(command: str | Sequence[str]) -> list[str]:
    parts = shlex.split(command) if isinstance(command, str) else list(command)
    if not parts:
        raise ValueError("ACP command must not be empty")
    return [str(part) for part in parts]


async def _maybe_await(value: Any) -> Any:
    if asyncio.iscoroutine(value) or isinstance(value, asyncio.Future):
        return await value
    return value


def _group_exists(pgid: int) -> bool:
    """True while the process group still has at least one member."""
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _session_key(params: Mapping[str, Any] | None) -> str | None:
    """The ``sessionId`` a frame belongs to, if it names one.

    Used to tie agent→client traffic (``session/update``, and
    ``session/request_permission`` while a turn is in flight) to the *waiting*
    ``session/prompt`` so that progress renews its idle clock.
    """
    if not isinstance(params, Mapping):
        return None
    for key in ("sessionId", "session_id"):
        value = params.get(key)
        if isinstance(value, str) and value:
            return value
    return None


class AcpTransport:
    """One ACP agent child process, spoken to over stdin/stdout NDJSON."""

    def __init__(
        self,
        command: str | Sequence[str],
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        request_timeout: float = DEFAULT_REQUEST_TIMEOUT,
        prompt_idle_timeout: float = DEFAULT_PROMPT_IDLE_TIMEOUT,
        stderr_tail: int = STDERR_TAIL,
        close_grace: float = CLOSE_GRACE,
    ) -> None:
        self.command = _command_list(command)
        self.cwd = cwd
        self.env = dict(env or {})
        self.request_timeout = float(request_timeout)
        self.prompt_idle_timeout = float(prompt_idle_timeout)
        """Idle budget used when a caller passes ``idle_timeout`` to
        :meth:`request` (``session/prompt``). ``request_timeout`` stays the flat
        30s budget for every other method."""
        self.close_grace = float(close_grace)
        self.stderr_tail: deque[str] = deque(maxlen=max(1, int(stderr_tail)))

        self.on_notification: NotificationHandler | None = None
        self.on_request: RequestHandler | None = None
        self.on_exit: ExitHandler | None = None

        self._proc: asyncio.subprocess.Process | None = None
        self._pending: dict[int | str, asyncio.Future[Any]] = {}
        self._progress: dict[str, set[asyncio.Event]] = {}
        """session id → idle clocks waiting for that session's next frame."""
        self._holds: dict[str, int] = {}
        """session id → active idle holds (a pending approval is not silence)."""
        self._write_lock = asyncio.Lock()
        self._next_id = 0
        self._reader_task: asyncio.Task[None] | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._request_tasks: set[asyncio.Task[None]] = set()
        """Agent→client requests answered off the reader loop, so a slow
        handler (`session/request_permission` waits for a human) never stops
        the reader from routing the responses to our own in-flight requests."""
        self._closing = False
        self._exit_reason: str | None = None
        self._pgid: int | None = None
        """Process group of the child (equals its pid: ``start_new_session=True``)."""

    # ------------------------------------------------------------------ state
    @property
    def commandline(self) -> str:
        return " ".join(self.command)

    @property
    def pid(self) -> int | None:
        return self._proc.pid if self._proc is not None else None

    @property
    def alive(self) -> bool:
        return (
            self._proc is not None
            and self._proc.returncode is None
            and not self._closing
            and self._exit_reason is None
        )

    @property
    def exit_reason(self) -> str | None:
        return self._exit_reason

    def stderr_text(self, limit: int = 20) -> str:
        return "\n".join(list(self.stderr_tail)[-max(1, limit) :])

    # ------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        """Spawn the agent and begin reading stdout/stderr."""
        if self._proc is not None:
            return
        self._closing = False
        self._exit_reason = None
        env = {**os.environ, **self.env}
        try:
            self._proc = await asyncio.create_subprocess_exec(
                *self.command,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=self.cwd,
                env=env,
                limit=MAX_LINE,
                start_new_session=True,
            )
        except OSError as exc:
            raise AcpUnavailable(f"cannot start ACP agent {self.commandline!r}: {exc}") from None
        # `start_new_session=True` put the child in its own session and group, so
        # `pid` is also the pgid every descendant inherits.
        self._pgid = self._proc.pid
        self._reader_task = asyncio.create_task(self._read_loop(), name="acp-reader")
        self._stderr_task = asyncio.create_task(self._drain_stderr(), name="acp-stderr")

    async def close(self) -> None:
        """close stdin → SIGTERM the group → grace → SIGKILL; never raises.

        The agent is spawned with ``start_new_session=True``, so it is the leader
        of its own process group and ``killpg`` reaches everything it forked (a
        WorkBuddy login helper, an opencode subagent). Terminating only the direct
        child is what used to leave ``codebuddy --acp`` running with ``PPID=1``
        after the bridge exited — and each of those orphans re-initiated a login.
        """
        proc = self._proc
        if proc is None:
            return
        self._closing = True
        if proc.stdin is not None and not proc.stdin.is_closing():
            with contextlib.suppress(Exception):
                proc.stdin.close()
        # SIGTERM the group *now*: a well-behaved agent exits on stdin EOF, but a
        # stuck one must not be able to keep the bridge (or the next run) waiting.
        self._signal_group(signal.SIGTERM)
        with contextlib.suppress(Exception):
            await asyncio.wait_for(proc.wait(), self.close_grace)
        if proc.returncode is None:
            log.warning(
                "ACP agent %s ignored SIGTERM for %.1fs; sending SIGKILL",
                self.commandline,
                self.close_grace,
            )
            self._signal_group(signal.SIGKILL)
            with contextlib.suppress(Exception):
                await asyncio.wait_for(proc.wait(), self.close_grace)
        # The direct child may be gone while something it spawned is not.
        self._signal_group(signal.SIGKILL, only_if_present=True)
        for task in (self._reader_task, self._stderr_task, *self._request_tasks):
            if task is not None and not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task
        self._request_tasks.clear()
        self._reader_task = None
        self._stderr_task = None
        self._fail_pending("ACP transport closed")
        self._proc = None
        self._pgid = None

    def _signal_group(self, sig: int, *, only_if_present: bool = False) -> None:
        """Signal the child's process group; fall back to the direct child.

        ``pgid`` is remembered from ``start()`` (``start_new_session=True`` makes
        the child its own group leader), so reaping still works after the direct
        child was reaped: anything it forked is in that group and nothing else is.
        """
        proc = self._proc
        if proc is None or proc.pid is None:
            return
        pgid = self._pgid
        if pgid is None:
            try:
                pgid = os.getpgid(proc.pid)
            except (ProcessLookupError, PermissionError):
                pgid = None
        if pgid is not None and pgid != os.getpgrp():
            if only_if_present and not _group_exists(pgid):
                return
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(pgid, sig)
            return
        if only_if_present:
            return
        with contextlib.suppress(Exception):
            proc.send_signal(sig)

    # ------------------------------------------------------------------ calls
    def _new_id(self) -> int:
        self._next_id += 1
        return self._next_id

    async def request(
        self,
        method: str,
        params: Mapping[str, Any] | None = None,
        *,
        timeout: float | None = None,
        idle_timeout: float | None = None,
    ) -> Any:
        """Send one request and await its result (or raise :class:`AcpError`).

        ``timeout`` is a flat wall-clock budget (defaults to
        :attr:`request_timeout`). ``idle_timeout`` is the alternative used for
        ``session/prompt``: instead of one deadline for the whole call, the clock
        is re-armed every time the agent sends a frame for that session, so only
        ``idle_timeout`` seconds of *silence* fail the call. ``None`` means
        "no idle budget" and keeps the flat behaviour.
        """
        if not self.alive:
            raise AcpProcessExited(self._exit_reason or "ACP agent is not running")
        request_id = self._new_id()
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        budget = self.request_timeout if timeout is None else float(timeout)
        idle = None if idle_timeout is None else float(idle_timeout)
        key = _session_key(params) if idle is not None else None
        progress: asyncio.Event | None = None
        if key is not None:
            progress = asyncio.Event()
            self._progress.setdefault(key, set()).add(progress)
        try:
            await self._write(
                {
                    "jsonrpc": JSONRPC,
                    "id": request_id,
                    "method": method,
                    "params": dict(params or {}),
                }
            )
            if progress is None or idle is None:
                return await asyncio.wait_for(future, timeout=budget)
            return await self._await_progress(future, progress, idle, key)
        except TimeoutError:
            if progress is not None and idle is not None and idle > 0:
                # Say the budget that actually expired: reporting 30s here was
                # the misleading part of the original bug.
                reason = f"ACP {method} made no progress for {idle:g}s"
            else:
                reason = f"ACP {method} did not answer within {budget:g}s"
            raise AcpTimeout(
                reason + (f" (stderr: {self.stderr_text(5)})" if self.stderr_tail else "")
            ) from None
        finally:
            self._pending.pop(request_id, None)
            if progress is not None and key is not None:
                waiters = self._progress.get(key)
                if waiters is not None:
                    waiters.discard(progress)
                    if not waiters:
                        self._progress.pop(key, None)

    async def _await_progress(
        self,
        future: asyncio.Future[Any],
        progress: asyncio.Event,
        idle: float,
        key: str | None = None,
    ) -> Any:
        """Await *future*, restarting the ``idle`` clock on every progress signal.

        ``idle <= 0`` means "no idle check" (an operator asked for no turn limit).
        While ``hold_idle(session_id)`` is active the window expiring is *not*
        silence: the agent is waiting on an approval card, so keep waiting.
        """
        window: float | None = idle if idle > 0 else None
        while True:
            if future.done():
                return future.result()  # result, or the error the agent sent
            renewal = asyncio.ensure_future(progress.wait())
            try:
                done, _ = await asyncio.wait(
                    {future, renewal}, timeout=window, return_when=asyncio.FIRST_COMPLETED
                )
            finally:
                renewal.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await renewal
            if future in done:
                return future.result()
            if not done:
                if key is not None and self._holds.get(key):
                    # The agent is blocked on session/request_permission: the
                    # turn is waiting on a human, not silent. Keep the clock open.
                    progress.clear()
                    continue
                raise TimeoutError
            progress.clear()  # a frame arrived: a new idle window starts

    @contextlib.contextmanager
    def hold_idle(self, session_id: str) -> Iterator[None]:
        """Keep *session_id*'s idle clocks from expiring for the ``with`` block.

        Used while the bridge waits on a parent's approval: the agent asked us a
        question, so the turn is alive even though no ACP frame is arriving.
        Exiting re-arms a full idle window instead of resuming a stale one.
        """
        self._holds[session_id] = self._holds.get(session_id, 0) + 1
        try:
            yield
        finally:
            count = self._holds.get(session_id, 0)
            if count <= 1:
                self._holds.pop(session_id, None)
            else:
                self._holds[session_id] = count - 1
            self._note_progress({"sessionId": session_id})

    def _note_progress(self, params: Mapping[str, Any] | None) -> None:
        """Re-arm the idle clock of every request waiting on this session."""
        key = _session_key(params)
        if key is None:
            return
        for event in self._progress.get(key, ()):
            event.set()

    async def notify(self, method: str, params: Mapping[str, Any] | None = None) -> None:
        """Send one notification (no id, no reply)."""
        if not self.alive:
            raise AcpProcessExited(self._exit_reason or "ACP agent is not running")
        await self._write({"jsonrpc": JSONRPC, "method": method, "params": dict(params or {})})

    async def _write(self, frame: Mapping[str, Any]) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None or proc.returncode is not None:
            raise AcpProcessExited(self._exit_reason or "ACP agent is not running")
        payload = (json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n").encode(
            "utf-8"
        )
        async with self._write_lock:
            try:
                proc.stdin.write(payload)
                await proc.stdin.drain()
            except (OSError, RuntimeError) as exc:
                raise AcpProcessExited(f"ACP agent stdin is closed: {exc}") from None

    # ---------------------------------------------------------------- reading
    async def _read_loop(self) -> None:
        proc = self._proc
        assert proc is not None and proc.stdout is not None
        try:
            while True:
                line = await proc.stdout.readline()
                if not line:
                    break
                text = line.decode("utf-8", "replace").strip()
                if not text:
                    continue
                try:
                    frame = json.loads(text)
                except json.JSONDecodeError:
                    log.warning("ACP agent wrote junk on stdout: %.200s", text)
                    continue
                if isinstance(frame, dict):
                    await self._dispatch(frame)
                else:
                    log.warning("ACP frame is not an object: %.200s", text)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - a broken stream must not kill the server
            log.warning("ACP reader failed", exc_info=True)
        finally:
            await self._handle_eof()

    async def _dispatch(self, frame: JsonObject) -> None:
        method = frame.get("method")
        if isinstance(method, str):
            raw_params = frame.get("params")
            params: JsonObject = dict(raw_params) if isinstance(raw_params, Mapping) else {}
            # Any frame about a session — a `session/update` chunk, or the agent
            # asking us for permission mid-turn — proves the turn is alive.
            self._note_progress(params)
            if "id" in frame:
                # Never await the handler here: `_read_loop` is the only reader,
                # and `session/request_permission` blocks until a human answers.
                # Awaiting it inline stalled every concurrent `request()` — the
                # agent answered them, but their results sat unread in the pipe
                # for the whole permission timeout (e.g. the `session/list`
                # `sessions.get` issues, which the host needs to resolve the very
                # approval that is blocking the reader).
                task = asyncio.create_task(
                    self._handle_request(frame.get("id"), method, params),
                    name=f"acp-request-{method}",
                )
                self._request_tasks.add(task)
                task.add_done_callback(self._request_tasks.discard)
            else:
                await self._handle_notification(method, params)
            return
        if "id" in frame:
            future = self._pending.get(frame.get("id"))  # type: ignore[arg-type]
            if future is None or future.done():
                return
            error = frame.get("error")
            if isinstance(error, Mapping):
                future.set_exception(
                    AcpError(
                        int(error.get("code", -32603)),
                        str(error.get("message", "ACP error")),
                        error.get("data"),
                    )
                )
            else:
                future.set_result(frame.get("result"))

    async def _handle_notification(self, method: str, params: JsonObject) -> None:
        handler = self.on_notification
        if handler is None:
            log.debug("unhandled ACP notification %s", method)
            return
        try:
            await _maybe_await(handler(method, params))
        except Exception:  # noqa: BLE001 - a bad update must not kill the reader
            log.warning("ACP notification handler failed for %s", method, exc_info=True)

    async def _handle_request(
        self, request_id: int | str | None, method: str, params: JsonObject
    ) -> None:
        handler = self.on_request
        if handler is None:
            await self._send_error(request_id, -32601, f"unsupported ACP client method {method!r}")
            return
        try:
            value = await _maybe_await(handler(method, params, request_id))
        except AcpRpcError as exc:
            await self._send_error(request_id, exc.code, exc.message, exc.data)
        except Exception as exc:  # noqa: BLE001 - answer rather than hang the agent
            log.exception("ACP request handler failed for %s", method)
            await self._send_error(request_id, -32603, f"{type(exc).__name__}: {exc}")
        else:
            await self._send({"jsonrpc": JSONRPC, "id": request_id, "result": value})

    async def _send(self, frame: JsonObject) -> None:
        if not self.alive:
            return
        with contextlib.suppress(AcpProcessExited, Exception):
            await self._write(frame)

    async def _send_error(
        self, request_id: int | str | None, code: int, message: str, data: Any = None
    ) -> None:
        error: JsonObject = {"code": code, "message": message}
        if data is not None:
            error["data"] = data
        await self._send({"jsonrpc": JSONRPC, "id": request_id, "error": error})

    async def _drain_stderr(self) -> None:
        proc = self._proc
        assert proc is not None and proc.stderr is not None
        try:
            while True:
                line = await proc.stderr.readline()
                if not line:
                    break
                self.stderr_tail.append(line.decode("utf-8", "replace").rstrip())
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - diagnostics only
            log.debug("ACP stderr reader stopped", exc_info=True)

    async def _handle_eof(self) -> None:
        if self._closing:
            self._fail_pending("ACP transport closed")
            return
        proc = self._proc
        code = proc.returncode if proc is not None else None
        reason = f"ACP agent {self.commandline!r} exited (code={code})"
        self._exit_reason = reason
        self._fail_pending(reason)
        tail = self.stderr_text(10)
        if tail:
            log.warning("%s; stderr tail:\n%s", reason, tail)
        handler = self.on_exit
        if handler is not None:
            with contextlib.suppress(Exception):
                await _maybe_await(handler(reason))

    def _fail_pending(self, reason: str) -> None:
        for future in list(self._pending.values()):
            if not future.done():
                future.set_exception(AcpProcessExited(reason))


__all__ = [
    "DEFAULT_PROMPT_IDLE_TIMEOUT",
    "DEFAULT_REQUEST_TIMEOUT",
    "JSONRPC",
    "PROTOCOL_VERSION",
    "AcpError",
    "AcpProcessExited",
    "AcpRpcError",
    "AcpTimeout",
    "AcpTransport",
    "AcpUnavailable",
]
