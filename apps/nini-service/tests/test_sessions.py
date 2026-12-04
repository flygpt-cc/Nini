"""Sessions, messages, abort and permissions (contract §3)."""

from __future__ import annotations

import asyncio
import time

import httpx
import pytest
from fastapi.testclient import TestClient


def create_session(client: TestClient, **body) -> dict:
    response = client.post("/api/sessions", json=body)
    assert response.status_code == 201, response.text
    return response.json()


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


def test_create_list_get_delete(client: TestClient, workspace) -> None:
    session = create_session(client, title="demo", model="stub-model")
    assert session["id"].startswith("ses_")
    assert session["title"] == "demo"
    assert session["cwd"] == str(workspace)
    assert session["model"] == "stub-model"
    assert session["status"] == "idle"
    assert session["created_at"].endswith("Z")
    assert session["updated_at"].endswith("Z")

    listed = client.get("/api/sessions").json()["items"]
    assert [item["id"] for item in listed] == [session["id"]]

    detail = client.get(f"/api/sessions/{session['id']}")
    assert detail.status_code == 200
    assert detail.json() == session

    deleted = client.delete(f"/api/sessions/{session['id']}")
    assert deleted.status_code == 200
    assert deleted.json() == {"ok": True, "session_id": session["id"]}
    assert client.get(f"/api/sessions/{session['id']}").status_code == 404
    # The list body gained paging fields (additive, see test_session_pagination):
    # `items` keeps its shape so pre-cursor clients still read the array as before.
    assert client.get("/api/sessions").json() == {
        "items": [],
        "pinned": [],
        "has_more": False,
        "next_before": None,
    }


def test_limit_is_respected(client: TestClient) -> None:
    created = [create_session(client, title=f"s{i}")["id"] for i in range(3)]
    listed = client.get("/api/sessions?limit=2").json()["items"]
    assert len(listed) == 2
    assert {item["id"] for item in listed} <= set(created)


def test_cwd_is_resolved_inside_workspace(client: TestClient, workspace) -> None:
    session = create_session(client, cwd="src")
    assert session["cwd"] == str(workspace / "src")


def test_cwd_escape_is_403(client: TestClient) -> None:
    """R1: outside workspace ∪ registered roots is `root_not_allowed`, not 500.

    The message must teach the caller how to register the directory — the whole
    point of R1 is that `cd ~/other-repo && nini` can be made to work.
    """
    response = client.post("/api/sessions", json={"cwd": "../.."})
    assert response.status_code == 403
    body = response.json()
    assert body["code"] == "root_not_allowed"
    assert "POST /api/workspaces" in body["message"]


def test_unknown_session_is_404(client: TestClient) -> None:
    assert client.get("/api/sessions/ses_nope").status_code == 404
    assert client.get("/api/sessions/ses_nope").json()["code"] == "not_found"
    assert client.get("/api/sessions/ses_nope/messages").status_code == 404
    assert client.post("/api/sessions/ses_nope/prompt", json={"text": "hi"}).status_code == 404
    assert client.post("/api/sessions/ses_nope/abort").status_code == 404


def test_prompt_streams_and_history(client: TestClient) -> None:
    session = create_session(client, title="chat")
    response = client.post(
        f"/api/sessions/{session['id']}/prompt",
        json={"text": "hello there", "attachments": [{"path": "hello.txt"}]},
    )
    assert response.status_code == 200
    message_id = response.json()["message_id"]
    assert message_id.startswith("msg_")

    messages = wait_for_messages(client, session["id"], 2)
    assert [message["role"] for message in messages] == ["user", "assistant"]
    assert messages[0]["session"] == session["id"]
    texts = ["".join(part.get("text") or "" for part in message["parts"]) for message in messages]
    assert texts[0] == "hello there"
    assert "nini stub" in texts[1]
    assert messages[0]["parts"][1]["type"] == "file"

    limited = client.get(f"/api/sessions/{session['id']}/messages?limit=1").json()
    assert len(limited["items"]) == 1


def test_abort_leaves_session_idle(client: TestClient) -> None:
    session = create_session(client)
    client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "long"})
    aborted = client.post(f"/api/sessions/{session['id']}/abort")
    assert aborted.status_code == 200
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        status = client.get(f"/api/sessions/{session['id']}").json()["status"]
        if status == "idle":
            break
        time.sleep(0.02)
    assert status == "idle"


def test_unknown_permission_is_404(client: TestClient) -> None:
    response = client.post("/api/permissions/perm_nope", json={"decision": "allow"})
    assert response.status_code == 404


def test_permission_resolution_is_idempotent(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "perm"})).json()
            request = await live.app.state.runtime.create_permission(
                session["id"], "bash", title="Run `ls`", payload={"cmd": "ls"}
            )
            first = await api.post(f"/api/permissions/{request.id}", json={"decision": "allow"})
            second = await api.post(f"/api/permissions/{request.id}", json={"decision": "allow"})
            assert first.status_code == 200
            assert second.status_code == 200
            assert second.json()["decision"] == "allow"
            invalid = await api.post(f"/api/permissions/{request.id}", json={"decision": "maybe"})
            assert invalid.status_code == 422
            assert invalid.json()["code"] == "validation_error"

    asyncio.run(scenario())


def test_validation_errors_are_uniform(client: TestClient) -> None:
    response = client.post("/api/sessions", json={"title": 123})
    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "validation_error"
    assert "message" in body


def test_unknown_route_is_404_json(client: TestClient) -> None:
    response = client.get("/api/does-not-exist")
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


def test_engine_errors_keep_their_status(client: TestClient, app, monkeypatch) -> None:
    """Core raises typed errors; the service must not turn them into 500s."""
    errors = pytest.importorskip("nini_core.errors")
    session = create_session(client)

    async def busy(*_args, **_kwargs):
        raise errors.SessionBusy(session["id"])

    monkeypatch.setattr(app.state.runtime, "prompt", busy)
    response = client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "x"})
    assert response.status_code == 409
    assert response.json()["code"] == "session_busy"
