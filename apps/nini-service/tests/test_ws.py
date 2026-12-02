"""`/ws`: hello, ordered replay, since, ping/pong, prompt shortcut, resync."""

from __future__ import annotations

import asyncio
import json
import time

import httpx
import websockets


async def recv_event(ws, timeout: float = 5.0) -> dict:
    return json.loads(await asyncio.wait_for(ws.recv(), timeout))


async def drain(ws, idle: float = 0.3, limit: int = 500) -> list[dict]:
    events: list[dict] = []
    for _ in range(limit):
        try:
            raw = await asyncio.wait_for(ws.recv(), idle)
        except TimeoutError:
            break
        events.append(json.loads(raw))
    return events


async def wait_for_bus_seq(live, target: int, timeout: float = 5.0) -> int:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if live.app.state.stream.seq >= target:
            return live.app.state.stream.seq
        await asyncio.sleep(0.02)
    raise AssertionError(f"stream seq stuck at {live.app.state.stream.seq}, wanted {target}")


def test_hello_first_then_ordered_replay(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            ids = [
                (await api.post("/api/sessions", json={"title": f"s{i}"})).json()["id"]
                for i in range(2)
            ]
        await wait_for_bus_seq(live, 2)
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            hello = await recv_event(ws)
            assert hello["type"] == "server.hello"
            assert hello["seq"] == 0
            assert hello["session"] is None
            assert hello["data"]["protocol"] == 1
            assert hello["data"]["workspace"]
            assert hello["data"]["server_id"]
            events = await drain(ws, idle=0.4)

        assert events, "expected replayed events"
        seqs = [event["seq"] for event in events]
        assert seqs == sorted(seqs), seqs
        assert len(set(seqs)) == len(seqs), "duplicate seq in replay"
        assert min(seqs) >= 1
        created = {
            event["data"]["session"]["id"] for event in events if event["type"] == "session.created"
        }
        assert set(ids) <= created
        for event in events:
            assert {"v", "seq", "ts", "type", "session", "data"} <= set(event)
            assert event["v"] == 1
            assert event["ts"].endswith("Z")

    asyncio.run(scenario())


def test_since_skips_replayed_history(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            for i in range(3):
                await api.post("/api/sessions", json={"title": f"s{i}"})
        latest = await wait_for_bus_seq(live, 3)
        async with websockets.connect(f"{live.ws}/ws?since={latest}&token={live.token}") as ws:
            hello = await recv_event(ws)
            assert hello["type"] == "server.hello"
            async with httpx.AsyncClient(
                base_url=live.http, headers=live.headers, timeout=10
            ) as api:
                await api.post("/api/sessions", json={"title": "after-connect"})
            events = await drain(ws, idle=0.5)
        assert [event["seq"] for event in events] == sorted(event["seq"] for event in events)
        assert all(event["seq"] > latest for event in events)
        assert any(
            event["type"] == "session.created"
            and event["data"]["session"]["title"] == "after-connect"
            for event in events
        )

    asyncio.run(scenario())


def test_ping_pong(live) -> None:
    async def scenario() -> None:
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_event(ws)  # hello
            await drain(ws, idle=0.2)
            await ws.send(json.dumps({"type": "ping"}))
            for _ in range(50):
                frame = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if frame.get("type") == "pong":
                    assert isinstance(frame["seq"], int)
                    return
            raise AssertionError("no pong")

    asyncio.run(scenario())


def test_prompt_shortcut_streams(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "ws"})).json()
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_event(ws)
            await drain(ws, idle=0.2)
            await ws.send(
                json.dumps({"type": "prompt", "session": session["id"], "text": "ping ws"})
            )
            types: list[str] = []
            frames: list[dict] = []
            text = ""
            ack = None
            for _ in range(200):
                event = await recv_event(ws, timeout=5)
                frames.append(event)
                types.append(event["type"])
                if event["type"] == "ack":
                    ack = event
                if event["type"] == "part.delta":
                    text += event["data"]["delta"]
                if event["type"] == "message.completed":
                    break
            assert ack is not None and ack["data"]["message_id"]
            assert "message.completed" in types
            assert "message.created" in types
            assert "nini stub" in text
            assert event["data"]["usage"]["output_tokens"] >= 0
            created = [frame for frame in frames if frame["type"] == "message.created"]
            assert created and "parts" not in created[0]["data"]["message"]

    asyncio.run(scenario())


def test_ws_prompt_unknown_session_errors(live) -> None:
    async def scenario() -> None:
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_event(ws)
            await drain(ws, idle=0.2)
            await ws.send(json.dumps({"type": "prompt", "session": "ses_nope", "text": "x"}))
            for _ in range(50):
                event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if event["type"] == "error":
                    assert event["data"]["code"] == "not_found"
                    return
            raise AssertionError("no error frame")

    asyncio.run(scenario())


def test_replay_over_limit_asks_for_resync(live) -> None:
    async def scenario() -> None:
        live.app.state.stream.replay_limit = 2
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            for i in range(3):
                await api.post("/api/sessions", json={"title": f"r{i}"})
        await wait_for_bus_seq(live, 3)
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            assert (await recv_event(ws))["type"] == "server.hello"
            event = await recv_event(ws)
            assert event["type"] == "resync.required"
            assert event["data"]["since"] == 0
            assert event["data"]["latest"] >= 3

    asyncio.run(scenario())


def test_heartbeat_is_sent(live) -> None:
    async def scenario() -> None:
        live.app.state.settings.heartbeat_s = 0.05
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_event(ws)
            for _ in range(100):
                event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if event["type"] == "server.heartbeat":
                    assert event["data"]["uptime_s"] >= 0
                    return
            raise AssertionError("no heartbeat")

    asyncio.run(scenario())
