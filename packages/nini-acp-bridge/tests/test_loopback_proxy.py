"""Local opencode clients must bypass the system / environment proxy.

Regression: with Clash (or any system proxy) active and no ``NO_PROXY``, httpx
sent ``http://127.0.0.1:<opencode service>`` requests to the proxy, so
``/api/sessions`` hung or returned 502 and the desktop could not list sessions.
"""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest
from nini_acp_bridge.live import Service
from nini_acp_bridge.opencode_http import OpenCodeHttpAdapter


def _poison_proxy_env(monkeypatch: pytest.MonkeyPatch, port: int = 9) -> None:
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.delenv(name, raising=False)
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        monkeypatch.setenv(name, f"http://127.0.0.1:{port}")
    for name in ("http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.setenv(name, f"http://127.0.0.1:{port}")


async def _start_local_server() -> tuple[asyncio.AbstractServer, int]:
    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        lines: list[bytes] = []
        while True:
            line = await reader.readline()
            if not line or line in (b"\r\n", b"\n"):
                break
            lines.append(line)
        body = json.dumps({"data": [], "cursor": None}).encode()
        writer.write(
            b"HTTP/1.1 200 OK\r\n"
            b"Content-Type: application/json\r\n"
            + f"Content-Length: {len(body)}\r\n".encode()
            + b"Connection: close\r\n\r\n"
            + body
        )
        await writer.drain()
        writer.close()
        await writer.wait_closed()

    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    return server, port


@pytest.mark.asyncio
async def test_adapter_bypasses_proxy_for_loopback_service(monkeypatch: pytest.MonkeyPatch) -> None:
    _poison_proxy_env(monkeypatch)

    # Control: with the proxy env set, a default client really does pick up
    # proxy mounts (so this test is not silently vacuous).
    control = httpx.AsyncClient(base_url="http://127.0.0.1:4096")
    assert control._mounts, "expected proxy mounts under HTTP_PROXY"
    await control.aclose()

    server, port = await _start_local_server()
    try:
        adapter = OpenCodeHttpAdapter(Service(url=f"http://127.0.0.1:{port}", password="pw"))
        client = adapter._http()
        assert not client._mounts
        sessions = await adapter.list_sessions()
        assert sessions == []
        await client.aclose()
    finally:
        server.close()
        await server.wait_closed()


def test_adapter_keeps_proxy_for_remote_service(monkeypatch: pytest.MonkeyPatch) -> None:
    _poison_proxy_env(monkeypatch)
    adapter = OpenCodeHttpAdapter(Service(url="https://remote.example.com", password="pw"))
    client = adapter._http()
    assert client._mounts
    asyncio.run(client.aclose())


def test_http_transport_bypasses_proxy_for_loopback(monkeypatch: pytest.MonkeyPatch) -> None:
    from nini_acp_bridge.http_transport import AcpHttpTransport

    _poison_proxy_env(monkeypatch)
    loop = AcpHttpTransport("http://127.0.0.1:4096", path="/api/v1/acp")
    asyncio.run(loop.start())
    assert loop._client is not None and not loop._client._mounts
    asyncio.run(loop.close())

    remote = AcpHttpTransport("https://agent.example.com", path="/api/v1/acp")
    asyncio.run(remote.start())
    assert remote._client is not None and remote._client._mounts
    asyncio.run(remote.close())


def test_event_stream_bypasses_proxy_for_loopback(monkeypatch: pytest.MonkeyPatch) -> None:
    from nini_acp_bridge import live

    captured: dict[str, object] = {}

    class RecordingClient:
        def __init__(self, *args: object, **kwargs: object) -> None:
            captured.update(kwargs)
            raise RuntimeError("stop before connecting")

    monkeypatch.setattr(live.httpx, "AsyncClient", RecordingClient)

    stream = live.EventStream(Service(url="http://127.0.0.1:49374", password="pw"))
    with pytest.raises(RuntimeError, match="stop before connecting"):
        asyncio.run(stream._once().__anext__())
    assert captured["trust_env"] is False

    captured.clear()
    remote = live.EventStream(Service(url="https://opencode.example.com", password="pw"))
    with pytest.raises(RuntimeError, match="stop before connecting"):
        asyncio.run(remote._once().__anext__())
    assert captured["trust_env"] is True
