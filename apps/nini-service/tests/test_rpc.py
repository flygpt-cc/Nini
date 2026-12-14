"""WS RPC (contract §15): dispatch into the app, 200/404/409/413/403 guards."""

from __future__ import annotations

import asyncio
import base64
import json

import websockets
from nini_service import rpc as rpc_module


async def recv_until(ws, predicate, timeout: float = 10.0) -> dict:
    async with asyncio.timeout(timeout):
        while True:
            frame = json.loads(await ws.recv())
            if predicate(frame):
                return frame


async def call_rpc(ws, frame_id: str, method: str, path: str, body=None) -> dict:
    await ws.send(
        json.dumps({"type": "rpc", "id": frame_id, "method": method, "path": path, "body": body})
    )
    return await recv_until(
        ws, lambda frame: frame.get("type") == "rpc.result" and frame.get("id") == frame_id
    )


def test_rpc_create_and_read_session(live) -> None:
    async def scenario() -> None:
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_until(ws, lambda frame: frame["type"] == "server.hello")
            created = await call_rpc(ws, "create", "POST", "/api/sessions", {"title": "via relay"})
            assert created["status"] == 201, created
            session_id = created["body"]["id"]
            assert created["body"]["title"] == "via relay"

            fetched = await call_rpc(ws, "get", "GET", f"/api/sessions/{session_id}")
            assert fetched["status"] == 200
            assert fetched["body"]["id"] == session_id

            listed = await call_rpc(ws, "list", "GET", "/api/sessions?limit=5")
            assert listed["status"] == 200
            assert [item["id"] for item in listed["body"]["items"]] == [session_id]

    asyncio.run(scenario())


def test_rpc_prompt_streams_on_the_same_socket(live) -> None:
    async def scenario() -> None:
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_until(ws, lambda frame: frame["type"] == "server.hello")
            created = await call_rpc(ws, "s", "POST", "/api/sessions", {"title": "rpc"})
            session_id = created["body"]["id"]
            prompted = await call_rpc(
                ws,
                "p",
                "POST",
                f"/api/sessions/{session_id}/prompt",
                {"text": "hello from rpc"},
            )
            assert prompted["status"] == 200, prompted
            assert prompted["body"]["message_id"]
            completed = await recv_until(
                ws,
                lambda frame: (
                    frame["type"] == "message.completed" and frame["session"] == session_id
                ),
            )
            assert completed["data"]["message_id"]

    asyncio.run(scenario())


def test_rpc_unknown_session_is_404(live) -> None:
    async def scenario() -> None:
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_until(ws, lambda frame: frame["type"] == "server.hello")
            result = await call_rpc(ws, "x", "GET", "/api/sessions/ses_nope")
            assert result["status"] == 404
            assert result["body"]["code"] == "not_found"

    asyncio.run(scenario())


def test_rpc_stale_hash_is_409(live) -> None:
    async def scenario() -> None:
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_until(ws, lambda frame: frame["type"] == "server.hello")
            read = await call_rpc(ws, "r", "GET", "/api/files/content?path=hello.txt")
            assert read["status"] == 200
            stale = await call_rpc(
                ws,
                "w",
                "PUT",
                "/api/files/content",
                {"path": "hello.txt", "content": "new\n", "expected_hash": "deadbeef"},
            )
            assert stale["status"] == 409, stale
            assert stale["body"]["code"] == "conflict"

    asyncio.run(scenario())


def test_rpc_body_limit_leaves_room_for_the_relay_envelope(live) -> None:
    # The RPC envelope is the contract §15 body (capped at 8 MiB - 8 KiB of
    # slack for the envelope: 8_388_608 - 8_192 = 8_380_416). The relay's
    # bridged-payload cap is 16 MiB (T1003), so both directions fit.
    assert rpc_module.MAX_BODY_BYTES == 8 * 1024 * 1024 - 8 * 1024
    assert rpc_module.MAX_BODY_BYTES == 8_380_416

    async def scenario() -> None:
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_until(ws, lambda frame: frame["type"] == "server.hello")
            # a body of exactly MAX must still be dispatched, not 413'd
            room = rpc_module.MAX_BODY_BYTES - len('{"pad":""}')
            at_limit = {"pad": "x" * room}
            assert len(json.dumps(at_limit, separators=(",", ":"))) == rpc_module.MAX_BODY_BYTES
            accepted = await call_rpc(ws, "at-limit", "GET", "/api/info", at_limit)
            assert accepted["status"] == 200, accepted["status"]

            over_limit = await call_rpc(
                ws, "over-limit", "GET", "/api/info", {"pad": "x" * (room + 1)}
            )
            assert over_limit["status"] == 413, over_limit
            assert over_limit["body"]["code"] == "payload_too_large"

    asyncio.run(scenario())


def test_rpc_forbidden_paths_are_403(live) -> None:
    async def scenario() -> None:
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_until(ws, lambda frame: frame["type"] == "server.hello")
            for index, path in enumerate(
                [
                    "/health",
                    "/api/pty",
                    "/api/pty/pty_1",
                    "api/sessions",
                    "/ws",
                ]
            ):
                result = await call_rpc(ws, f"bad{index}", "GET", path)
                assert result["status"] == 403, (path, result)
                assert result["body"]["code"] == "forbidden"

    asyncio.run(scenario())


