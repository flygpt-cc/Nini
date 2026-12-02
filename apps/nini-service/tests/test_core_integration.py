"""End-to-end against the real `nini_core.api.SqliteRuntime` (core-owned bus).

The stub tests cover the service in isolation; this file is the one that proves
the seam: `CoreStream` must expose the same `/ws` and `/snapshot` behaviour while
core owns `seq` and persistence.
"""

from __future__ import annotations

import asyncio
import json

import httpx
import websockets


def test_core_runtime_serves_rest_and_ws(core_live) -> None:
    server = core_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            created = await api.post("/api/sessions", json={})
            assert created.status_code == 201, created.text
            session = created.json()
            assert session["id"].startswith("ses_")
            assert session["title"] == "New session"
            assert session["cwd"] == str(server.app.state.settings.workspace)

            snapshot = (await api.get(f"/api/sessions/{session['id']}/snapshot")).json()
            assert snapshot["messages"] == []
            assert isinstance(snapshot["last_seq"], int)
            assert snapshot["last_seq"] >= 1  # session.created is already on the bus

            prompt = await api.post(
                f"/api/sessions/{session['id']}/prompt", json={"text": "hello core"}
            )
            assert prompt.status_code == 200, prompt.text

        url = f"{server.ws}/ws?since=0&token={server.token}"
        async with websockets.connect(url) as ws:
            hello = json.loads(await asyncio.wait_for(ws.recv(), 10))
            assert hello["type"] == "server.hello"
            assert hello["ts"].endswith("Z")
            events: list[dict] = []
            for _ in range(500):
                try:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                except TimeoutError:
                    break
                events.append(event)
                if event["type"] == "message.completed":
                    break

        types = [event["type"] for event in events]
        assert "session.created" in types
        assert "message.created" in types
        assert "part.delta" in types
        assert "message.completed" in types
        seqs = [event["seq"] for event in events]
        assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)
        assert all(event["ts"].endswith("Z") for event in events)
        assert all(event["v"] == 1 for event in events)

        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            session_id = session["id"]
            snap = (await api.get(f"/api/sessions/{session_id}/snapshot")).json()
            assert len(snap["messages"]) >= 2
            assert all(message["parts"] for message in snap["messages"])
            texts = [
                part.get("text") or "" for message in snap["messages"] for part in message["parts"]
            ]
            assert any("hello core" in text for text in texts)
            history = (await api.get(f"/api/sessions/{session_id}/messages")).json()
            assert len(history["items"]) == len(snap["messages"])

            # Reconnect exactly where the snapshot left off: new events only.
            again = await api.post(f"/api/sessions/{session_id}/prompt", json={"text": "second"})
            new_message_id = again.json()["message_id"]

        url = f"{server.ws}/ws?since={snap['last_seq']}&token={server.token}"
        async with websockets.connect(url) as ws:
            assert json.loads(await asyncio.wait_for(ws.recv(), 10))["type"] == "server.hello"
            seen = None
            for _ in range(500):
                try:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                except TimeoutError:
                    break
                assert event["seq"] > snap["last_seq"]
                if (
                    event["type"] == "message.created"
                    and event["data"]["message"]["id"] == new_message_id
                ):
                    seen = event
                    break
            assert seen is not None, "resumed stream never delivered the new turn"
            assert "parts" not in seen["data"]["message"]

    asyncio.run(scenario())


def test_core_runtime_accepts_pty_events(core_live) -> None:
    """PTY/file events are service-owned but must ride core's bus and seq."""
    server = core_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            created = (await api.post("/api/pty", json={"cols": 100, "rows": 30})).json()
        pty_id = created["pty_id"]
        url = f"{server.ws}/api/pty/{pty_id}?token={server.token}"
        async with websockets.connect(url) as ws:
            await asyncio.sleep(0.3)
            await ws.send("printf 'core-%s-pty\\n' ok\n")
            output = ""
            for _ in range(80):
                chunk = await asyncio.wait_for(ws.recv(), 5)
                output += chunk if isinstance(chunk, str) else chunk.decode()
                if "core-ok-pty" in output:
                    break
            assert "core-ok-pty" in output, output[-400:]
            await ws.send("exit\n")
            saw_exit = False
            for _ in range(80):
                frame = await asyncio.wait_for(ws.recv(), 5)
                if isinstance(frame, str) and '"pty.exit"' in frame:
                    saw_exit = True
                    break
            assert saw_exit, "no pty.exit frame"

        async with websockets.connect(f"{server.ws}/ws?since=0&token={server.token}") as events:
            assert json.loads(await asyncio.wait_for(events.recv(), 10))["type"] == "server.hello"
            exit_event = None
            for _ in range(500):
                try:
                    event = json.loads(await asyncio.wait_for(events.recv(), 3))
                except TimeoutError:
                    break
                if event["type"] == "pty.exit" and event["data"]["pty_id"] == pty_id:
                    exit_event = event
                    break
            assert exit_event is not None, "core bus never saw pty.exit"
            assert exit_event["data"]["code"] == 0

    asyncio.run(scenario())
