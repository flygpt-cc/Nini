"""Client SDK: REST surface (respx) and the WS event stream with since-reconnect."""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest
from nini_client import NiniClient, NiniHTTPError
from websockets.asyncio.server import serve

pytestmark = pytest.mark.asyncio

BASE = "https://svc.test"


async def test_health_does_not_send_token_but_info_does(respx_mock):
    respx_mock.get(f"{BASE}/health").mock(
        return_value=httpx.Response(200, json={"ok": True, "name": "nini", "version": "0.1.0"})
    )
    respx_mock.get(f"{BASE}/api/info").mock(
        return_value=httpx.Response(
            200,
            json={
                "server_id": "srv_1",
                "version": "0.1.0",
                "protocol": 1,
                "workspace": "/w",
                "capabilities": [],
            },
        )
    )
    async with NiniClient(BASE, token="tok") as client:
        assert (await client.health())["ok"] is True
        assert (await client.info())["server_id"] == "srv_1"

    assert "authorization" not in respx_mock.calls[0].request.headers
    assert respx_mock.calls[1].request.headers["authorization"] == "Bearer tok"


async def test_session_lifecycle_prompt_and_permission(respx_mock):
    create_route = respx_mock.post(f"{BASE}/api/sessions").mock(
        return_value=httpx.Response(200, json={"id": "ses_1", "title": "hi", "status": "idle"})
    )
    list_route = respx_mock.get(f"{BASE}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": [{"id": "ses_1"}]})
    )
    respx_mock.get(f"{BASE}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(
            200,
            json={
                "session": {"id": "ses_1", "status": "idle"},
                "messages": [
                    {
                        "id": "msg_1",
                        "session": "ses_1",
                        "role": "user",
                        "created_at": "2026-12-02T00:00:00Z",
                        "parts": [
                            {"id": "p1", "message_id": "msg_1", "type": "text", "text": "go"}
                        ],
                    }
                ],
                "last_seq": 7,
            },
        )
    )
    respx_mock.post(f"{BASE}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"message_id": "msg_1"})
    )
    respx_mock.post(f"{BASE}/api/permissions/perm_1").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )
    respx_mock.delete(f"{BASE}/api/sessions/ses_1").mock(return_value=httpx.Response(204))

    async with NiniClient(BASE, token="tok") as client:
        session = await client.create_session("hi")
        assert session["id"] == "ses_1"
        assert json.loads(create_route.calls[0].request.content) == {"title": "hi"}

        sessions = await client.list_sessions(5)
        assert sessions == [{"id": "ses_1"}]
        assert list_route.calls[0].request.url.params["limit"] == "5"

        snapshot = await client.snapshot("ses_1")
        assert snapshot["last_seq"] == 7
        assert snapshot["messages"][0]["parts"][0]["text"] == "go"
        assert await client.prompt("ses_1", "go") == "msg_1"
        await client.resolve_permission("perm_1", "allow")
        await client.delete_session("ses_1")


async def test_prompt_queue_flag_sets_the_body_field(respx_mock):
    """``queue=True`` is the only wire difference (contract §28)."""

    route = respx_mock.post(f"{BASE}/api/sessions/ses_1/prompt").mock(
        side_effect=[
            httpx.Response(
                202,
                json={"queued": True, "queue_id": "q_1", "position": 1, "message_id": None},
            ),
            httpx.Response(200, json={"message_id": "m_1"}),
        ]
    )
    async with NiniClient(BASE, token="tok") as client:
        # A queued prompt has no message yet, so the SDK returns "".
        assert await client.prompt("ses_1", "hi", queue=True) == ""
        assert await client.prompt("ses_1", "hi") == "m_1"

    assert json.loads(route.calls[0].request.content) == {"text": "hi", "queue": True}
    assert json.loads(route.calls[1].request.content) == {"text": "hi"}


