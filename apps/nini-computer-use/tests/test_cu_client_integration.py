"""Integration: the real nini-core MCP client drives this server over stdio.

This is the closest thing to "an agent will actually be able to use it": core's
``McpStdioClient`` spawns ``python -m nini_computer_use``, negotiates the
handshake, lists tools and executes one — exactly the path the CLI, the desktop
connector market and any remote session take (ADR-0003).
"""

from __future__ import annotations

import base64
import json
import sys
from pathlib import Path

import pytest
from nini_core.mcp.client import McpStdioClient
from nini_core.mcp.config import McpServerConfig

pytestmark = pytest.mark.asyncio

APP_DIR = Path(__file__).resolve().parents[1]


def make_client(nini_home: Path, helper: Path, *, permissions: str = "granted") -> McpStdioClient:
    env = {
        "PYTHONPATH": str(APP_DIR),
        "NINI_HOME": str(nini_home),
        "NINI_CU_HELPER": str(helper),
        "FAKE_HELPER_CALLS": str(nini_home / "calls.jsonl"),
        "FAKE_HELPER_PERMISSIONS": permissions,
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
    }
    config = McpServerConfig(
        name="computer-use",
        command=sys.executable,
        args=("-m", "nini_computer_use"),
        env=env,
    )
    return McpStdioClient(config, timeout=30.0)


async def test_core_client_handshake_list_tools_and_call_screenshot(nini_home, fake_helper) -> None:
    client = make_client(nini_home, fake_helper.path)
    async with client:
        assert client.server_info["name"] == "nini-computer-use"
        assert client.negotiated_protocol

        tools = await client.list_tools()
        names = [tool.name for tool in tools]
        assert len(names) == 17
        assert names[0] == "screenshot"
        assert "drag" in names and "type_text" in names
        screenshot_schema = tools[0].input_schema
        assert screenshot_schema["type"] == "object"

        raw = await client.call_tool("screenshot", {"display": 0})
        assert raw["isError"] is False
        image = raw["content"][0]
        assert image["type"] == "image" and image["mimeType"] == "image/png"
        png = base64.b64decode(image["data"])
        assert png[:8] == b"\x89PNG\r\n\x1a\n"
        assert raw["structuredContent"]["width"] == 320
        assert (nini_home / "computer-use" / "last.png").is_file()
        assert json.loads(raw["content"][1]["text"])["mimeType"] == "image/png"


async def test_core_client_sees_structured_permission_denied(nini_home, fake_helper) -> None:
    client = make_client(nini_home, fake_helper.path, permissions="denied")
    async with client:
        raw = await client.call_tool("mouse_move", {"x": 1, "y": 2})
        assert raw["isError"] is True
        error = raw["structuredContent"]["error"]
        assert error["code"] == "permission_denied"
        assert any("Privacy_Accessibility" in link for link in error["deeplinks"])


async def test_core_client_survives_a_bad_arguments_call(nini_home, fake_helper) -> None:
    from nini_core.mcp.client import McpRemoteError

    client = make_client(nini_home, fake_helper.path)
    async with client:
        with pytest.raises(McpRemoteError) as excinfo:
            await client.call_tool("click", {"x": "left", "y": 2})
        assert excinfo.value.remote_code == -32602
        assert excinfo.value.data["code"] == "bad_arguments"
        # The server is still healthy afterwards.
        assert (await client.call_tool("key", {"combo": "esc"}))["isError"] is False
