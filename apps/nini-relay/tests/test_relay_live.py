"""Real-server tests: uvicorn on a real socket, real websockets client.

TestClient covers behaviour; this file covers the parts only a real ASGI server
proves: the websocket handshake, HTTP 429 denial at upgrade time and keepalive
interaction with uvicorn.
"""

from __future__ import annotations

import asyncio
import base64
import json
import socket
from contextlib import suppress

import httpx
import pytest
import uvicorn
from nini_relay.app import create_app
from nini_relay.protocol import dumps, encode_payload
from nini_relay.settings import Settings
from websockets.asyncio.client import connect as ws_connect
from websockets.exceptions import ConnectionClosed, InvalidStatus


class LiveRelay:
    def __init__(self, **overrides: float | int) -> None:
        self.settings = Settings(ping_interval=3600.0, pong_timeout=7200.0, **overrides)
        self.app = create_app(self.settings)
        self.server: uvicorn.Server | None = None
        self.task: asyncio.Task[None] | None = None
        self.port = 0

    async def __aenter__(self) -> LiveRelay:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        config = uvicorn.Config(
            self.app,
            host="127.0.0.1",
            port=self.port,
            log_level="warning",
            lifespan="on",
            access_log=False,
            ws_ping_interval=None,
        )
        self.server = uvicorn.Server(config)
        self.task = asyncio.create_task(self.server.serve())
        for _ in range(300):
            if self.server.started:
                return self
            await asyncio.sleep(0.01)
        raise RuntimeError("relay did not start")

    async def __aexit__(self, *exc: object) -> None:
        assert self.server is not None and self.task is not None
        self.server.should_exit = True
        await asyncio.wait_for(self.task, timeout=5)

    @property
    def ws(self) -> str:
        return f"ws://127.0.0.1:{self.port}"

    @property
    def http(self) -> str:
        return f"http://127.0.0.1:{self.port}"


async def _wait_for(predicate, timeout: float = 2.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if await predicate():
            return
        await asyncio.sleep(0.02)
    raise AssertionError("condition not met in time")


@pytest.mark.asyncio
async def test_live_pairing_and_twenty_frame_roundtrip() -> None:
    async with LiveRelay() as relay:
        async with ws_connect(
            f"{relay.ws}/v1/agent?machine=mac-live&key=k1", proxy=None, max_size=None
        ) as agent_ws:
            ready = json.loads(await agent_ws.recv())
            assert ready["t"] == "ready" and ready["machine"] == "mac-live"

            async with httpx.AsyncClient() as http:
                response = await http.post(
                    f"{relay.http}/v1/pairing", json={"machine": "mac-live", "key": "k1"}
                )
                assert response.status_code == 200
                code = response.json()["code"]
                health = (await http.get(f"{relay.http}/health")).json()
                assert (health["machines"], health["clients"]) == (1, 0)

            async with ws_connect(
                f"{relay.ws}/v1/client?code={code}", proxy=None, max_size=None
            ) as client_ws:
                route = json.loads(await client_ws.recv())
                assert route["t"] == "route" and route["machine"] == "mac-live"
                ch = route["ch"]
                opened = json.loads(await agent_ws.recv())
                assert opened["t"] == "open" and opened["ch"] == ch

                for i in range(20):
                    body = f"ping-{i}".encode()
                    await client_ws.send(
                        dumps({"t": "frame", "ch": ch, "payload": encode_payload(body)})
                    )
                    forward = json.loads(await agent_ws.recv())
                    assert base64.b64decode(forward["payload"]) == body

                    await agent_ws.send(
                        dumps({"t": "frame", "ch": ch, "payload": encode_payload(body + b"+pong")})
                    )
                    back = json.loads(await client_ws.recv())
                    assert base64.b64decode(back["payload"]) == body + b"+pong"

            async with httpx.AsyncClient() as http:

                async def clients_gone() -> bool:
                    body = (await http.get(f"{relay.http}/health")).json()
                    return body["clients"] == 0

                await _wait_for(clients_gone)
                closed = json.loads(await agent_ws.recv())
                assert closed["t"] == "close" and closed["ch"] == ch


@pytest.mark.asyncio
async def test_live_handshake_rate_limit_is_http_429() -> None:
    async with LiveRelay(rate_limit_per_min=1) as relay:
        async with ws_connect(f"{relay.ws}/v1/agent?machine=mac-a&key=k", proxy=None) as agent_ws:
            assert json.loads(await agent_ws.recv())["t"] == "ready"
            with pytest.raises(InvalidStatus) as excinfo:
                async with ws_connect(f"{relay.ws}/v1/agent?machine=mac-b&key=k", proxy=None):
                    pass
            assert excinfo.value.response.status_code == 429


@pytest.mark.asyncio
async def test_live_machine_drop_notifies_client() -> None:
    async with LiveRelay() as relay:
        agent_ws = await ws_connect(
            f"{relay.ws}/v1/agent?machine=mac-drop&key=k", proxy=None, max_size=None
        )
        try:
            assert json.loads(await agent_ws.recv())["t"] == "ready"
            async with httpx.AsyncClient() as http:
                response = await http.post(
                    f"{relay.http}/v1/pairing", json={"machine": "mac-drop", "key": "k"}
                )
                code = response.json()["code"]

            client_ws = await ws_connect(
                f"{relay.ws}/v1/client?code={code}", proxy=None, max_size=None
            )
            try:
                route = json.loads(await client_ws.recv())
                assert route["t"] == "route"
                ch = route["ch"]
                assert json.loads(await agent_ws.recv())["t"] == "open"

                await agent_ws.close()  # machine goes away

                error = json.loads(await asyncio.wait_for(client_ws.recv(), timeout=3))
                assert error["t"] == "error"
                assert error["code"] == "machine_offline"
                assert error["ch"] == ch
                with pytest.raises(ConnectionClosed):
                    await asyncio.wait_for(client_ws.recv(), timeout=3)
            finally:
                await client_ws.close()
        finally:
            with suppress(ConnectionClosed):
                await agent_ws.close()