async def test_files_and_pty_endpoints(respx_mock):
    respx_mock.get(f"{BASE}/api/files/content").mock(
        return_value=httpx.Response(200, json={"path": "a.txt", "content": "hi", "hash": "abc"})
    )
    put_route = respx_mock.put(f"{BASE}/api/files/content").mock(
        return_value=httpx.Response(200, json={"hash": "def"})
    )
    respx_mock.post(f"{BASE}/api/pty").mock(
        return_value=httpx.Response(200, json={"pty_id": "pty_1"})
    )
    async with NiniClient(BASE, token="tok") as client:
        content = await client.files_content("a.txt")
        assert content["hash"] == "abc"
        assert await client.write_file("a.txt", "new", expected_hash="abc") == {"hash": "def"}
        body = json.loads(put_route.calls[0].request.content)
        assert body == {"path": "a.txt", "content": "new", "expected_hash": "abc"}
        assert await client.create_pty(cols=120, rows=40) == "pty_1"


async def test_http_error_carries_status_and_code(respx_mock):
    respx_mock.get(f"{BASE}/api/sessions/ses_x").mock(
        return_value=httpx.Response(
            404, json={"error": {"code": "session_not_found", "message": "unknown"}}
        )
    )
    client = NiniClient(BASE, token="tok")
    with pytest.raises(NiniHTTPError) as caught:
        await client.get_session("ses_x")
    assert caught.value.status_code == 404
    assert caught.value.code == "session_not_found"
    await client.aclose()


async def test_events_reconnect_with_last_seq():
    paths: list[str] = []
    auth_headers: list[str | None] = []

    async def handler(ws):
        paths.append(ws.request.path)
        auth_headers.append(ws.request.headers.get("authorization"))
        if len(paths) == 1:
            await ws.send(json.dumps({"v": 1, "seq": 1, "type": "a", "data": {}}))
            await ws.send(json.dumps({"v": 1, "seq": 2, "type": "b", "data": {}}))
        else:
            await ws.send(json.dumps({"v": 1, "seq": 3, "type": "c", "data": {}}))
        await ws.close()

    async with serve(handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        client = NiniClient(f"http://127.0.0.1:{port}", token="tok")
        stream = client.events(since=0, initial_backoff=0.02)
        received = []
        for _ in range(3):
            received.append(await asyncio.wait_for(stream.__anext__(), timeout=5))
        await stream.aclose()
        await client.aclose()

    assert [event["seq"] for event in received] == [1, 2, 3]
    assert len(paths) >= 2
    assert "since=0" in paths[0]
    assert "since=2" in paths[1]
    # T1244: the bearer is in the header, never in the URL query.
    assert "token=" not in paths[0]
    assert "token=" not in paths[1]
    assert auth_headers[0] == "Bearer tok"


async def test_list_sessions_page_carries_cursor_and_has_more(respx_mock):
    route = respx_mock.get(f"{BASE}/api/sessions").mock(
        side_effect=[
            httpx.Response(
                200,
                json={
                    "items": [{"id": "ses_2"}, {"id": "ses_1"}],
                    "has_more": True,
                    "next_before": "CURSOR1",
                },
            ),
            httpx.Response(
                200, json={"items": [{"id": "ses_0"}], "has_more": False, "next_before": None}
            ),
            httpx.Response(
                200, json={"items": [{"id": "ses_0"}], "has_more": False, "next_before": None}
            ),
        ]
    )
    async with NiniClient(BASE, token="tok") as client:
        first = await client.list_sessions_page(limit=2)
        assert [item["id"] for item in first["items"]] == ["ses_2", "ses_1"]
        assert first["has_more"] is True
        assert first["next_before"] == "CURSOR1"

        second = await client.list_sessions_page(limit=2, before=first["next_before"])
        assert [item["id"] for item in second["items"]] == ["ses_0"]
        assert second["has_more"] is False
        assert second["next_before"] is None

        # `list_sessions` keeps returning the bare list and forwards the cursor.
        assert [item["id"] for item in await client.list_sessions(2, "CURSOR1")] == ["ses_0"]

    assert route.calls[0].request.url.params["limit"] == "2"
    assert "before" not in route.calls[0].request.url.params
    assert route.calls[1].request.url.params["before"] == "CURSOR1"


async def test_list_sessions_page_tolerates_a_pre_cursor_service(respx_mock):
    respx_mock.get(f"{BASE}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": [{"id": "ses_1"}]})
    )
    async with NiniClient(BASE, token="tok") as client:
        page = await client.list_sessions_page(30)
    assert page == {
        "items": [{"id": "ses_1"}],
        "pinned": [],
        "has_more": False,
        "next_before": None,
    }


