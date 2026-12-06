"""MCP Streamable HTTP client: handshake, SSE, sessions, errors and config.

The server is an in-process ``httpx.MockTransport`` that speaks enough MCP to
exercise the wire contract (headers, session id echo, JSON vs ``text/event-stream``,
``404`` session expiry, JSON-RPC errors) without opening a socket.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest
from nini_core.mcp.client import (
    HttpMcpClient,
    McpProtocolError,
    McpRemoteError,
    McpTimeout,
)
from nini_core.mcp.config import McpConfig, McpServerConfig, load_mcp_config
from nini_core.mcp.manager import STATE_RUNNING, McpManager
from nini_core.permission import PermissionManager
from nini_core.tools import default_registry

TOOLS = [
    {
        "name": "echo",
        "description": "Echo text.",
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
        "annotations": {"readOnlyHint": True},
    },
    {"name": "add", "description": "Add.", "inputSchema": {"type": "object"}},
]


class ChunkedStream(httpx.AsyncByteStream):
    """Yield pre-split byte chunks so SSE line reassembly is exercised."""

    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = chunks

    async def __aiter__(self):  # noqa: ANN204 - matches httpx.AsyncByteStream
        for chunk in self._chunks:
            yield chunk


class FakeMcpServer:
    """Stateful MCP server: initialize, tools/list, tools/call, optional SSE."""

    def __init__(
        self,
        *,
        sse: bool = False,
        expire_on_tool_call: bool = False,
        delay: float = 0.0,
    ) -> None:
        self.sse = sse
        self.expire_on_tool_call = expire_on_tool_call
        self.delay = delay
        self.records: list[tuple[httpx.Request, dict]] = []
        self.session: str | None = None
        self.session_counter = 0
        self.initialize_count = 0

    def _new_session(self) -> str:
        self.session_counter += 1
        self.session = f"sess-{self.session_counter}"
        return self.session

    def by_method(self, method: str) -> list[tuple[httpx.Request, dict]]:
        return [
            (request, payload)
            for request, payload in self.records
            if payload.get("method") == method
        ]

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        if self.delay:
            await asyncio.sleep(self.delay)
        payload = json.loads(request.content)
        self.records.append((request, payload))
        method = payload.get("method")

        if method == "initialize":
            self.initialize_count += 1
            session = self._new_session()
            result = {
                "protocolVersion": "2025-06-18",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "fake-http", "version": "1.0"},
            }
            return httpx.Response(
                200,
                json={"jsonrpc": "2.0", "id": payload["id"], "result": result},
                headers={"Mcp-Session-Id": session},
            )

        if method == "notifications/initialized":
            return httpx.Response(202)

        if request.headers.get("mcp-session-id") != self.session:
            return httpx.Response(404, text="session not found")

        if method == "tools/list":
            result = {"tools": TOOLS}
        elif method == "tools/call":
            name = (payload.get("params") or {}).get("name")
            if name == "expire" or self.expire_on_tool_call:
                self.expire_on_tool_call = False
                self.session = "expired"
                return httpx.Response(404, text="session not found")
            if name == "fail":
                return httpx.Response(
                    200,
                    json={
                        "jsonrpc": "2.0",
                        "id": payload["id"],
                        "error": {"code": -32000, "message": "boom", "data": {"x": 1}},
                    },
                )
            result = {
                "content": [{"type": "text", "text": f"ok:{name}"}],
                "isError": False,
            }
        else:
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "error": {"code": -32601, "message": "unknown method"},
                },
            )

        if self.sse:
            return self._sse(payload["id"], result)
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": payload["id"], "result": result})

    def _sse(self, request_id: int, result: dict) -> httpx.Response:
        encoded = json.dumps(result)
        # The JSON body is split across two ``data:`` lines *and* two byte
        # chunks: a correct parser joins both boundaries before decoding.
        chunks = [
            b": keep-alive\n\n",
            b"event: message\n",
            f'data: {{"jsonrpc":"2.0","id":{request_id},\n'.encode(),
            f'data: "result":{encoded}}}\n\n'.encode(),
            b"data: [DONE]\n\n",
        ]
        return httpx.Response(
            200,
            headers={"Content-Type": "text/event-stream"},
            stream=ChunkedStream(chunks),
        )


def http_config(
    *,
    headers: dict[str, str] | None = None,
    name: str = "remote",
) -> McpServerConfig:
    return McpServerConfig(
        name=name,
        transport="http",
        url="https://mcp.test/mcp",
        headers=dict(headers or {"Authorization": "Bearer test-token"}),
    )


def http_client(
    server: FakeMcpServer,
    *,
    timeout: float = 2.0,
    headers: dict[str, str] | None = None,
) -> HttpMcpClient:
    return HttpMcpClient(
        http_config(headers=headers),
        timeout=timeout,
        transport=httpx.MockTransport(server),
    )


# ---------------------------------------------------------------------------
# wire contract: headers, JSON body, session id
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_handshake_posts_json_with_headers_and_reuses_session():
    server = FakeMcpServer()
    client = http_client(server)
    await client.start()
    try:
        assert client.server_info["name"] == "fake-http"
        assert client.negotiated_protocol == "2025-06-18"
        assert "tools" in client.capabilities
        assert client.is_running
        assert client.session_id == "sess-1"

        tools = await client.list_tools()
        assert [tool.name for tool in tools] == ["echo", "add"]
        raw = await client.call_tool("echo", {"text": "hi"})
        assert raw["content"] == [{"type": "text", "text": "ok:echo"}]
        assert raw["isError"] is False

        for request, _ in server.records:
            assert request.method == "POST"
            assert request.url == "https://mcp.test/mcp"
            assert request.headers["content-type"].startswith("application/json")
            accept = request.headers["accept"]
            assert "application/json" in accept
            assert "text/event-stream" in accept
            assert request.headers["authorization"] == "Bearer test-token"

        # ``initialize`` starts the session; every later request echoes it.
        init_request, _ = server.by_method("initialize")[0]
        assert "mcp-session-id" not in init_request.headers
        for method in ("notifications/initialized", "tools/list", "tools/call"):
            for request, _ in server.by_method(method):
                assert request.headers["mcp-session-id"] == "sess-1"
                assert request.headers["mcp-protocol-version"] == "2025-06-18"
    finally:
        await client.close()


# ---------------------------------------------------------------------------
# SSE transport
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sse_response_reassembles_multiline_chunks():
    server = FakeMcpServer(sse=True)
    client = http_client(server)
    await client.start()
    try:
        tools = await client.list_tools()
        assert [tool.name for tool in tools] == ["echo", "add"]
        raw = await client.call_tool("echo", {"text": "sse"})
        assert raw["content"][0]["text"] == "ok:echo"
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_sse_done_without_result_is_a_protocol_error():
    async def handler(request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content)
        if payload.get("method") == "initialize":
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": payload["id"],
                    "result": {"protocolVersion": "2025-06-18"},
                },
                headers={"Mcp-Session-Id": "s"},
            )
        return httpx.Response(
            200,
            headers={"Content-Type": "text/event-stream"},
            stream=ChunkedStream([b"data: [DONE]\n\n"]),
        )

    client = HttpMcpClient(http_config(), timeout=2.0, transport=httpx.MockTransport(handler))
    await client.start()
    try:
        with pytest.raises(McpProtocolError):
            await client.call_tool("echo", {})
    finally:
        await client.close()


# ---------------------------------------------------------------------------
# session expiry, timeout, JSON-RPC error
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_404_reinitializes_once_and_retries():
    server = FakeMcpServer(expire_on_tool_call=True)
    client = http_client(server)
    await client.start()
    try:
        raw = await client.call_tool("echo", {"text": "after-expiry"})
        assert raw["content"][0]["text"] == "ok:echo"
        assert server.initialize_count == 2
        assert client.session_id == "sess-2"
        call_requests = [request for request, _ in server.by_method("tools/call")]
        assert len(call_requests) == 2
        assert call_requests[0].headers["mcp-session-id"] == "sess-1"
        assert call_requests[1].headers["mcp-session-id"] == "sess-2"
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_request_timeout_raises_mcp_timeout():
    server = FakeMcpServer(delay=1.0)
    client = http_client(server, timeout=0.1)
    with pytest.raises(McpTimeout):
        await client.start()
    await client.close()


@pytest.mark.asyncio
async def test_jsonrpc_error_maps_to_remote_error():
    server = FakeMcpServer()
    client = http_client(server)
    await client.start()
    try:
        with pytest.raises(McpRemoteError) as info:
            await client.call_tool("fail", {})
        assert info.value.remote_code == -32000
        assert info.value.data == {"x": 1}
    finally:
        await client.close()


# ---------------------------------------------------------------------------
# manager selects the HTTP client and reuses the registry bridge
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_manager_registers_tools_from_an_http_server(monkeypatch):
    import nini_core.mcp.manager as manager_mod

    server = FakeMcpServer()
    real_client = manager_mod.HttpMcpClient

    def factory(config, **kwargs):
        return real_client(config, transport=httpx.MockTransport(server), **kwargs)

    monkeypatch.setattr(manager_mod, "HttpMcpClient", factory)

    registry = default_registry()
    permissions = PermissionManager()
    config = McpConfig(servers={"remote": http_config(headers={})})
    manager = McpManager(config, registry=registry, permissions=permissions, timeout=2.0)
    try:
        states = await manager.start_all()
        assert states["remote"] == STATE_RUNNING
        assert manager.tool_names("remote") == ["mcp__remote__echo", "mcp__remote__add"]
        assert permissions.needs_approval("mcp__remote__echo") is True
        status = manager.status()[0]
        assert status["transport"] == "http"
        assert status["url"] == "https://mcp.test/mcp"
    finally:
        await manager.stop_all()


# ---------------------------------------------------------------------------
# config: url/command exclusivity, ws rejection, headers passthrough
# ---------------------------------------------------------------------------


def write_config(tmp_path: Path, servers: dict) -> Path:
    path = tmp_path / "mcp.json"
    path.write_text(json.dumps({"mcpServers": servers}), encoding="utf-8")
    return path


def test_config_accepts_http_url_and_expands_headers(tmp_path):
    path = write_config(
        tmp_path,
        {
            "remote": {
                "url": "https://mcp.test/${MCP_PATH}",
                "headers": {"Authorization": "Bearer ${MCP_TOKEN}"},
                "autoApprove": ["echo"],
                "disabled": False,
            }
        },
    )
    config = load_mcp_config(path, environ={"MCP_PATH": "mcp", "MCP_TOKEN": "s3cret"})
    server = config.get("remote")
    assert server is not None
    assert server.transport == "http"
    assert server.command == ""
    assert server.url == "https://mcp.test/mcp"
    assert server.headers == {"Authorization": "Bearer s3cret"}
    assert server.auto_approve is False
    assert server.auto_approve_tools == ("echo",)
    assert server.label == "https://mcp.test/mcp"


def test_config_command_and_url_are_mutually_exclusive(tmp_path):
    path = write_config(
        tmp_path,
        {"both": {"command": "srv", "url": "https://mcp.test/mcp"}},
    )
    config = load_mcp_config(path, environ={})
    assert "both" not in config.servers
    assert any("mutually exclusive" in warning for warning in config.warnings)


def test_config_rejects_websocket_url_with_hint(tmp_path):
    path = write_config(tmp_path, {"ws": {"url": "ws://mcp.test/socket"}})
    config = load_mcp_config(path, environ={})
    assert "ws" not in config.servers
    joined = "\n".join(config.warnings)
    assert "websocket" in joined
    assert "http://" in joined and "https://" in joined


def test_config_http_transport_requires_url(tmp_path):
    path = write_config(tmp_path, {"remote": {"transport": "http"}})
    config = load_mcp_config(path, environ={})
    assert "remote" not in config.servers
    assert any("requires a non-empty 'url'" in warning for warning in config.warnings)


def test_config_stdio_transport_rejects_url(tmp_path):
    path = write_config(tmp_path, {"remote": {"transport": "stdio", "url": "https://mcp.test/mcp"}})
    config = load_mcp_config(path, environ={})
    assert "remote" not in config.servers
    assert any("requires 'command'" in warning for warning in config.warnings)


def test_config_still_accepts_stdio_entries(tmp_path):
    path = write_config(tmp_path, {"local": {"command": "srv", "args": ["--x"]}})
    config = load_mcp_config(path, environ={})
    server = config.get("local")
    assert server is not None
    assert server.transport == "stdio"
    assert server.command == "srv"
    assert server.label == "srv --x"
