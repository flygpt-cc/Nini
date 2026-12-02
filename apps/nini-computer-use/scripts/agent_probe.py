#!/usr/bin/env python3
"""Drive this MCP server through nini-core's real stdio client.

This is the "an agent can actually use it" proof, and the reference for how the
CLI / web console / desktop connector market reach computer-use (ADR-0003): they
all speak MCP to the same ``nini-computer-use`` process, configured in
``~/.nini/mcp.json``.

Usage::

    uv run python apps/nini-computer-use/scripts/agent_probe.py
    # with the fake helper (no screen access required, produces a real PNG):
    NINI_CU_HELPER=apps/nini-computer-use/tests/fake_helper.py \
        uv run python apps/nini-computer-use/scripts/agent_probe.py
"""

from __future__ import annotations

import asyncio
import base64
import json
import sys
from pathlib import Path

APP_DIR = Path(__file__).resolve().parents[1]
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

from nini_core.mcp.client import McpRemoteError, McpStdioClient  # noqa: E402
from nini_core.mcp.config import McpServerConfig  # noqa: E402


async def main() -> int:
    config = McpServerConfig(
        name="computer-use",
        command=sys.executable,
        args=("-m", "nini_computer_use"),
        env={"PYTHONPATH": str(APP_DIR)},
    )
    client = McpStdioClient(config)
    failures = 0
    async with client:
        print("server   :", client.server_info.get("name"), client.server_info.get("version"))
        print("protocol :", client.negotiated_protocol)
        tools = await client.list_tools()
        print(f"tools ({len(tools)}):")
        for tool in tools:
            print(f"  - {tool.name:12s} {tool.description.splitlines()[0][:72]}")
        print("called   : mcp__computer-use__screenshot")
        raw = await client.call_tool("screenshot", {})
        if raw.get("isError"):
            error = raw["structuredContent"]["error"]
            print("  isError :", error["code"], "-", error["message"])
            for link in error.get("deeplinks", []):
                print("  deeplink:", link)
        else:
            image = next(item for item in raw["content"] if item["type"] == "image")
            png = base64.b64decode(image["data"])
            print(
                "  image   :",
                image["mimeType"],
                f"{len(png)} bytes",
                f"{raw['structuredContent']['width']}x{raw['structuredContent']['height']}",
                f"path={raw['structuredContent']['path']}",
            )
            if png[:8] != b"\x89PNG\r\n\x1a\n":
                failures += 1
                print("  ERROR   : payload is not a PNG")
        raw = await client.call_tool("list_windows", {})
        print(
            "called   : mcp__computer-use__list_windows ->",
            json.dumps(
                {
                    "isError": raw.get("isError"),
                    "code": (raw.get("structuredContent", {}).get("error", {}) or {}).get("code"),
                    "count": raw.get("structuredContent", {}).get("count"),
                }
            ),
        )
        try:
            await client.call_tool("click", {"x": "left", "y": 1})
            print("called   : mcp__computer-use__click {x:'left'} -> unexpectedly accepted")
            failures += 1
        except McpRemoteError as exc:
            print(
                "called   : mcp__computer-use__click {x:'left'} -> JSON-RPC",
                exc.remote_code,
                (exc.data or {}).get("code"),
            )
    return failures


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
