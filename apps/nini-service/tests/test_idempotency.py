"""HTTP/WS level deduplication: retried prompts, aborts and permission decisions.

The core tests prove the storage invariants; these prove the *service* keeps
them for real sockets and for the `nini_core` runtime, including a restart
(same database, new process).
"""

from __future__ import annotations

import asyncio
import json
import time

import httpx
import pytest
import websockets
from fastapi.testclient import TestClient
from live_server import LiveServer
from nini_service.app import create_app
from nini_service.config import Settings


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


def users(messages: list) -> list:
    return [message for message in messages if message.get("role") == "user"]


def assistants(messages: list) -> list:
    return [message for message in messages if message.get("role") == "assistant"]


# ------------------------------------------------------------------ stub runtime
def test_same_client_request_id_returns_the_same_message(client: TestClient) -> None:
    session = client.post("/api/sessions", json={"title": "idem"}).json()
    body = {"text": "hello", "client_request_id": "req-1"}

    first = client.post(f"/api/sessions/{session['id']}/prompt", json=body)
    second = client.post(f"/api/sessions/{session['id']}/prompt", json=body)

    assert first.status_code == second.status_code == 200
    assert first.json()["message_id"] == second.json()["message_id"]
    messages = wait_for_messages(client, session["id"], 2)
    assert len(users(messages)) == 1


def test_idempotency_key_header_is_honoured(client: TestClient) -> None:
    session = client.post("/api/sessions", json={"title": "header"}).json()
    url = f"/api/sessions/{session['id']}/prompt"
    first = client.post(url, json={"text": "header key"}, headers={"Idempotency-Key": "h-1"})
    second = client.post(url, json={"text": "header key"}, headers={"Idempotency-Key": "h-1"})
    assert first.json()["message_id"] == second.json()["message_id"]
    assert len(users(wait_for_messages(client, session["id"], 2))) == 1


def test_blank_client_request_id_is_not_idempotent(client: TestClient) -> None:
    session = client.post("/api/sessions", json={"title": "blank"}).json()
    url = f"/api/sessions/{session['id']}/prompt"
    first = client.post(url, json={"text": "hi", "client_request_id": "  "})
    second = client.post(url, json={"text": "hi", "client_request_id": ""})
    assert first.json()["message_id"] != second.json()["message_id"]
    assert len(users(wait_for_messages(client, session["id"], 3))) == 2


def test_reusing_a_key_for_other_text_is_409(client: TestClient) -> None:
    session = client.post("/api/sessions", json={"title": "conflict"}).json()
    url = f"/api/sessions/{session['id']}/prompt"
    client.post(url, json={"text": "first", "client_request_id": "k"})
    response = client.post(url, json={"text": "second", "client_request_id": "k"})
    assert response.status_code == 409
    assert response.json()["code"] == "prompt_key_conflict"
    assert len(users(wait_for_messages(client, session["id"], 2))) == 1


def test_overlong_client_request_id_is_rejected(client: TestClient) -> None:
    session = client.post("/api/sessions", json={"title": "long"}).json()
    url = f"/api/sessions/{session['id']}/prompt"
    body = client.post(url, json={"text": "hi", "client_request_id": "x" * 201})
    assert body.status_code == 422
    header = client.post(url, json={"text": "hi"}, headers={"Idempotency-Key": "x" * 201})
    assert header.status_code == 422
    assert header.json()["code"] == "unprocessable"
    assert users(client.get(f"/api/sessions/{session['id']}/messages").json()["items"]) == []


def test_ws_prompt_shortcut_is_idempotent(live) -> None:
    """The WS shortcut must not be a second, dumber path into `prompt()`."""

    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "ws"})).json()
        url = f"{live.ws}/ws?since=0&token={live.token}"
        async with websockets.connect(url) as ws:
            await asyncio.wait_for(ws.recv(), 5)  # server.hello
            acks = []
            for _ in range(2):
                await ws.send(
                    json.dumps(
                        {
                            "type": "prompt",
                            "session": session["id"],
                            "text": "same ws prompt",
                            "client_request_id": "ws-1",
                        }
                    )
                )
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    frame = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    if frame.get("type") == "ack":
                        acks.append(frame["data"]["message_id"])
                        break
        assert len(set(acks)) == 1, acks
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            items = (await api.get(f"/api/sessions/{session['id']}/messages")).json()["items"]
        assert len(users(items)) == 1

    asyncio.run(scenario())


