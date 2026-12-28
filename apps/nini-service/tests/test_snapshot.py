"""v1.1 §11: snapshot is the cold-start path and must line up with WS replay."""

from __future__ import annotations

import asyncio
import json
import time

import httpx
import websockets
from fastapi.testclient import TestClient
from nini_service.runtime_stub import MemoryRuntime


def wait_for_messages(
    client: TestClient, session_id: str, count: int, timeout: float = 5.0
) -> list:
    deadline = time.monotonic() + timeout
    messages: list = []
    while time.monotonic() < deadline:
        messages = client.get(f"/api/sessions/{session_id}/messages").json()["items"]
        if len(messages) >= count:
            return messages
        time.sleep(0.02)
    raise AssertionError(f"expected {count} messages, got {len(messages)}")


def wait_for_last_seq(client: TestClient, session_id: str, timeout: float = 5.0) -> dict:
    """Wait until the local event log has caught up with the session.

    The stub runtime's events reach the local log through an async pump
    (`nini_service.app._pump_events`), so a snapshot taken right after a create
    can still report `last_seq: 0` on a loaded runner. Poll instead of racing it.
    """
    deadline = time.monotonic() + timeout
    body: dict = {}
    while time.monotonic() < deadline:
        body = client.get(f"/api/sessions/{session_id}/snapshot").json()
        if body.get("last_seq", 0) >= 1:
            return body
        time.sleep(0.02)
    raise AssertionError(f"expected last_seq >= 1, got {body.get('last_seq')!r}")


def test_snapshot_returns_everything_in_one_call(client: TestClient, app) -> None:
    session = client.post("/api/sessions", json={"title": "cold"}).json()
    client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "warm up"})
    messages = wait_for_messages(client, session["id"], 2)
    wait_for_last_seq(client, session["id"])

    response = client.get(f"/api/sessions/{session['id']}/snapshot")
    assert response.status_code == 200
    body = response.json()
    assert {"session", "messages", "last_seq"} <= set(body)
    # Pagination fields are additive; `last_seq` keeps its meaning.
    assert body["has_more"] is False
    assert body["oldest_seq"] == 1
    assert body["session"]["id"] == session["id"]
    assert body["session"]["title"] == "cold"
    assert isinstance(body["last_seq"], int)
    assert 1 <= body["last_seq"] <= app.state.stream.seq

    assert [message["id"] for message in body["messages"]] == [m["id"] for m in messages]
    for message in body["messages"]:
        assert isinstance(message["parts"], list) and message["parts"]
        assert {"id", "message_id", "type"} <= set(message["parts"][0])
    texts = [
        "".join(part.get("text") or "" for part in message["parts"]) for message in body["messages"]
    ]
    assert texts[0] == "warm up"
    assert "nini stub" in texts[1]


def test_snapshot_unknown_session_is_404(client: TestClient) -> None:
    response = client.get("/api/sessions/ses_missing/snapshot")
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


def test_snapshot_falls_back_to_list_messages(client: TestClient, app, monkeypatch) -> None:
    monkeypatch.delattr(MemoryRuntime, "snapshot", raising=False)
    assert not hasattr(app.state.runtime, "snapshot")
    session = client.post("/api/sessions", json={"title": "legacy"}).json()
    client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "no snapshot method"})
    wait_for_messages(client, session["id"], 2)
    wait_for_last_seq(client, session["id"])

    body = client.get(f"/api/sessions/{session['id']}/snapshot").json()
    assert body["session"]["id"] == session["id"]
    assert len(body["messages"]) == 2
    assert body["messages"][0]["parts"][0]["text"] == "no snapshot method"
    assert isinstance(body["last_seq"], int) and body["last_seq"] >= 1


def test_snapshot_last_seq_connects_to_ws(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "resume"})).json()
            await api.post(f"/api/sessions/{session['id']}/prompt", json={"text": "before"})
            deadline = time.monotonic() + 5
            snapshot: dict = {}
            while time.monotonic() < deadline:
                items = (await api.get(f"/api/sessions/{session['id']}/messages")).json()["items"]
                snapshot = (await api.get(f"/api/sessions/{session['id']}/snapshot")).json()
                if len(items) >= 2 and snapshot["last_seq"] >= 1:
                    break
                await asyncio.sleep(0.02)
            assert snapshot["last_seq"] >= 1
            assert len(snapshot["messages"]) == 2
            prompt = await api.post(f"/api/sessions/{session['id']}/prompt", json={"text": "after"})
            new_message_id = prompt.json()["message_id"]

        url = f"{live.ws}/ws?since={snapshot['last_seq']}&token={live.token}"
        async with websockets.connect(url) as ws:
            hello = json.loads(await asyncio.wait_for(ws.recv(), 5))
            assert hello["type"] == "server.hello"
            events: list[dict] = []
            created: dict | None = None
            for _ in range(300):
                try:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 2))
                except TimeoutError:
                    break
                events.append(event)
                if (
                    event["type"] == "message.created"
                    and event["data"]["message"]["id"] == new_message_id
                ):
                    created = event
                    break

        assert events, "no events after snapshot"
        assert all(event["seq"] > snapshot["last_seq"] for event in events)
        seqs = [event["seq"] for event in events]
        assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)
        assert created is not None, "new turn never reached the client"
        assert created["data"]["message"]["session"] == session["id"]
        assert "parts" not in created["data"]["message"], "WS messages must not carry parts"

    asyncio.run(scenario())
