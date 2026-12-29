"""The SDK must bypass the proxy for a loopback service and keep it for remote URLs."""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest
from nini_client import NiniClient


def _poison_proxy_env(monkeypatch: pytest.MonkeyPatch, port: int = 9) -> None:
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.delenv(name, raising=False)
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        monkeypatch.setenv(name, f"http://127.0.0.1:{port}")
    for name in ("http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.setenv(name, f"http://127.0.0.1:{port}")


async def _start_local_server() -> tuple[asyncio.AbstractServer, int]:
    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        while True:
            line = await reader.readline()
            if not line or line in (b"\r\n", b"\n"):
                break
        body = json.dumps({"ok": True, "name": "nini", "version": "0.9.0"}).encode()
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
async def test_loopback_client_bypasses_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    _poison_proxy_env(monkeypatch)

    control = httpx.AsyncClient(base_url="http://127.0.0.1:4096")
    assert control._mounts
    await control.aclose()

    server, port = await _start_local_server()
    try:
        async with NiniClient(f"http://127.0.0.1:{port}", token="tok") as client:
            assert not client._http()._mounts
            health = await client.health()
        assert health["ok"] is True
    finally:
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
async def test_remote_client_keeps_proxy_behaviour(monkeypatch: pytest.MonkeyPatch) -> None:
    _poison_proxy_env(monkeypatch)
    async with NiniClient("http://example.com", token="tok") as client:
        assert client._http()._mounts