# ------------------------------------------------------------------ core runtime
def _core_app(db_path, workspace, home):
    core_api = pytest.importorskip("nini_core.api")
    runtime = core_api.SqliteRuntime(db_path=db_path, workspace=workspace)
    return create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False),
        runtime=runtime,
    )


def test_core_runtime_concurrent_retries_create_one_message_and_one_turn(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.delenv("NINI_BASE_URL", raising=False)
    monkeypatch.delenv("NINI_API_KEY", raising=False)
    workspace = tmp_path / "ws"
    workspace.mkdir()
    server = LiveServer(_core_app(tmp_path / "core.db", workspace, tmp_path / "home")).start()
    try:

        async def scenario() -> None:
            async with httpx.AsyncClient(
                base_url=server.http, headers=server.headers, timeout=30
            ) as api:
                session = (await api.post("/api/sessions", json={"title": "burst"})).json()
                results = await asyncio.gather(
                    *[
                        api.post(
                            f"/api/sessions/{session['id']}/prompt",
                            json={"text": "burst text", "client_request_id": "burst-1"},
                        )
                        for _ in range(5)
                    ]
                )
                assert all(result.status_code == 200 for result in results), [
                    result.text for result in results
                ]
                ids = {result.json()["message_id"] for result in results}
                assert len(ids) == 1, ids

                deadline = time.monotonic() + 20
                items: list = []
                while time.monotonic() < deadline:
                    items = (await api.get(f"/api/sessions/{session['id']}/messages")).json()[
                        "items"
                    ]
                    if len(users(items)) == 1 and len(assistants(items)) == 1:
                        break
                    await asyncio.sleep(0.05)
                assert len(users(items)) == 1, items
                assert len(assistants(items)) == 1, "the retries started a second turn"

                events = (await api.get(f"/api/sessions/{session['id']}/snapshot")).json()
                assert events["last_seq"] >= 1

        asyncio.run(scenario())
    finally:
        server.stop()


def test_core_runtime_key_survives_a_restart(tmp_path, monkeypatch) -> None:
    """Same database, brand new process/app: the retry still answers, not duplicates."""
    monkeypatch.delenv("NINI_BASE_URL", raising=False)
    monkeypatch.delenv("NINI_API_KEY", raising=False)
    workspace = tmp_path / "ws"
    workspace.mkdir()
    db = tmp_path / "restart.db"
    home = tmp_path / "home"

    first_app = _core_app(db, workspace, home)
    with TestClient(first_app) as first:
        first.headers["Authorization"] = f"Bearer {first_app.state.token}"
        session = first.post("/api/sessions", json={"title": "restart"}).json()
        message_id = first.post(
            f"/api/sessions/{session['id']}/prompt",
            json={"text": "before restart", "client_request_id": "r-1"},
        ).json()["message_id"]
        time.sleep(0.2)  # let the stub-free echo turn finish before we stop

    # A different app, different runtime object, same sqlite file.
    second_app = _core_app(db, workspace, home)
    with TestClient(second_app) as second:
        second.headers["Authorization"] = f"Bearer {second_app.state.token}"
        replayed_id = second.post(
            f"/api/sessions/{session['id']}/prompt",
            json={"text": "before restart", "client_request_id": "r-1"},
        ).json()["message_id"]
        items = second.get(f"/api/sessions/{session['id']}/messages").json()["items"]

    assert replayed_id == message_id
    assert len(users(items)) == 1
    assert len(assistants(items)) == 1


def test_core_runtime_abort_is_silent_when_idle(core_live) -> None:
    server = core_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "abort"})).json()
            before = (await api.get(f"/api/sessions/{session['id']}/snapshot")).json()["last_seq"]
            results = [await api.post(f"/api/sessions/{session['id']}/abort") for _ in range(3)]
            after = (await api.get(f"/api/sessions/{session['id']}/snapshot")).json()["last_seq"]

        assert [result.status_code for result in results] == [200, 200, 200]
        assert [result.json()["aborted"] for result in results] == [False, False, False]
        assert after == before, "a no-op abort must not append an event"

    asyncio.run(scenario())


