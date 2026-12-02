"""MCP stdio transport: newline-delimited JSON-RPC 2.0.

Why a hand-written loop: the surface Nini needs is three methods
(``initialize`` / ``tools/list`` / ``tools/call``), and the server must never
write anything but protocol lines to stdout — a stray ``print`` desynchronises
every MCP client. Keeping the loop here means the framing, the id correlation
and the error codes are readable in one file and testable without a socket.

Rules implemented:

* one JSON object per line on stdin/stdout, UTF-8, no BOM, no banners;
* ``initialize`` negotiates a protocol version we actually support;
* notifications (no ``id``) never get a response, including ``notifications/exit``;
* unknown methods → ``-32601``; unknown tools / invalid arguments → ``-32602``;
  malformed JSON → ``-32700`` with ``id: null`` (the client can still recover);
* ``tools/list`` works without macOS permissions — only ``tools/call`` fails.
"""

from __future__ import annotations

import json
import sys
from typing import Any, BinaryIO

from .errors import BadArguments, CuError
from .tools import (
    INSTRUCTIONS,
    SERVER_NAME,
    SERVER_VERSION,
    TOOL_NAMES,
    ComputerUseService,
    error_result,
)

PROTOCOL_VERSION = "2025-06-18"
SUPPORTED_PROTOCOLS = ("2025-06-18", "2025-03-26", "2024-11-05")

PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603


def _error(request_id: Any, code: int, message: str, data: Any = None) -> dict[str, Any]:
    body: dict[str, Any] = {
        "jsonrpc": "2.0",
        "id": request_id,
        "error": {"code": code, "message": message},
    }
    if data is not None:
        body["error"]["data"] = data
    return body


def _result(request_id: Any, result: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": request_id, "result": result}


class McpServer:
    """Single-threaded MCP server over a line-oriented stream pair."""

    def __init__(
        self,
        service: ComputerUseService,
        *,
        stdin: BinaryIO | None = None,
        stdout: BinaryIO | None = None,
        stderr: Any = None,
        protocol_version: str = PROTOCOL_VERSION,
    ) -> None:
        self.service = service
        self.stdin = stdin if stdin is not None else sys.stdin.buffer
        self.stdout = stdout if stdout is not None else sys.stdout.buffer
        self.stderr = stderr if stderr is not None else sys.stderr
        self.protocol_version = protocol_version
        self.negotiated: str | None = None
        self.closed = False
        self.requests_handled = 0
        self.last_activity: str | None = None

    # -- protocol ----------------------------------------------------------
    def handle(self, message: Any) -> dict[str, Any] | None:
        """Return the response object, or ``None`` for notifications."""
        if not isinstance(message, dict):
            return _error(None, INVALID_REQUEST, "request must be a JSON object")
        method = message.get("method")
        is_notification = "id" not in message or message.get("id") is None
        request_id = message.get("id")
        if not isinstance(method, str) or not method:
            return (
                None if is_notification else _error(request_id, INVALID_REQUEST, "missing 'method'")
            )

        if method == "notifications/initialized":
            return None
        if method == "notifications/cancelled":
            return None
        if method == "notifications/exit":
            self.closed = True
            return None
        if is_notification:
            # Unknown notifications are ignored per JSON-RPC; logging to stderr
            # keeps stdout protocol-only.
            print(f"nini-computer-use: ignoring notification {method}", file=self.stderr)
            return None

        try:
            if method == "initialize":
                return _result(request_id, self._initialize(message.get("params")))
            if method == "ping":
                return _result(request_id, {})
            if method == "tools/list":
                return _result(request_id, {"tools": self.service.list_tools()})
            if method == "tools/call":
                return self._tools_call(request_id, message.get("params"))
            if method in {"resources/list", "resources/templates/list", "prompts/list"}:
                return _error(request_id, METHOD_NOT_FOUND, f"{method} is not supported")
        except BadArguments as exc:
            return _error(request_id, INVALID_PARAMS, exc.message, exc.payload())
        except CuError as exc:  # pragma: no cover - defensively mapped
            return _result(request_id, error_result(exc))
        except Exception as exc:  # noqa: BLE001 - keep serving other requests
            print(f"nini-computer-use: internal error: {exc!r}", file=self.stderr)
            return _error(request_id, INTERNAL_ERROR, f"internal error: {type(exc).__name__}")
        return _error(request_id, METHOD_NOT_FOUND, f"method not found: {method}")

    def _initialize(self, params: Any) -> dict[str, Any]:
        requested = params.get("protocolVersion") if isinstance(params, dict) else None
        version = (
            requested
            if isinstance(requested, str) and requested in SUPPORTED_PROTOCOLS
            else self.protocol_version
        )
        self.negotiated = version
        client = params.get("clientInfo") if isinstance(params, dict) else None
        client_name = client.get("name") if isinstance(client, dict) else None
        print(
            f"nini-computer-use: initialize from {client_name or 'unknown client'} "
            f"(protocol {version})",
            file=self.stderr,
        )
        return {
            "protocolVersion": version,
            "capabilities": {"tools": {"listChanged": False}, "logging": {}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            "instructions": INSTRUCTIONS,
        }

    def _tools_call(self, request_id: Any, params: Any) -> dict[str, Any]:
        if not isinstance(params, dict):
            return _error(request_id, INVALID_PARAMS, "tools/call params must be an object")
        name = params.get("name")
        if not isinstance(name, str) or not name:
            return _error(request_id, INVALID_PARAMS, "tools/call needs a string 'name'")
        arguments = params.get("arguments")
        if arguments is None:
            arguments = {}
        if not isinstance(arguments, dict):
            return _error(request_id, INVALID_PARAMS, "'arguments' must be an object")
        if name not in TOOL_NAMES:
            unknown = BadArguments(f"unknown tool '{name}'", data={"tools": list(TOOL_NAMES)})
            return _error(request_id, INVALID_PARAMS, unknown.message, unknown.payload())
        try:
            return _result(request_id, self.service.call_tool(name, arguments))
        except BadArguments as exc:
            return _error(request_id, INVALID_PARAMS, exc.message, exc.payload())

    # -- loop --------------------------------------------------------------
    def serve_forever(self) -> int:
        while not self.closed:
            raw = self.stdin.readline()
            if not raw:
                break  # EOF: the host closed our stdin
            text = raw.decode("utf-8", "replace").strip()
            if not text:
                continue
            self.last_activity = text[:200]
            self.requests_handled += 1
            try:
                message = json.loads(text)
            except json.JSONDecodeError as exc:
                self._write(_error(None, PARSE_ERROR, f"invalid JSON: {exc.msg}"))
                continue
            try:
                response = self.handle(message)
            except CuError as exc:  # pragma: no cover - handle() already maps these
                response = _result(
                    message.get("id") if isinstance(message, dict) else None, error_result(exc)
                )
            if response is not None:
                self._write(response)
        return 0

    def _write(self, payload: dict[str, Any]) -> None:
        line = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
        try:
            self.stdout.write(line.encode("utf-8"))
            self.stdout.flush()
        except (BrokenPipeError, ValueError):  # pragma: no cover - host went away
            self.closed = True


__all__ = [
    "INTERNAL_ERROR",
    "INVALID_PARAMS",
    "INVALID_REQUEST",
    "METHOD_NOT_FOUND",
    "PARSE_ERROR",
    "PROTOCOL_VERSION",
    "SUPPORTED_PROTOCOLS",
    "McpServer",
]