async def test_update_session_patches_only_the_title(respx_mock):
    """Contract §35: `PATCH /api/sessions/{id}` with `{"title": ...}`."""
    route = respx_mock.patch(f"{BASE}/api/sessions/ses_1").mock(
        return_value=httpx.Response(
            200,
            json={
                "session": {
                    "id": "ses_1",
                    "title": "新名字",
                    "status": "idle",
                    "updated_at": "2026-05-03T08:00:00+00:00",
                    "pinned_at": None,
                }
            },
        )
    )
    async with NiniClient(BASE, token="tok") as client:
        session = await client.update_session("ses_1", title="新名字")

    assert session["id"] == "ses_1"
    assert session["title"] == "新名字"
    assert route.calls[0].request.method == "PATCH"
    assert json.loads(route.calls[0].request.content) == {"title": "新名字"}


async def test_update_session_surfaces_422_invalid_title(respx_mock):
    respx_mock.patch(f"{BASE}/api/sessions/ses_1").mock(
        return_value=httpx.Response(422, json={"code": "invalid_title", "message": "too long"})
    )
    async with NiniClient(BASE, token="tok") as client:
        with pytest.raises(NiniHTTPError) as failure:
            await client.update_session("ses_1", title="x" * 201)
    assert failure.value.status_code == 422
    assert failure.value.code == "invalid_title"


async def test_set_pin_uses_post_to_pin_and_delete_to_unpin(respx_mock):
    pinned_at = "2026-05-03T08:00:00.000Z"
    post_route = respx_mock.post(f"{BASE}/api/sessions/ses_1/pin").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "session": {"id": "ses_1", "pinned_at": pinned_at}}
        )
    )
    delete_route = respx_mock.delete(f"{BASE}/api/sessions/ses_1/pin").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "session": {"id": "ses_1", "pinned_at": None}}
        )
    )
    async with NiniClient(BASE, token="tok") as client:
        pinned = await client.set_pin("ses_1")
        assert pinned["pinned_at"] == pinned_at
        unpinned = await client.set_pin("ses_1", pinned=False)
        assert unpinned["pinned_at"] is None

    assert post_route.calls[0].request.method == "POST"
    assert delete_route.calls[0].request.method == "DELETE"


async def test_capability_detection_uses_hasattr():
    """`supports()`/feature probing is `hasattr`-based, so the new methods count."""
    client = NiniClient(BASE, token="tok")
    assert callable(getattr(client, "update_session", None))
    assert callable(getattr(client, "set_pin", None))


async def test_workspaces_list_and_register(respx_mock):
    """R1: the SDK mirrors `GET/POST /api/workspaces` verbatim."""
    root = {"id": "abc123def456", "path": "/w/repo", "name": "repo-abc123de"}
    respx_mock.get(f"{BASE}/api/workspaces").mock(
        return_value=httpx.Response(200, json={"roots": [root], "workspace": "/w"})
    )
    register = respx_mock.post(f"{BASE}/api/workspaces").mock(
        return_value=httpx.Response(200, json={"root": root})
    )
    async with NiniClient(BASE, token="tok") as client:
        listed = await client.list_workspaces()
        created = await client.register_workspace("/w/repo")
    assert listed["roots"] == [root] and listed["workspace"] == "/w"
    assert created["root"]["id"] == root["id"]
    assert json.loads(register.calls[0].request.content) == {"path": "/w/repo"}