def test_core_runtime_snapshot_then_since_never_repeats_last_seq(core_live) -> None:
    server = core_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "snap"})).json()
            await api.post(f"/api/sessions/{session['id']}/prompt", json={"text": "go"})
            snapshot = (await api.get(f"/api/sessions/{session['id']}/snapshot")).json()
            last_seq = snapshot["last_seq"]
            await api.post(f"/api/sessions/{session['id']}/prompt", json={"text": "again"})

        url = f"{server.ws}/ws?since={last_seq}&token={server.token}"
        async with websockets.connect(url) as ws:
            hello = json.loads(await asyncio.wait_for(ws.recv(), 5))
            assert hello["type"] == "server.hello" and hello["seq"] == 0
            seen: list[int] = []
            for _ in range(60):
                try:
                    frame = json.loads(await asyncio.wait_for(ws.recv(), 2))
                except TimeoutError:
                    break
                seen.append(frame["seq"])
                if len(seen) >= 3:
                    break
        assert seen, "nothing was replayed"
        assert all(seq > last_seq for seq in seen), (last_seq, seen)
        assert last_seq not in seen

    asyncio.run(scenario())


# ------------------------------------------------------------------- permissions
def test_duplicate_permission_resolution_reports_effective_state(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "perm"})).json()
            request = await live.app.state.runtime.create_permission(
                session["id"], "bash", title="Run `ls`", payload={"cmd": "ls"}
            )
            first = await api.post(f"/api/permissions/{request.id}", json={"decision": "allow"})
            second = await api.post(
                f"/api/permissions/{request.id}", json={"decision": "deny", "by": "web"}
            )
        assert first.json()["decision"] == "allow"
        # The conflicting second decision must not be echoed as applied…
        assert second.status_code == 200
        assert second.json()["decision"] == "allow"
        assert second.json()["by"] == "cli"
        assert second.json()["status"] == "resolved"

    asyncio.run(scenario())


def test_duplicate_permission_resolution_appends_exactly_one_event(core_live) -> None:
    server = core_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "perm"})).json()

        # Reach into the runtime the app owns: seeding a pending request through
        # the store is the only way to get one without a model tool call.
        runtime = server.app.state.runtime
        await runtime.store.insert_permission(
            {
                "id": "perm_dup",
                "session": session["id"],
                "message_id": None,
                "tool": "bash",
                "title": "Run `ls`",
                "payload": {"cmd": "ls"},
                "status": "pending",
                "created_at": "2026-12-02T00:00:00+00:00",
            }
        )
        before = runtime.latest_seq
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            first = await api.post("/api/permissions/perm_dup", json={"decision": "allow"})
            second = await api.post("/api/permissions/perm_dup", json={"decision": "allow"})

        assert first.json()["decision"] == "allow"
        assert second.json()["decision"] == "allow"
        # T927: the write that closes the row is the announcer, so resolving an
        # approval **with nobody parked on it** publishes exactly one
        # `permission.resolved`. The old assertion here was ``latest_seq ==
        # before`` — it pinned that silence, which left a reconnecting client
        # showing a dialog nobody could answer any more. The duplicate POST is a
        # no-op on the row and must not append a second event.
        appended = [event for event in await runtime.replay(before)]
        assert [event["type"] for event in appended] == ["permission.resolved"]
        assert appended[0]["data"]["decision"] == "allow"
        assert runtime.latest_seq == before + 1
        row = await runtime.store.get_permission("perm_dup")
        assert row is not None and row["status"] == "resolved"
        assert row["decision"] == "allow"

    asyncio.run(scenario())
