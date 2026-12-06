"""Own the ACP agent process: start it, initialize it, restart it, report health.

The bridge never spawns a process directly. Every call goes through
:class:`AcpSupervisor`, which:

* starts the agent once and performs the ACP ``initialize`` handshake;
* detects a dead child and restarts it with exponential backoff, but gives up
  after ``max_restarts`` within ``restart_window`` seconds (3 / 300s by default);
* retries one call after a process exit so a transient crash does not surface as
  a user-visible failure;
* exposes ``phase`` / ``restarts`` / ``last_error`` (and the transport's stderr
  tail) for ``/api/info`` and logs.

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
from typing import Any

from .transport import (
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
    """Own one ACP child process (spawn, handshake, bounded restart)."""

    def __init__(
        self,
        command: str | Sequence[str],
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        request_timeout: float = 30.0,
        client_capabilities: Mapping[str, Any] | None = None,
        max_restarts: int = DEFAULT_MAX_RESTARTS,
        restart_window: float = DEFAULT_RESTART_WINDOW,
        backoff: Sequence[float] = DEFAULT_BACKOFF,
        transport_factory: TransportFactory | None = None,
        on_notification: NotificationHandler | None = None,
        on_request: RequestHandler | None = None,
        on_exit: Callable[[str], Awaitable[None] | None] | None = None,
    ) -> None:
        self.command = command
        self.cwd = cwd
        self.env = dict(env or {})
        self.request_timeout = float(request_timeout)
        self.client_capabilities = dict(client_capabilities or {})
        self.max_restarts = max(0, int(max_restarts))
        self.restart_window = max(0.0, float(restart_window))
        self.backoff = tuple(float(item) for item in backoff) or DEFAULT_BACKOFF
        self._factory: TransportFactory = transport_factory or AcpTransport

        self.on_notification = on_notification
        self.on_request = on_request
        self.on_exit = on_exit

        self.transport: AcpTransport | None = None
        self.init_result: dict[str, Any] | None = None
        self.state = SupervisorState()
        self._lock = asyncio.Lock()
        self._restart_stamps: deque[float] = deque()
        self._started_once = False

    # ------------------------------------------------------------------ state
    @property
    def ready(self) -> bool:
        return self.transport is not None and self.transport.alive and self.state.phase == "ready"

    def health(self) -> dict[str, Any]:
        transport = self.transport
        return {
            "phase": self.state.phase,
            "ready": self.ready,
            "restarts": self.state.restarts,
            "last_error": self.state.last_error,
            "pid": transport.pid if transport is not None else None,
            "stderr_tail": transport.stderr_text(10) if transport is not None else "",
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

    # ------------------------------------------------------------------ calls
    async def call(
        self,
        method: str,
        params: Mapping[str, Any] | None = None,
        *,
        timeout: float | None = None,
        retry: bool = True,
    ) -> Any:
        """One request; when the process died, restart once and retry."""
        transport = await self.ensure()
        try:
            return await transport.request(method, params, timeout=timeout)
        except AcpProcessExited:
            if not retry:
                raise
            log.warning("ACP agent died during %s; restarting", method)
            await self._restart_after_exit()
            assert self.transport is not None
            return await self.transport.request(method, params, timeout=timeout)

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
        transport = self._factory(
            self.command,
            cwd=self.cwd,
            env=self.env,
            request_timeout=self.request_timeout,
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
            with contextlib.suppress(Exception):
                await transport.close()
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
        command = self.command if isinstance(self.command, str) else " ".join(self.command)
        return os.path.basename(command.split()[0]) if command else "acp-agent"


__all__ = [
    "DEFAULT_BACKOFF",
    "DEFAULT_MAX_RESTARTS",
    "DEFAULT_RESTART_WINDOW",
    "AcpSupervisor",
    "SupervisorState",
]
