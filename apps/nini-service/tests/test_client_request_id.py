"""T1229 — `Message.client_request_id` reaches the snapshot, history and frame.

The field is the client-generated retry key the prompt was sent with
(`client_request_id` / `Idempotency-Key`). A client that keeps an optimistic
local row can fold it onto the server row by this key even when the text is
empty (a pure-attachment prompt), which the text/time heuristic cannot do.

These tests pin the additive contract on the three server surfaces for both
runtimes (the in-repo stub and `nini_core.SqliteRuntime`), and that an old
message — one with no key — keeps its exact pre-T1229 shape.
"""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from typing import Any

import httpx
import websockets
from fastapi.testclient import TestClient
from nini_core import EchoProvider
from nini_core.api import SqliteRuntime
from nini_service.app import create_app
from nini_service.config import Settings

KEY = "01J9T1229-CLIENT-REQUEST-ID"


def wait_for_messages(
    client: TestClient, session_id: str, count: int, timeout: float = 5.0
) -> list[dict[str, Any]]:
    deadline = time.monotonic() + timeout
    messages: list[dict[str, Any]] = []
    while time.monotonic() < deadline:
        messages = client.get(f"/api/sessions/{session_id}/messages").json()["items"]
        if len(messages) >= count:
            return messages
        time.sleep(0.02)
    raise AssertionError(f"expected {count} messages, got {len(messages)}")


def by_id(messages: list[dict[str, Any]], message_id: str) -> dict[str, Any]:
    return next(message for message in messages if message["id"] == message_id)


# ---------------------------------------------------------------- stub runtime
def test_stub_snapshot_and_messages_carry_the_prompt_key(client: TestClient) -> None:
    session = client.post("/api/sessions", json={"title": "crid"}).json()
    response = client.post(
        f"/api/sessions/{session['id']}/prompt",
        json={"text": "hello keyed", "client_request_id": KEY},
    )
    assert response.status_code == 200
    message_id = response.json()["message_id"]

    messages = wait_for_messages(client, session["id"], 2)
    assert by_id(messages, message_id)["client_request_id"] == KEY

    snapshot = client.get(f"/api/sessions/{session['id']}/snapshot").json()
    assert by_id(snapshot["messages"], message_id)["client_request_id"] == KEY

    # The assistant row was not produced by a client prompt: no field at all.
    assistant = next(item for item in messages if item["role"] == "assistant")
    assert assistant.get("client_request_id") is None
    assert "client_request_id" not in assistant


def test_stub_attachment_only_prompt_is_matched_by_key(client: TestClient) -> None:
    """The motivation: empty text leaves nothing but the key to reconcile on."""
    session = client.post("/api/sessions", json={"title": "crid-file"}).json()
    response = client.post(
        f"/api/sessions/{session['id']}/prompt",
        json={
            "text": "",
            "attachments": [{"name": "a.png", "mime": "image/png", "size": 3}],
            "client_request_id": KEY + "-file",
        },
    )
    assert response.status_code == 200, response.text
    message_id = response.json()["message_id"]
    messages = wait_for_messages(client, session["id"], 2)
    user = by_id(messages, message_id)
    assert user["role"] == "user"
    assert user["client_request_id"] == KEY + "-file"


def test_stub_unkeyed_prompt_keeps_the_old_shape(client: TestClient) -> None:
    session = client.post("/api/sessions", json={"title": "crid-none"}).json()
    response = client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "no key"})
    message_id = response.json()["message_id"]

    messages = wait_for_messages(client, session["id"], 2)
    user = by_id(messages, message_id)
    assert user.get("client_request_id") is None
    assert "client_request_id" not in user

    snapshot = client.get(f"/api/sessions/{session['id']}/snapshot").json()
    assert "client_request_id" not in by_id(snapshot["messages"], message_id)


def test_stub_idempotency_retry_and_409_are_unchanged(client: TestClient) -> None:
    session = client.post("/api/sessions", json={"title": "crid-idem"}).json()
    url = f"/api/sessions/{session['id']}/prompt"
    first = client.post(url, json={"text": "once", "client_request_id": KEY})
    replay = client.post(url, json={"text": "once", "client_request_id": KEY})
    assert first.json()["message_id"] == replay.json()["message_id"]
    conflict = client.post(url, json={"text": "other", "client_request_id": KEY})
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "prompt_key_conflict"

    messages = wait_for_messages(client, session["id"], 2)
    users = [item for item in messages if item["role"] == "user"]
    assert len(users) == 1
    assert users[0]["client_request_id"] == KEY


def test_stub_message_created_frame_carries_the_prompt_key(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "crid-ws"})).json()
            key = KEY + "-ws"
            response = await api.post(
                f"/api/sessions/{session['id']}/prompt",
                json={"text": "hello ws", "client_request_id": key},
            )
            message_id = response.json()["message_id"]

        url = f"{live.ws}/ws?since=0&token={live.token}"
        async with websockets.connect(url) as ws:
            hello = json.loads(await asyncio.wait_for(ws.recv(), 5))
            assert hello["type"] == "server.hello"
            created = None
            for _ in range(200):
                try:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 2))
                except TimeoutError:
                    break
                if (
                    event["type"] == "message.created"
                    and event["data"]["message"]["id"] == message_id
                ):
                    created = event
                    break
            assert created is not None, "message.created never arrived"
            assert created["data"]["message"]["client_request_id"] == key

    asyncio.run(scenario())