def test_rpc_workspaces_is_allowed_but_still_guarded(live, tmp_path) -> None:
    """`/api/workspaces` left `FORBIDDEN_PATHS`; the *path guard* still refuses `/`.

    The synthetic `("127.0.0.1", 0)` client dispatch uses is now inert: the
    authorisation is the channel that carried the frame, so nothing widens just
    because the synthetic address looks local (ADR §3.4).
    """

    async def scenario() -> None:
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_until(ws, lambda frame: frame["type"] == "server.hello")

            listed = await call_rpc(ws, "ls", "GET", "/api/workspaces")
            assert listed["status"] == 200, listed
            assert "roots" in listed["body"]

            wide = await call_rpc(ws, "wide", "POST", "/api/workspaces", {"path": "/"})
            assert wide["status"] == 422, wide
            assert wide["body"]["code"] == "path_too_broad"

            project = tmp_path / "rpc-project"
            project.mkdir()
            registered = await call_rpc(
                ws, "reg", "POST", "/api/workspaces", {"path": str(project)}
            )
            assert registered["status"] == 200, registered
            assert registered["body"]["root"]["path"] == str(project.resolve())

            removed = await call_rpc(ws, "rm", "DELETE", f"/api/workspaces?path={project}")
            assert removed["status"] == 200, removed
            assert removed["body"]["removed"] is True

    asyncio.run(scenario())


def test_rpc_rejects_bad_method_and_bad_body(live) -> None:
    async def scenario() -> None:
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_until(ws, lambda frame: frame["type"] == "server.hello")
            bad_method = await call_rpc(ws, "m", "TRACE", "/api/info")
            assert bad_method["status"] == 400, bad_method
            assert bad_method["body"]["code"] == "bad_method"
            await ws.send(
                json.dumps(
                    {"type": "rpc", "id": "b", "method": "POST", "path": "/api/info", "body": 7}
                )
            )
            bad_body = await recv_until(
                ws, lambda frame: frame["type"] == "rpc.result" and frame["id"] == "b"
            )
            assert bad_body["status"] == 400
            assert bad_body["body"]["code"] == "bad_request"

    asyncio.run(scenario())


def test_rpc_without_id_gets_a_400_result(live) -> None:
    async def scenario() -> None:
        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as ws:
            await recv_until(ws, lambda frame: frame["type"] == "server.hello")
            await ws.send(json.dumps({"type": "rpc", "method": "GET", "path": "/api/info"}))
            result = await recv_until(ws, lambda frame: frame["type"] == "rpc.result")
            assert result["status"] == 400
            assert result["id"] is None

    asyncio.run(scenario())


def test_rpc_dispatch_runs_through_the_auth_middleware(app, client) -> None:
    """The in-process dispatch carries the daemon's own token, never a bypass."""
    from nini_service.rpc import call_asgi

    assert client.get("/api/info").status_code == 200
    status, _, _ = asyncio.run(call_asgi(app, method="GET", path="/api/info", headers=[]))
    assert status == 401, "a request without the injected token must be refused"
    token = app.state.token
    status, _, _ = asyncio.run(
        call_asgi(
            app,
            method="GET",
            path="/api/info",
            headers=[(b"authorization", f"Bearer {token}".encode())],
        )
    )
    assert status == 200


def test_relay_frame_limit_carries_the_largest_files_raw_rpc_result() -> None:
    """T1003: a 10 MiB `files.raw` file fits the relay's default frame caps.

    `files.raw` returns its bytes base64'd inside one JSON `rpc.result`; at the
    contract §41 ceiling (10 MiB) that is ~13.98 MiB of decoded payload. The
    websockets client's `max_size` is the raw text frame (base64 of that payload
    plus the control envelope). Both must stay under the relay's default cap or
    the relay answers 1009 and drops every channel of the machine.
    """
    from nini_service.relay import RELAY_MAX_MESSAGE, RELAY_MAX_PAYLOAD

    raw = 10 * 1024 * 1024
    base64_len = ((raw + 2) // 3) * 4
    result = json.dumps(
        {
            "type": "rpc.result",
            "id": "rpc_abcdef",
            "status": 200,
            "body": {"content_type": "application/octet-stream", "base64": "x" * base64_len},
        }
    ).encode()
    outer = json.dumps(
        {
            "t": "frame",
            "ch": "ch_000001",
            "payload": base64.b64encode(result).decode("ascii"),
        },
        separators=(",", ":"),
    ).encode()
    assert len(result) <= RELAY_MAX_PAYLOAD
    assert len(outer) <= RELAY_MAX_MESSAGE


def test_call_asgi_cancellation_stops_a_streaming_response() -> None:
    """A cancelled in-process request must stop sending, not linger as a ghost."""

    async def scenario() -> None:
        sent = 0
        stopped = asyncio.Event()

        async def streaming_app(scope, receive, send) -> None:
            nonlocal sent
            await send({"type": "http.response.start", "status": 200, "headers": []})
            try:
                while sent < 100:
                    sent += 1
                    await send({"type": "http.response.body", "body": b"x", "more_body": True})
                    await asyncio.sleep(0.01)
            finally:
                stopped.set()

        task = asyncio.create_task(rpc_module.call_asgi(streaming_app, method="GET", path="/x"))
        while sent < 2:
            await asyncio.sleep(0.001)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        else:  # pragma: no cover - cancellation must propagate through call_asgi
            raise AssertionError("call_asgi swallowed cancellation")
        await asyncio.wait_for(stopped.wait(), 1.0)
        assert sent < 100

    asyncio.run(scenario())