async def test_delete_workspace_sends_path_and_force(respx_mock):
    """R4.1: `DELETE /api/workspaces?path=…&force=true` and the idempotent body."""
    route = respx_mock.delete(f"{BASE}/api/workspaces").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "removed": True, "path": "/w/repo", "root": {}}
        )
    )
    async with NiniClient(BASE, token="tok") as client:
        plain = await client.delete_workspace("/w/repo")
        forced = await client.delete_workspace("/w/repo", force=True)
    assert plain["removed"] is True
    assert forced["ok"] is True
    assert route.calls[0].request.url.params["path"] == "/w/repo"
    assert "force" not in route.calls[0].request.url.params
    assert route.calls[1].request.url.params["force"] == "true"


async def test_update_session_sends_both_fields(respx_mock):
    """R2.2: `PATCH` carries `cwd` next to `title`, and `hint` survives the 403."""
    session = {"id": "ses_1", "title": "t", "cwd": "/w/repo"}
    patch = respx_mock.patch(f"{BASE}/api/sessions/ses_1").mock(
        return_value=httpx.Response(200, json={"session": session})
    )
    async with NiniClient(BASE, token="tok") as client:
        moved = await client.update_session("ses_1", title="t", cwd="/w/repo")
    assert moved["cwd"] == "/w/repo"
    assert json.loads(patch.calls[0].request.content) == {"title": "t", "cwd": "/w/repo"}


async def test_root_not_allowed_surfaces_hint_and_path(respx_mock):
    """R4.2: the SDK exposes the one-line fix instead of only the status."""
    respx_mock.get(f"{BASE}/api/pty").mock()  # never called
    respx_mock.post(f"{BASE}/api/pty").mock(
        return_value=httpx.Response(
            403,
            json={
                "code": "root_not_allowed",
                "message": "/tmp is not inside a registered root",
                "hint": "nini workspace add /tmp",
                "path": "/tmp",
            },
        )
    )
    async with NiniClient(BASE, token="tok") as client:
        with pytest.raises(NiniHTTPError) as caught:
            await client.create_pty(cwd="/tmp")
    error = caught.value
    assert error.status_code == 403
    assert error.code == "root_not_allowed"
    assert error.hint == "nini workspace add /tmp"
    assert error.path == "/tmp"


async def test_files_routes_forward_root_only_when_given(respx_mock):
    """R2.1: no `root` for a legacy call; `root` is forwarded verbatim."""
    plain = respx_mock.get(f"{BASE}/api/files/tree").mock(
        return_value=httpx.Response(200, json={"path": ".", "children": []})
    )
    scoped = respx_mock.get(f"{BASE}/api/files/content").mock(
        return_value=httpx.Response(200, json={"path": "a.txt", "content": "x", "hash": "h"})
    )
    async with NiniClient(BASE, token="tok") as client:
        await client.files_tree(".", 2)
        await client.files_content("a.txt", root="/w/repo")
    assert "root" not in plain.calls[0].request.url.params
    assert scoped.calls[0].request.url.params["root"] == "/w/repo"


async def test_resolve_permission_sends_source_only_when_given(respx_mock):
    """T815: `source` is an optional additive body field (contract §21)."""
    route = respx_mock.post(f"{BASE}/api/permissions/perm_1").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )
    async with NiniClient(BASE, token="tok") as client:
        await client.resolve_permission("perm_1", "allow")
        await client.resolve_permission("perm_1", "allow", source="yes")
        await client.resolve_permission("perm_1", "deny", source="auto")
    bodies = [json.loads(call.request.content) for call in route.calls]
    assert bodies == [
        {"decision": "allow", "scope": "once"},
        {"decision": "allow", "scope": "once", "source": "yes"},
        {"decision": "deny", "scope": "once", "source": "auto"},
    ]
