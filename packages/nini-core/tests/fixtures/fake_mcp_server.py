#!/usr/bin/env python3
"""Deterministic fake MCP server for nini-core tests.

Newline-delimited JSON-RPC on stdin/stdout, exactly like a real stdio MCP
server. Tools:

* ``echo``  — returns the ``text`` argument (also as ``structuredContent``)
* ``add``   — returns ``a + b`` (JSON-RPC error when they are not numbers)
* ``sleep`` — blocks for ``seconds`` (used for client timeout tests)
* ``fail``  — returns ``isError: true``
* ``crash`` — writes half a JSON line and exits with code 17

Diagnostics files (paths come from env, so tests can assert precisely what the
client did):

* ``FAKE_MCP_INIT_FILE``   — touched on ``initialize`` / ``notifications/initialized``
* ``FAKE_MCP_EXIT_FILE``   — touched when ``notifications/exit`` is received
* ``FAKE_MCP_CALL_LOG``    — one JSON line per ``tools/call``
* ``FAKE_MCP_START_LOG``   — one line per process spawn (pid)

Flags: ``--page-size N`` (tools/list pagination), ``--bad-json`` (emit a
non-JSON line on the first ``tools/list``).
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

STATE = {"bad_json_sent": False, "initialized": False}

TOOLS = [
    {
        "name": "echo",
        "description": "Echo the given text back.",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string", "description": "Text to echo."}},
            "required": ["text"],
        },
    },
    {
        "name": "add",
        "description": "Add two numbers.",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "properties": {"a": {"type": "number"}, "b": {"type": "number"}},
            "required": ["a", "b"],
        },
    },
    {
        "name": "sleep",
        "description": "Sleep for a number of seconds.",
        "inputSchema": {
            "type": "object",
            "properties": {"seconds": {"type": "number"}},
        },
    },
    {
        "name": "fail",
        "description": "Always fail.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "crash",
        "description": "Kill the server process.",
        "inputSchema": {"type": "object", "properties": {}},
    },
]


def env_path(name: str) -> Path | None:
    value = os.environ.get(name)
    return Path(value).expanduser() if value else None


def touch(varname: str, content: str = "ok\n") -> None:
    path = env_path(varname)
    if path is None:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        handle.write(content)


def append_jsonl(varname: str, payload: dict) -> None:
    tap = env_path(varname)
    if tap is None:
        return
    with tap.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(payload, ensure_ascii=False) + "\n")


def send(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def send_result(request_id: object, result: dict) -> None:
    send({"jsonrpc": "2.0", "id": request_id, "result": result})


def send_error(request_id: object, code: int, message: str) -> None:
    send({"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}})


def text_result(text: str, *, structured: dict | None = None, is_error: bool = False) -> dict:
    result: dict = {"content": [{"type": "text", "text": text}], "isError": is_error}
    if structured is not None:
        result["structuredContent"] = structured
    return result


def handle_tools_list(request_id: object, params: dict, page_size: int) -> None:
    if STATE["bad_json_sent"] is False and os.environ.get("FAKE_MCP_BAD_JSON") == "1":
        sys.stdout.write("this is not json\n")
        sys.stdout.flush()
        STATE["bad_json_sent"] = True
    cursor = params.get("cursor")
    start = int(cursor) if isinstance(cursor, (str, int)) and str(cursor).isdigit() else 0
    page = TOOLS[start : start + max(page_size, 1)]
    result: dict = {"tools": page}
    if start + len(page) < len(TOOLS):
        result["nextCursor"] = str(start + len(page))
    send_result(request_id, result)


def handle_tools_call(request_id: object, params: dict) -> None:
    name = params.get("name")
    arguments = params.get("arguments") or {}
    if not isinstance(arguments, dict):
        arguments = {}
    append_jsonl("FAKE_MCP_CALL_LOG", {"tool": name, "args": arguments})
    print(f"[fake-mcp] call {name}", file=sys.stderr, flush=True)

    if name == "echo":
        send_result(
            request_id,
            text_result(
                str(arguments.get("text", "")), structured={"echo": arguments.get("text", "")}
            ),
        )
        return
    if name == "add":
        a, b = arguments.get("a"), arguments.get("b")
        if (
            isinstance(a, bool)
            or isinstance(b, bool)
            or not isinstance(a, (int, float))
            or not isinstance(b, (int, float))
        ):
            send_error(request_id, -32602, "a and b must be numbers")
            return
        send_result(request_id, text_result(str(a + b), structured={"sum": a + b}))
        return
    if name == "sleep":
        seconds = arguments.get("seconds", 1.0)
        try:
            time.sleep(float(seconds))
        except (TypeError, ValueError):
            send_error(request_id, -32602, "seconds must be a number")
            return
        send_result(request_id, text_result(f"slept {seconds}"))
        return
    if name == "fail":
        send_result(request_id, text_result("boom", is_error=True))
        return
    if name == "crash":
        sys.stdout.write('{"jsonrpc": "2.0", "id": ')
        sys.stdout.flush()
        os._exit(17)
    send_error(request_id, -32602, f"unknown tool: {name}")


def main(argv: list[str]) -> int:
    page_size = 100
    for index, arg in enumerate(argv):
        if arg == "--page-size" and index + 1 < len(argv):
            page_size = int(argv[index + 1])
        elif arg.startswith("--page-size="):
            page_size = int(arg.split("=", 1)[1])
    if os.environ.get("FAKE_MCP_BAD_JSON") == "1":
        STATE["bad_json_sent"] = False

    append_jsonl("FAKE_MCP_START_LOG", {"pid": os.getpid()})
    print(f"[fake-mcp] ready pid={os.getpid()}", file=sys.stderr, flush=True)

    for line in sys.stdin:
        text = line.strip()
        if not text:
            continue
        try:
            message = json.loads(text)
        except json.JSONDecodeError:
            print("[fake-mcp] bad request json", file=sys.stderr, flush=True)
            continue
        if not isinstance(message, dict):
            continue
        method = message.get("method")
        request_id = message.get("id")
        params = message.get("params") or {}
        if not isinstance(params, dict):
            params = {}

        if method == "initialize":
            touch("FAKE_MCP_INIT_FILE", "initialize\n")
            requested = params.get("protocolVersion") or "2025-06-18"
            send_result(
                request_id,
                {
                    "protocolVersion": requested,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": "fake-mcp", "version": "1.0.0"},
                },
            )
        elif method == "notifications/initialized":
            STATE["initialized"] = True
            touch("FAKE_MCP_INIT_FILE", "initialized\n")
        elif method == "notifications/exit":
            touch("FAKE_MCP_EXIT_FILE", "exit\n")
            return 0
        elif method == "notifications/cancelled":
            continue
        elif method == "ping":
            send_result(request_id, {})
        elif method == "tools/list":
            handle_tools_list(request_id, params, page_size)
        elif method == "tools/call":
            handle_tools_call(request_id, params)
        elif request_id is not None:
            send_error(request_id, -32601, f"method not found: {method}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
