"""PTY: shell echo through the WebSocket, resize control, exit + cleanup."""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest
import websockets


async def open_pty(live, **body) -> dict:
    async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
        response = await api.post("/api/pty", json=body)
        assert response.status_code == 200, response.text
        return response.json()


async def read_json_frame(ws, deadline: float = 5.0) -> dict:
    return json.loads(await asyncio.wait_for(ws.recv(), deadline))


def test_pty_echo_resize_and_exit(live) -> None:
    async def scenario() -> None:
        created = await open_pty(live, cols=100, rows=30)
        assert created["pty_id"].startswith("pty_")
        assert created["cols"] == 100
        assert created["rows"] == 30
        pty_id = created["pty_id"]

        url = f"{live.ws}/api/pty/{pty_id}?token={live.token}"
        async with websockets.connect(url) as ws:
            await asyncio.sleep(0.3)  # let the shell print its prompt
            await ws.send("printf 'nini-%s-ok\\n' out\n")
            output = ""
            for _ in range(80):
                chunk = await asyncio.wait_for(ws.recv(), 5)
                output += chunk if isinstance(chunk, str) else chunk.decode()
                if "nini-out-ok" in output:
                    break
            assert "nini-out-ok" in output, output[-400:]

            await ws.send(json.dumps({"resize": {"cols": 120, "rows": 40}}))
            await ws.send("echo after-resize\n")
            for _ in range(80):
                chunk = await asyncio.wait_for(ws.recv(), 5)
                output += chunk if isinstance(chunk, str) else chunk.decode()
                if "after-resize" in output:
                    break
            assert "after-resize" in output

            await ws.send("exit\n")
            exit_frame = None
            for _ in range(80):
                frame = await asyncio.wait_for(ws.recv(), 5)
                if isinstance(frame, str) and frame.startswith('{"type": "pty.exit"'):
                    exit_frame = json.loads(frame)
                    break
                if isinstance(frame, str) and '"pty.exit"' in frame:
                    exit_frame = json.loads(frame)
                    break
            assert exit_frame is not None, "no pty.exit frame"
            assert exit_frame["code"] == 0

        # The lifecycle event is also in the durable stream for /ws listeners.
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as events:
            assert (await read_json_frame(events))["type"] == "server.hello"
            found = None
            for _ in range(200):
                try:
                    event = json.loads(await asyncio.wait_for(events.recv(), 2))
                except TimeoutError:
                    break
                if event["type"] == "pty.exit" and event["data"]["pty_id"] == pty_id:
                    found = event
            assert found is not None
            assert found["data"]["code"] == 0

    asyncio.run(scenario())


def test_pty_unknown_id_is_rejected(live) -> None:
    async def scenario() -> None:
        url = f"{live.ws}/api/pty/pty_missing?token={live.token}"
        async with websockets.connect(url) as ws:
            frame = json.loads(await asyncio.wait_for(ws.recv(), 5))
            assert frame["type"] == "error"
            assert frame["code"] == "not_found"
            with pytest.raises(websockets.exceptions.ConnectionClosed) as caught:
                await asyncio.wait_for(ws.recv(), 5)
            assert caught.value.rcvd is not None
            assert caught.value.rcvd.code == 4404

    asyncio.run(scenario())


def test_pty_cwd_escape_is_403(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            response = await api.post("/api/pty", json={"cwd": "../..", "cols": 80, "rows": 24})
            assert response.status_code == 403

    asyncio.run(scenario())
