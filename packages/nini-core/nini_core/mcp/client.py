"""Minimal stdio JSON-RPC 2.0 client for MCP servers.

No third-party SDK: the protocol is small and every byte we accept from a
child process is untrusted, so the framing, id correlation, timeouts and
restart policy live here where they can be tested.

Wire format
-----------
One JSON object per line on stdin/stdout (MCP stdio transport). ``stderr`` is
*not* protocol traffic: it is drained into a bounded ring buffer for
diagnostics and never parsed.

Lifecycle
---------
``start()`` spawns the child, sends ``initialize``, then
``notifications/initialized``. ``close()`` sends ``notifications/exit``, waits
2s, terminates, waits 2s, kills. A child that died is restarted lazily on the
next request, at most ``max_restarts`` times per ``restart_window`` seconds —
in-flight requests are failed instead of being replayed, because replaying a
``tools/call`` could duplicate a side effect.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from collections import deque
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .._version import __version__
from .config import McpServerConfig

log = logging.getLogger("nini_core.mcp.client")

PROTOCOL_VERSION = "2025-06-18"
CLIENT_NAME = "nini-core"
CLIENT_VERSION = __version__
REQUEST_TIMEOUT = 30.0
MAX_RESTARTS = 3
RESTART_WINDOW = 300.0
STDERR_LINES = 100
MAX_TOOL_PAGES = 100
MAX_LINE_BYTES = 8 * 1024 * 1024
CLOSE_GRACE = 2.0


class McpError(Exception):
    """Base MCP failure surfaced to callers (mapped to ``ToolResult.code``)."""

    code = "mcp_error"


class McpTimeout(McpError):
    code = "mcp_timeout"


class McpServerCrashed(McpError):
    code = "mcp_crashed"


class McpProtocolError(McpError):
    code = "mcp_protocol_error"


class McpRemoteError(McpError):
    code = "mcp_remote_error"

    def __init__(self, message: str, *, remote_code: int | None = None, data: Any = None) -> None:
        super().__init__(message)
        self.remote_code = remote_code
        self.data = data


@dataclass(slots=True)
class McpToolInfo:
    name: str
    description: str = ""
    input_schema: dict[str, Any] = field(default_factory=dict)
    annotations: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_payload(cls, payload: dict[str, Any]) -> McpToolInfo:
        schema = payload.get("inputSchema")
        annotations = payload.get("annotations")
        return cls(
            name=str(payload.get("name") or ""),
            description=str(payload.get("description") or ""),
            input_schema=dict(schema) if isinstance(schema, dict) else {},
            annotations=dict(annotations) if isinstance(annotations, dict) else {},
        )


class McpStdioClient:
    """One MCP server subprocess speaking newline-delimited JSON-RPC."""

    def __init__(
        self,
        config: McpServerConfig,
        *,
        timeout: float = REQUEST_TIMEOUT,
        max_restarts: int = MAX_RESTARTS,
        restart_window: float = RESTART_WINDOW,
        env: Mapping[str, str] | None = None,
        cwd: str | None = None,
        protocol_version: str = PROTOCOL_VERSION,
    ) -> None:
        self.config = config
        self.timeout = float(timeout)
        self.max_restarts = int(max_restarts)
        self.restart_window = float(restart_window)
        self.protocol_version = protocol_version
        self._base_env = dict(os.environ if env is None else env)
        self._cwd = cwd

        self._proc: asyncio.subprocess.Process | None = None
        self._pending: dict[int, asyncio.Future[Any]] = {}
        self._next_id = 0
        self._write_lock = asyncio.Lock()
        self._start_lock = asyncio.Lock()
        self._tasks: list[asyncio.Task[None]] = []
        self._closed = False

        self.restarts = 0
        self._restart_times: deque[float] = deque()
        self.stderr_lines: deque[str] = deque(maxlen=STDERR_LINES)
        self.bad_lines: deque[str] = deque(maxlen=10)
        self.bad_line_count = 0

        self.server_info: dict[str, Any] = {}
        self.capabilities: dict[str, Any] = {}
        self.negotiated_protocol: str | None = None

    # -- state -------------------------------------------------------------
    @property
    def name(self) -> str:
        return self.config.name

    @property
    def is_running(self) -> bool:
        proc = self._proc
        return proc is not None and proc.returncode is None

    @property
    def pid(self) -> int | None:
        return self._proc.pid if self._proc is not None else None

    @property
    def returncode(self) -> int | None:
        return self._proc.returncode if self._proc is not None else None

    def stderr_tail(self, limit: int = STDERR_LINES) -> list[str]:
        lines = list(self.stderr_lines)
        return lines[-limit:] if limit > 0 else lines

    def stderr_text(self, limit: int = STDERR_LINES) -> str:
        return "\n".join(self.stderr_tail(limit))

    # -- spawn / bootstrap -------------------------------------------------
    async def start(self) -> None:
        if self._closed:
            raise McpError(f"MCP client '{self.name}' is closed")
        async with self._start_lock:
            if self.is_running:
                return
            await self._bootstrap()

    async def _bootstrap(self) -> None:
        await self._spawn()
        try:
            await self._initialize()
        except BaseException:
            await self._kill_quietly()
            raise

    async def _spawn(self) -> None:
        if self._proc is not None and self._proc.returncode is None:
            return
        if self._proc is not None and self._tasks:
            # The previous child is gone; retire its readers before attaching a
            # new set, otherwise every restart would leak three tasks.
            await self._drain_tasks()
        env = dict(self._base_env)
        env.update(self.config.env)
        cwd = self.config.cwd or self._cwd
        if cwd:
            cwd = str(Path(cwd).expanduser())
        try:
            self._proc = await asyncio.create_subprocess_exec(
                self.config.command,
                *self.config.args,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
                cwd=cwd,
                limit=MAX_LINE_BYTES,
            )
        except FileNotFoundError as exc:
            raise McpError(
                f"cannot start MCP server '{self.name}': command not found: {self.config.command}"
            ) from exc
        except OSError as exc:
            raise McpError(f"cannot start MCP server '{self.name}': {exc}") from exc
        log.debug("started MCP server %s (pid=%s)", self.name, self._proc.pid)
        self._tasks = [
            asyncio.create_task(self._read_stdout(), name=f"mcp-{self.name}-stdout"),
            asyncio.create_task(self._read_stderr(), name=f"mcp-{self.name}-stderr"),
            asyncio.create_task(self._watch_exit(), name=f"mcp-{self.name}-exit"),
        ]

    async def _initialize(self) -> None:
        result = await self._send_request(
            "initialize",
            {
                "protocolVersion": self.protocol_version,
                "capabilities": {},
                "clientInfo": {"name": CLIENT_NAME, "version": CLIENT_VERSION},
            },
            self.timeout,
        )
        if not isinstance(result, dict):
            raise McpProtocolError(f"MCP server '{self.name}' returned a non-object initialize")
        self.server_info = dict(result.get("serverInfo") or {})
        self.capabilities = dict(result.get("capabilities") or {})
        self.negotiated_protocol = result.get("protocolVersion") or self.protocol_version
        await self._write_notification("notifications/initialized")

    async def _watch_exit(self) -> None:
        proc = self._proc
        if proc is None:
            return
        returncode = await proc.wait()
        if self._closed:
            return
        message = f"MCP server '{self.name}' exited with code {returncode}"
        tail = self.stderr_text(20)
        if tail:
            message += f"\nstderr tail:\n{tail}"
        log.warning(message)
        self._fail_pending(McpServerCrashed(message))

    def _fail_pending(self, exc: BaseException) -> None:
        pending = list(self._pending.values())
        self._pending.clear()
        for future in pending:
            if not future.done():
                future.set_exception(exc)

    async def _kill_quietly(self) -> None:
        proc = self._proc
        if proc is None:
            return
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:  # pragma: no cover - already gone
                pass
            try:
                await asyncio.wait_for(proc.wait(), CLOSE_GRACE)
            except (TimeoutError, asyncio.CancelledError):  # pragma: no cover - defensive
                pass
        await self._drain_tasks()

    async def _drain_tasks(self) -> None:
        tasks, self._tasks = self._tasks, []
        for task in tasks:
            if task is not asyncio.current_task() and not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    # -- request / notify ---------------------------------------------------
    async def _ensure_running(self) -> None:
        if self._closed:
            raise McpError(f"MCP client '{self.name}' is closed")
        if self.is_running:
            return
        async with self._start_lock:
            if self.is_running:
                return
            now = time.monotonic()
            while self._restart_times and now - self._restart_times[0] > self.restart_window:
                self._restart_times.popleft()
            if len(self._restart_times) >= self.max_restarts:
                raise McpServerCrashed(
                    f"MCP server '{self.name}' crashed {len(self._restart_times)} times within "
                    f"{int(self.restart_window)}s; giving up after {self.max_restarts} restarts"
                )
            self._restart_times.append(now)
            self.restarts += 1
            log.info("restarting MCP server %s (attempt %s)", self.name, self.restarts)
            await self._bootstrap()

    async def _send_request(self, method: str, params: Any, timeout: float) -> Any:
        self._next_id += 1
        request_id = self._next_id
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        payload = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
        try:
            await self._write(payload)
        except BaseException:
            self._pending.pop(request_id, None)
            raise
        try:
            return await asyncio.wait_for(future, timeout=timeout)
        except TimeoutError:
            self._pending.pop(request_id, None)
            await self._cancel_remote(request_id)
            raise McpTimeout(
                f"MCP server '{self.name}' did not answer {method} within {timeout:g}s"
            ) from None
        except asyncio.CancelledError:
            self._pending.pop(request_id, None)
            raise

    async def request(
        self, method: str, params: Any = None, *, timeout: float | None = None
    ) -> Any:
        await self._ensure_running()
        effective = self.timeout if timeout is None else float(timeout)
        return await self._send_request(method, {} if params is None else params, effective)

    async def notify(self, method: str, params: Any = None) -> None:
        await self._ensure_running()
        payload: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        await self._write(payload)

    async def _cancel_remote(self, request_id: int) -> None:
        payload = {
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": {"requestId": request_id, "reason": "timeout"},
        }
        try:
            await self._write(payload)
        except Exception:  # noqa: BLE001 - best effort, the caller already timed out
            pass

    async def _write_notification(self, method: str) -> None:
        await self._write({"jsonrpc": "2.0", "method": method})

    async def _write(self, payload: dict[str, Any]) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None or proc.returncode is not None:
            raise McpServerCrashed(f"MCP server '{self.name}' is not running")
        data = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        async with self._write_lock:
            try:
                proc.stdin.write(data)
                await proc.stdin.drain()
            except (BrokenPipeError, ConnectionResetError, RuntimeError) as exc:
                raise McpServerCrashed(f"MCP server '{self.name}' closed its stdin: {exc}") from exc

    # -- reading ------------------------------------------------------------
    async def _read_stdout(self) -> None:
        proc = self._proc
        if proc is None or proc.stdout is None:
            return
        while True:
            try:
                line = await proc.stdout.readline()
            except (ValueError, asyncio.LimitOverrunError):  # pragma: no cover - huge line
                self._record_bad_line("<line over limit>")
                continue
            except asyncio.CancelledError:
                raise
            if not line:
                return
            text = line.decode("utf-8", "replace").strip()
            if not text:
                continue
            try:
                message = json.loads(text)
            except (json.JSONDecodeError, ValueError):
                self._record_bad_line(text)
                continue
            if not isinstance(message, dict):
                self._record_bad_line(text)
                continue
            await self._dispatch(message)

    def _record_bad_line(self, text: str) -> None:
        self.bad_line_count += 1
        self.bad_lines.append(text[:200])
        log.warning("MCP server %s wrote a non-JSON line: %.120s", self.name, text)

    async def _read_stderr(self) -> None:
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        while True:
            try:
                line = await proc.stderr.readline()
            except (ValueError, asyncio.LimitOverrunError):  # pragma: no cover
                continue
            if not line:
                return
            text = line.decode("utf-8", "replace").rstrip("\n")
            self.stderr_lines.append(text)

    async def _dispatch(self, message: dict[str, Any]) -> None:
        if "method" in message:
            if message.get("id") is not None:
                if message["method"] == "ping":
                    await self._reply_result(message["id"], {})
                else:
                    # Server -> client request (sampling / roots / elicitation).
                    # Nini does not implement them yet: answer with a JSON-RPC
                    # error instead of letting the server wait forever.
                    await self._reply_unsupported(message["id"], str(message["method"]))
            return
        request_id = message.get("id")
        future = self._pending.pop(request_id, None) if isinstance(request_id, int) else None
        if future is None or future.done():
            return
        error = message.get("error")
        if error is not None:
            if isinstance(error, dict):
                future.set_exception(
                    McpRemoteError(
                        str(error.get("message") or "MCP error"),
                        remote_code=(
                            error.get("code") if isinstance(error.get("code"), int) else None
                        ),
                        data=error.get("data"),
                    )
                )
            else:  # pragma: no cover - non-conforming servers
                future.set_exception(McpRemoteError(str(error)))
            return
        future.set_result(message.get("result") or {})

    async def _reply_result(self, request_id: Any, result: dict[str, Any]) -> None:
        try:
            await self._write({"jsonrpc": "2.0", "id": request_id, "result": result})
        except McpError:  # pragma: no cover - server already gone
            pass

    async def _reply_unsupported(self, request_id: Any, method: str) -> None:
        try:
            await self._write(
                {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {
                        "code": -32601,
                        "message": f"method not supported by client: {method}",
                    },
                }
            )
        except McpError:  # pragma: no cover - server already gone
            pass

    # -- MCP operations -----------------------------------------------------
    async def list_tools(self, *, timeout: float | None = None) -> list[McpToolInfo]:
        tools: list[McpToolInfo] = []
        seen: set[str] = set()
        cursor: str | None = None
        for _ in range(MAX_TOOL_PAGES):
            params: dict[str, Any] = {} if cursor is None else {"cursor": cursor}
            result = await self.request("tools/list", params, timeout=timeout)
            if not isinstance(result, dict):
                raise McpProtocolError(f"MCP server '{self.name}' returned a non-object tools/list")
            page = result.get("tools")
            if page is None:
                page = []
            if not isinstance(page, list):
                raise McpProtocolError(
                    f"MCP server '{self.name}' returned a non-list tools payload"
                )
            for item in page:
                if not isinstance(item, dict):
                    continue
                tool = McpToolInfo.from_payload(item)
                if not tool.name or tool.name in seen:
                    continue
                seen.add(tool.name)
                tools.append(tool)
            next_cursor = result.get("nextCursor")
            if not isinstance(next_cursor, str) or not next_cursor:
                return tools
            cursor = next_cursor
        log.warning("MCP server %s exceeded %s tool pages; stopping", self.name, MAX_TOOL_PAGES)
        return tools

    async def call_tool(
        self,
        tool: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> dict[str, Any]:
        result = await self.request(
            "tools/call",
            {"name": tool, "arguments": dict(arguments or {})},
            timeout=timeout,
        )
        if not isinstance(result, dict):
            raise McpProtocolError(f"MCP server '{self.name}' returned a non-object tools/call")
        return result

    # -- shutdown -----------------------------------------------------------
    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        proc = self._proc
        if proc is None:
            await self._drain_tasks()
            return
        if proc.returncode is None:
            try:
                await asyncio.wait_for(self._write_notification("notifications/exit"), 1.0)
            except Exception:  # noqa: BLE001 - shutdown must never raise
                pass
        try:
            await asyncio.wait_for(proc.wait(), CLOSE_GRACE)
        except TimeoutError:
            try:
                proc.terminate()
            except ProcessLookupError:  # pragma: no cover - already gone
                pass
            try:
                await asyncio.wait_for(proc.wait(), CLOSE_GRACE)
            except TimeoutError:
                try:
                    proc.kill()
                except ProcessLookupError:  # pragma: no cover
                    pass
                await proc.wait()
        except asyncio.CancelledError:  # pragma: no cover - defensive
            raise
        self._fail_pending(McpError(f"MCP client '{self.name}' is closed"))
        if proc.stdin is not None:
            try:
                proc.stdin.close()
            except Exception:  # noqa: BLE001
                pass
        await self._drain_tasks()
        log.debug("closed MCP server %s", self.name)

    async def __aenter__(self) -> McpStdioClient:
        await self.start()
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.close()


__all__ = [
    "CLIENT_NAME",
    "CLIENT_VERSION",
    "MAX_RESTARTS",
    "PROTOCOL_VERSION",
    "REQUEST_TIMEOUT",
    "RESTART_WINDOW",
    "STDERR_LINES",
    "McpError",
    "McpProtocolError",
    "McpRemoteError",
    "McpServerCrashed",
    "McpStdioClient",
    "McpTimeout",
    "McpToolInfo",
]