# ---------------------------------------------------------------- core runtime
def _core_app(workspace: Path, home: Path) -> Any:
    runtime = SqliteRuntime(home / "core.db", workspace=workspace, provider=EchoProvider())
    return create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off"),
        runtime=runtime,
    )


def test_core_snapshot_messages_and_frame_carry_the_prompt_key(
    workspace: Path, tmp_path: Path
) -> None:
    app = _core_app(workspace, tmp_path / "home")
    key = KEY + "-core"
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        session = client.post("/api/sessions", json={"title": "crid-core"}).json()
        response = client.post(
            f"/api/sessions/{session['id']}/prompt",
            json={"text": "hello core keyed", "client_request_id": key},
        )
        assert response.status_code == 200, response.text
        message_id = response.json()["message_id"]

        deadline = time.monotonic() + 5
        snapshot: dict[str, Any] = {}
        while time.monotonic() < deadline:
            snapshot = client.get(f"/api/sessions/{session['id']}/snapshot").json()
            if any(item["id"] == message_id for item in snapshot["messages"]):
                break
            time.sleep(0.02)
        assert by_id(snapshot["messages"], message_id)["client_request_id"] == key

        page = client.get(f"/api/sessions/{session['id']}/messages").json()
        assert by_id(page["items"], message_id)["client_request_id"] == key

        # An assistant row (or any unkeyed row) carries no field.
        for message in snapshot["messages"]:
            if message["id"] != message_id:
                assert "client_request_id" not in message


def test_core_message_created_frame_carries_the_prompt_key(workspace: Path, tmp_path: Path) -> None:
    from live_server import LiveServer

    app = _core_app(workspace, tmp_path / "home")
    server = LiveServer(app).start()
    try:

        async def scenario() -> None:
            async with httpx.AsyncClient(
                base_url=server.http, headers=server.headers, timeout=30
            ) as api:
                session = (await api.post("/api/sessions", json={"title": "crid-core-ws"})).json()
                key = KEY + "-core-ws"
                response = await api.post(
                    f"/api/sessions/{session['id']}/prompt",
                    json={"text": "hello core ws", "client_request_id": key},
                )
                assert response.status_code == 200, response.text
                message_id = response.json()["message_id"]

            url = f"{server.ws}/ws?since=0&token={server.token}"
            async with websockets.connect(url) as ws:
                hello = json.loads(await asyncio.wait_for(ws.recv(), 10))
                assert hello["type"] == "server.hello"
                created = None
                for _ in range(500):
                    try:
                        event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    except TimeoutError:
                        break
                    if (
                        event["type"] == "message.created"
                        and event["data"]["message"]["id"] == message_id
                    ):
                        created = event
                        break
                assert created is not None, "core message.created never arrived"
                assert created["data"]["message"]["client_request_id"] == key

        asyncio.run(scenario())
    finally:
        server.stop()


def test_core_key_survives_ledger_expiry_and_daemon_restart(
    workspace: Path, tmp_path: Path
) -> None:
    """T1233: the key comes from `messages.client_request_id`, not the 24 h ledger.

    Simulates the ledger expiring/being swept and the daemon restarting against
    the same database: `snapshot` and `GET /messages` still answer the key.
    """
    import sqlite3

    home = tmp_path / "home"
    key = KEY + "-persist"
    app = _core_app(workspace, home)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        session = client.post("/api/sessions", json={"title": "persist"}).json()
        response = client.post(
            f"/api/sessions/{session['id']}/prompt",
            json={"text": "persist me", "client_request_id": key},
        )
        assert response.status_code == 200, response.text
        message_id = response.json()["message_id"]
        snapshot = client.get(f"/api/sessions/{session['id']}/snapshot").json()
        assert by_id(snapshot["messages"], message_id)["client_request_id"] == key

    conn = sqlite3.connect(home / "core.db")
    conn.execute("DELETE FROM prompt_keys")
    conn.commit()
    stored = conn.execute(
        "SELECT client_request_id FROM messages WHERE id=?", (message_id,)
    ).fetchone()
    conn.close()
    assert stored is not None and stored[0] == key

    restarted = _core_app(workspace, home)
    with TestClient(restarted) as client:
        client.headers["Authorization"] = f"Bearer {restarted.state.token}"
        snapshot = client.get(f"/api/sessions/{session['id']}/snapshot").json()
        assert by_id(snapshot["messages"], message_id)["client_request_id"] == key
        page = client.get(f"/api/sessions/{session['id']}/messages").json()
        assert by_id(page["items"], message_id)["client_request_id"] == key
