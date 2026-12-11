"""Own the ACP agent: start it, initialize it, restart it, report health.

The bridge never spawns a process directly. Every call goes through
:class:`AcpSupervisor`, which:

* starts the agent once and performs the ACP ``initialize`` handshake;
* detects a dead child (or an unreachable HTTP endpoint) and restarts it with
  exponential backoff, but gives up after ``max_restarts`` within
  ``restart_window`` seconds (3 / 300s by default);
* retries one call after a process exit so a transient crash does not surface as
  a user-visible failure;
* exposes ``phase`` / ``restarts`` / ``last_error`` (and the transport's stderr
  tail) for ``/api/info`` and logs.

Two transports are supported:

* **stdio** (default): ``command`` is spawned as a child and spoken to over
  newline-delimited JSON-RPC 2.0;
* **streamable HTTP** (``http_url``): nothing is spawned; ``start()`` only opens
  the HTTP client, runs the optional connection handshake and sends
  ``initialize``. ``close()`` only closes the httpx client.

Restarting a stdio ACP agent loses its in-process sessions; the bridge keeps its
local index and lets the host reattach, which is why the supervisor only owns the
process, not any conversation state.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import time
from collections import deque
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .childproc import (
    clear_child_pid,
    kill_stale_child,
    process_alive,
    process_command,
    terminate_group,
    write_child_pid,
)
from .http_transport import DEFAULT_HTTP_PATH, AcpHttpTransport
from .transport import (
    DEFAULT_PROMPT_IDLE_TIMEOUT,
    PROTOCOL_VERSION,
    AcpProcessExited,
    AcpTransport,
    AcpUnavailable,
    NotificationHandler,
    RequestHandler,
)

log = logging.getLogger("nini_acp_bridge.supervisor")

DEFAULT_MAX_RESTARTS = 3
DEFAULT_RESTART_WINDOW = 300.0
DEFAULT_BACKOFF = (0.25, 0.5, 1.0)

TransportFactory = Callable[..., AcpTransport]
Transport = AcpTransport | AcpHttpTransport


@dataclass
class SupervisorState:
    """What the supervisor is doing right now (safe to log / expose)."""

    phase: str = "stopped"
    """``stopped | starting | ready | down | restarting | failed``."""
    restarts: int = 0
    last_error: str | None = None
    last_started_at: float | None = None
    history: list[str] = field(default_factory=list)
    """Recent phase transitions (bounded)."""

    def move(self, phase: str) -> None:
        self.phase = phase
        self.history.append(phase)
        del self.history[:-20]


class AcpSupervisor:
    """Own one ACP agent (stdio child process or streamable-HTTP endpoint)."""

    def __init__(
        self,
        command: str | Sequence[str] | None = None,
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        state_dir: str | Path | None = None,
        http_url: str | None = None,
        http_path: str = DEFAULT_HTTP_PATH,
        http_connect: str | None = None,
        http_headers: Mapping[str, str] | None = None,
        request_timeout: float = 30.0,
        prompt_idle_timeout: float = DEFAULT_PROMPT_IDLE_TIMEOUT,
        client_capabilities: Mapping[str, Any] | None = None,
        max_restarts: int = DEFAULT_MAX_RESTARTS,
        restart_window: float = DEFAULT_RESTART_WINDOW,
        backoff: Sequence[float] = DEFAULT_BACKOFF,
        transport_factory: TransportFactory | None = None,
        on_notification: NotificationHandler | None = None,
        on_request: RequestHandler | None = None,
        on_exit: Callable[[str], Awaitable[None] | None] | None = None,
    ) -> None:
        if command is None and not http_url:
            raise ValueError("AcpSupervisor needs command= (stdio) or http_url= (HTTP)")
        if command is not None and http_url:
            raise ValueError("command= and http_url= are mutually exclusive")
        self.command = command
        self.cwd = cwd
        self.env = dict(env or {})
        self.state_dir = Path(state_dir).expanduser() if state_dir is not None else None
        """Where ``child.pid`` lives — the orphan check needs a directory to look in."""
        self.http_url = http_url
        self.http_path = http_path
        self.http_connect = http_connect
        self.http_headers = dict(http_headers or {})
        self.request_timeout = float(request_timeout)
        self.prompt_idle_timeout = float(prompt_idle_timeout)
        """Idle budget handed to the transport for ``session/prompt`` (see
        :data:`nini_acp_bridge.transport.DEFAULT_PROMPT_IDLE_TIMEOUT`)."""
        self.client_capabilities = dict(client_capabilities or {})
        self.max_restarts = max(0, int(max_restarts))
        self.restart_window = max(0.0, float(restart_window))
        self.backoff = tuple(float(item) for item in backoff) or DEFAULT_BACKOFF
        self._factory: TransportFactory = transport_factory or AcpTransport

        self.on_notification = on_notification
        self.on_request = on_request
        self.on_exit = on_exit

        self.transport: Transport | None = None
        self.init_result: dict[str, Any] | None = None
        self.generation = 0
        """Bumped on every successful spawn: identity of the agent *process*.

        ACP credentials live inside the process (there is no durable token file),
        so a caller that must re-authenticate after a crash/restart compares this
        number instead of guessing from timeouts.
        """
        self.state = SupervisorState()
        self._lock = asyncio.Lock()
        self._restart_stamps: deque[float] = deque()
        self._started_once = False

    # ------------------------------------------------------------------ state
    @property
    def ready(self) -> bool:
        return self.transport is not None and self.transport.alive and self.state.phase == "ready"

    @property
    def mode(self) -> str:
        return "http" if self.http_url else "stdio"

    def health(self) -> dict[str, Any]:
        transport = self.transport
        return {
            "phase": self.state.phase,
            "ready": self.ready,
            "restarts": self.state.restarts,
            "last_error": self.state.last_error,
            "pid": transport.pid if transport is not None else None,
            "stderr_tail": transport.stderr_text(10) if transport is not None else "",
            "transport": self.mode,
            "url": self.http_url,
        }

    def stderr_tail(self, limit: int = 10) -> str:
        return self.transport.stderr_text(limit) if self.transport is not None else ""

    # ------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        """Start the agent once (idempotent while it is alive)."""
        async with self._lock:
            if self.transport is not None and self.transport.alive:
                return
            if not self._started_once:
                self._started_once = True
                await self._spawn_locked()
            else:
                await self._restart_locked()

    async def ensure(self) -> AcpTransport:
        """Return a live transport, starting/restarting it if needed."""
        transport = self.transport
        if transport is not None and transport.alive:
            return transport
        async with self._lock:
            if self.transport is not None and self.transport.alive:
                assert self.transport is not None
                return self.transport
            if not self._started_once:
                self._started_once = True
                await self._spawn_locked()
            else:
                await self._restart_locked()
            assert self.transport is not None
            return self.transport

    async def close(self) -> None:
        """Shut the agent down politely and stop restarting it."""
        async with self._lock:
            transport, self.transport = self.transport, None
            self.state.move("stopped")
            if transport is not None:
                with contextlib.suppress(Exception):
                    await transport.close()
            if self.state_dir is not None:
                clear_child_pid(self.state_dir)

    # ------------------------------------------------------------------ calls
    async def call(
        self,
        method: str,
        params: Mapping[str, Any] | None = None,
        *,
        timeout: float | None = None,
        idle_timeout: float | None = None,
        retry: bool = True,
    ) -> Any:
        """One request; when the process died, restart once and retry."""
        transport = await self.ensure()
        try:
            return await transport.request(
                method, params, timeout=timeout, idle_timeout=idle_timeout
            )
        except AcpProcessExited:
            if not retry:
                raise
            log.warning("ACP agent died during %s; restarting", method)
            await self._restart_after_exit()
            assert self.transport is not None
            return await self.transport.request(
                method, params, timeout=timeout, idle_timeout=idle_timeout
            )

    async def notify(self, method: str, params: Mapping[str, Any] | None = None) -> bool:
        """Best-effort notification; ``False`` means the agent was not reachable."""
        try:
            transport = await self.ensure()
            await transport.notify(method, params)
            return True
        except (AcpProcessExited, AcpUnavailable):
            return False

    # --------------------------------------------------------------- internal
    async def _spawn_locked(self) -> None:
        self.state.move("starting")
        transport: Transport
        if self.http_url is not None:
            transport = AcpHttpTransport(
                self.http_url,
                path=self.http_path,
                connect_path=self.http_connect,
                headers=self.http_headers,
                timeout=self.request_timeout,
                prompt_idle_timeout=self.prompt_idle_timeout,
            )
        else:
            assert self.command is not None
            self._reap_stale_child()
            transport = self._factory(
                self.command,
                cwd=self.cwd,
                env=self.env,
                request_timeout=self.request_timeout,
                prompt_idle_timeout=self.prompt_idle_timeout,
            )
        transport.on_notification = self.on_notification
        transport.on_request = self.on_request
        transport.on_exit = self._handle_exit
        try:
            await transport.start()
            result = await transport.request(
                "initialize",
                {
                    "protocolVersion": PROTOCOL_VERSION,
                    "clientCapabilities": self.client_capabilities,
                },
                timeout=self.request_timeout,
            )
        except Exception as exc:
            self.state.last_error = f"{type(exc).__name__}: {exc}"
            self.state.move("failed")
            with contextlib.suppress(Exception):
                await transport.close()
            raise AcpUnavailable(
                f"ACP agent failed to initialize: {type(exc).__name__}: {exc}"
            ) from None
        self.transport = transport
        self.init_result = dict(result) if isinstance(result, Mapping) else {}
        self.generation += 1
        if self.state_dir is not None and transport.pid is not None:
            # Record the *observed* command line: a wrapper (`workbuddy-cli.sh`)
            # exec's the real binary, so `ps` shows `codebuddy --acp` and the
            # configured string would never match the orphan at the next start.
            write_child_pid(
                self.state_dir, transport.pid, process_command(transport.pid) or self._commandline()
            )
        self.state.restarts = max(0, self.state.restarts)
        self.state.last_started_at = time.time()
        self.state.last_error = None
        self.state.move("ready")
        log.info("ACP agent ready (%s, pid=%s)", self._agent_label(), transport.pid)

    async def _restart_locked(self) -> None:
        self.state.move("restarting")
        delay = self._restart_delay()
        if delay is None:
            self.state.move("failed")
            self.state.last_error = (
                f"restarted {self.max_restarts} times within {self.restart_window:g}s; giving up"
            )
            raise AcpUnavailable(self.state.last_error)
        transport, self.transport = self.transport, None
        if transport is not None:
            pid = transport.pid
            with contextlib.suppress(Exception):
                await transport.close()
            # Confirm, don't assume: a child that survived close() would become an
            # orphan (PPID=1) and, for a CLI agent, keep re-initiating its login.
            if pid is not None and process_alive(pid):
                log.warning("old ACP child pid=%s survived close(); killing its group", pid)
                with contextlib.suppress(Exception):
                    terminate_group(pid, grace=1.0)
        if delay > 0:
            await asyncio.sleep(delay)
        self._record_restart()
        await self._spawn_locked()
        self.state.restarts += 1

    async def _restart_after_exit(self) -> None:
        async with self._lock:
            if self.transport is not None and self.transport.alive:
                return
            await self._restart_locked()

    def _record_restart(self) -> None:
        self._restart_stamps.append(time.monotonic())

    def _restart_delay(self) -> float | None:
        now = time.monotonic()
        while self._restart_stamps and now - self._restart_stamps[0] > self.restart_window:
            self._restart_stamps.popleft()
        if len(self._restart_stamps) >= self.max_restarts:
            return None
        index = min(len(self._restart_stamps), len(self.backoff) - 1)
        return self.backoff[index]

    async def _handle_exit(self, reason: str) -> None:
        self.state.last_error = reason
        self.state.move("down")
        log.warning("ACP agent exited: %s", reason)
        handler = self.on_exit
        if handler is not None:
            with contextlib.suppress(Exception):
                await handler(reason)

    def _agent_label(self) -> str:
        if self.http_url:
            return self.http_url
        command = self.command if isinstance(self.command, str) else " ".join(self.command or [])
        return os.path.basename(command.split()[0]) if command else "acp-agent"

    def _commandline(self) -> str:
        if self.command is None:
            return ""
        return self.command if isinstance(self.command, str) else " ".join(self.command)

    def _reap_stale_child(self) -> None:
        """Kill the child a previous (crashed / SIGKILLed) bridge left behind.

        ``child.pid`` names one pid *and* its command line, so a recycled pid that
        is now somebody else's process is left alone (see
        :func:`nini_acp_bridge.childproc.kill_stale_child`).
        """
        if self.state_dir is None:
            return
        with contextlib.suppress(Exception):  # reaping is best effort, never fatal
            kill_stale_child(self.state_dir, self._commandline())


__all__ = [
    "DEFAULT_BACKOFF",
    "DEFAULT_HTTP_PATH",
    "DEFAULT_MAX_RESTARTS",
    "DEFAULT_RESTART_WINDOW",
    "AcpSupervisor",
    "SupervisorState",
]
