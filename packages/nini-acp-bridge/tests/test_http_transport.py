"""`AcpHttpTransport`: connect handshake, SSE framing, correlation, HTTP errors.

The fake server is stdlib-only (``http.server`` in a thread) and speaks the
WorkBuddy dialect: ``POST /api/v1/acp/connect`` returns a connection id + token,
every later POST must carry ``acp-connection-id`` and a Bearer token, and the
reply is ``text/event-stream`` with ``:ok`` comments and ``event: message``
blocks. SSE bodies are written in two chunks per frame so the parser is tested
against split TCP reads, not just whole responses.
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest
from acp_helpers import Harness
from nini_acp_bridge.bridge import AcpBridge
from nini_acp_bridge.http_transport import AcpHttpTransport
from nini_acp_bridge.transport import AcpError, AcpProcessExited, AcpTimeout

pytestmark = pytest.mark.asyncio

CONNECT_ID = "conn-test-1"
SESSION_TOKEN = "tok-test-1"
CONNECT_PATH = "/api/v1/acp/connect"


class FakeAcpHttp:
    """Mutable state shared with the request handler."""

    def __init__(self) -> None:
        self.connects = 0
        self.requests: list[dict[str, Any]] = []
        self.headers: list[dict[str, str]] = []
        self.mode = "normal"  # normal | 406 | 500 | slow | trickle | stall
        self.next_session = 1


class _Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request: Any, client_address: Any) -> None:
        """A cancelled request leaves a half-written socket; that is expected."""


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def fake(self) -> FakeAcpHttp:
        return self.server.fake  # type: ignore[attr-defined]

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002 - stdlib name
        pass

    # ------------------------------------------------------------- responses
    def _bytes(self, status: int, body: bytes, content_type: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _json(self, status: int, payload: Any) -> None:
        self._bytes(status, json.dumps(payload).encode("utf-8"), "application/json")

    def _text(self, status: int, text: str) -> None:
        self._bytes(status, text.encode("utf-8"), "text/plain; charset=utf-8")

    def _sse(self, frames: list[dict[str, Any]]) -> None:
        """Chunked SSE: ``:ok``, then one split chunk-pair per event."""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()

        def chunk(data: bytes) -> None:
            self.wfile.write(f"{len(data):X}\r\n".encode("ascii") + data + b"\r\n")
            self.wfile.flush()

        chunk(b":ok\n\n")
        for frame in frames:
            text = json.dumps(frame, separators=(",", ":"), ensure_ascii=False)
            # Split every JSON object across two ``data:`` lines (SSE joins them
            # with a newline, which is insignificant whitespace inside JSON).
            pieces = [text[:1], text[1:]] if len(text) > 1 else [text]
            block = (
                b"event: message\n"
                + b"".join(b"data: " + piece.encode("utf-8") + b"\n" for piece in pieces)
                + b"\n"
            )
            middle = max(1, len(block) // 2)
            chunk(block[:middle])
            chunk(block[middle:])
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()

    def _stream_prompt(self, raw: bytes, *, mode: str) -> None:
        """A turn that outlives the flat request budget while staying alive.

        ``trickle``: one ``session/update`` every 0.1s for ~0.6s, then the result.
        ``stall``:  open the stream, send nothing at all.
        """
        frame = json.loads(raw or b"{}")
        request_id = frame.get("id")
        session_id = frame["params"]["sessionId"]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()

        def event(payload: dict[str, Any]) -> None:
            text = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
            block = b"event: message\ndata: " + text.encode("utf-8") + b"\n\n"
            self.wfile.write(f"{len(block):X}\r\n".encode("ascii") + block + b"\r\n")
            self.wfile.flush()

        try:
            self.wfile.write(b"5\r\n:ok\n\n\r\n")
            self.wfile.flush()
            if mode == "stall":
                time.sleep(3.0)  # a dead turn: never a byte, never a result
                return
            for index in range(6):
                time.sleep(0.1)
                event(
                    {
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": session_id,
                            "update": {
                                "sessionUpdate": "agent_thought_chunk",
                                "messageId": "msg_trickle_1",
                                "content": {"type": "text", "text": f"work {index} "},
                            },
                        },
                    }
                )
            event(
                {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "result": {"stopReason": "end_turn", "usage": {"inputTokens": 3}},
                }
            )
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass  # the client gave up (that is what ``stall`` asserts)

    # ------------------------------------------------------------------ post
    def do_POST(self) -> None:  # noqa: N802 - stdlib name
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length) if length else b""
        if self.path == CONNECT_PATH:
            self.fake.connects += 1
            if self.headers.get("x-codebuddy-request") != "1":
                self._text(400, "missing x-codebuddy-request")
                return
            self._json(200, {"connectionId": CONNECT_ID, "sessionToken": SESSION_TOKEN})
            return
        if self.path != "/api/v1/acp":
            self._text(404, f"no route {self.path}")
            return

        self.fake.headers.append({key.lower(): value for key, value in self.headers.items()})
        if self.fake.mode == "406":
            self._text(406, "Not Acceptable: accept must include text/event-stream")
            return
        if self.fake.mode == "500":
            self._text(500, "boom: agent crashed")
            return
        if self.fake.mode == "slow":
            time.sleep(1.0)
            self._json(200, {"jsonrpc": "2.0", "id": 1, "result": {}})
            return

        frame_method = None
        try:
            frame_method = json.loads(raw or b"{}").get("method")
        except json.JSONDecodeError:
            frame_method = None
        if self.fake.mode in ("trickle", "stall") and frame_method == "session/prompt":
            self._stream_prompt(raw, mode=self.fake.mode)
            return

        accept = self.headers.get("accept") or ""
        if "text/event-stream" not in accept:
            self._text(406, "Not Acceptable: missing text/event-stream")
            return
        if self.headers.get("acp-connection-id") != CONNECT_ID:
            self._text(401, "missing or wrong acp-connection-id")
            return
        if self.headers.get("authorization") != f"Bearer {SESSION_TOKEN}":
            self._text(401, "missing or wrong bearer token")
            return

        try:
            frame = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            self._text(400, "body is not JSON")
            return
        self.fake.requests.append(frame)
        method = frame.get("method")
        request_id = frame.get("id")

        if method == "initialize":
            self._sse(
                [
                    {
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "result": {
                            "protocolVersion": 1,
                            "agentInfo": {"name": "WorkBuddy (fake)", "version": "0.0.1"},
                            "agentCapabilities": {
                                "loadSession": True,
                                "sessionCapabilities": {"list": {}},
                            },
                            "authMethods": [],
                        },
                    }
                ]
            )
            return
        if method == "session/new":
            session_id = f"ses_http_{self.fake.next_session}"
            self.fake.next_session += 1
            self._sse(
                [
                    {
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "result": {
                            "sessionId": session_id,
                            "configOptions": [
                                {
                                    "id": "model",
                                    "type": "select",
                                    "currentValue": "default/model",
                                    "options": [
                                        {"value": "default/model", "name": "default/model"}
                                    ],
                                }
                            ],
                        },
                    }
                ]
            )
            return
        if method == "session/prompt":
            session_id = frame["params"]["sessionId"]
            self._sse(
                [
                    {
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": session_id,
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "messageId": "msg_http_1",
                                "content": {"type": "text", "text": "ok"},
                            },
                        },
                    },
                    {
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "result": {
                            "stopReason": "end_turn",
                            "usage": {"inputTokens": 5, "outputTokens": 1},
                        },
                    },
                ]
            )
            return
        if method == "session/cancel":
            self._sse([])
            return
        self._sse(
            [
                {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {"code": -32601, "message": f"method not found: {method}"},
                }
            ]
        )


@pytest.fixture
def http_server() -> Iterator[tuple[str, FakeAcpHttp]]:
    fake = FakeAcpHttp()
    server = _Server(("127.0.0.1", 0), _Handler)
    server.fake = fake  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address[:2]
    try:
        yield f"http://{host}:{port}", fake
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)


def _transport(url: str, *, timeout: float = 2.0) -> AcpHttpTransport:
    return AcpHttpTransport(
        url,
        connect_path=CONNECT_PATH,
        headers={"x-codebuddy-request": "1"},
        timeout=timeout,
    )


# ---------------------------------------------------------------------------
# Wire behaviour
# ---------------------------------------------------------------------------


async def test_connect_once_and_every_request_carries_the_session(
    http_server: tuple[str, FakeAcpHttp],
) -> None:
    url, fake = http_server
    transport = _transport(url)
    notices: list[tuple[str, dict]] = []
    transport.on_notification = lambda method, params: notices.append((method, params))
    try:
        await transport.start()
        init = await transport.request(
            "initialize", {"protocolVersion": 1, "clientCapabilities": {}}
        )
        assert init["agentInfo"]["name"] == "WorkBuddy (fake)"
        assert init["agentCapabilities"]["loadSession"] is True

        created = await transport.request("session/new", {"cwd": "/tmp", "mcpServers": []})
        session_id = created["sessionId"]
        assert session_id.startswith("ses_http_")

        result = await transport.request(
            "session/prompt",
            {"sessionId": session_id, "prompt": [{"type": "text", "text": "hi"}]},
        )
        assert result["stopReason"] == "end_turn"
        assert notices and notices[0][0] == "session/update"
        assert notices[0][1]["sessionId"] == session_id
    finally:
        await transport.close()

    assert fake.connects == 1
    assert [row.get("method") for row in fake.requests] == [
        "initialize",
        "session/new",
        "session/prompt",
    ]
    assert fake.headers, "no ACP request reached the server"
    for headers in fake.headers:
        assert headers.get("acp-connection-id") == CONNECT_ID
        assert headers.get("authorization") == f"Bearer {SESSION_TOKEN}"
        assert "text/event-stream" in headers.get("accept", "")


async def test_notification_is_dispatched_to_the_callback(
    http_server: tuple[str, FakeAcpHttp],
) -> None:
    url, _fake = http_server
    transport = _transport(url)
    notices: list[str] = []
    transport.on_notification = lambda method, params: notices.append(method)
    try:
        await transport.start()
        created = await transport.request("session/new", {"cwd": "/tmp", "mcpServers": []})
        await transport.request(
            "session/prompt",
            {"sessionId": created["sessionId"], "prompt": [{"type": "text", "text": "hi"}]},
        )
    finally:
        await transport.close()
    assert notices == ["session/update"]


# ---------------------------------------------------------------------------
# Error mapping
# ---------------------------------------------------------------------------


async def test_non_2xx_carries_the_body_as_an_acp_error(
    http_server: tuple[str, FakeAcpHttp],
) -> None:
    url, fake = http_server
    transport = _transport(url)
    try:
        await transport.start()
        await transport.request("initialize", {"protocolVersion": 1, "clientCapabilities": {}})

        fake.mode = "406"
        with pytest.raises(AcpError) as refused:
            await transport.request("session/new", {"cwd": "/tmp", "mcpServers": []})
        assert refused.value.code == 406
        assert "Not Acceptable" in str(refused.value)

        fake.mode = "500"
        with pytest.raises(AcpError) as broken:
            await transport.request("session/new", {"cwd": "/tmp", "mcpServers": []})
        assert broken.value.code == 500
        assert "boom: agent crashed" in str(broken.value)
    finally:
        fake.mode = "normal"
        await transport.close()


async def test_sse_done_marker_is_handled() -> None:
    transport = AcpHttpTransport("http://127.0.0.1:9")
    done, value = await transport._dispatch_sse(None, ["[DONE]"], want_id=None)
    assert done is True
    assert transport._finish_stream(value, want_id=None, method="notify") is None
    with pytest.raises(AcpError):
        transport._finish_stream(value, want_id=7, method="initialize")


async def test_prompt_idle_budget_survives_a_long_streaming_turn(
    http_server: tuple[str, FakeAcpHttp],
) -> None:
    """Same rule over HTTP: progress extends the turn, the wall clock does not."""
    url, fake = http_server
    transport = _transport(url, timeout=0.2)  # flat budget far below the turn
    try:
        await transport.start()
        created = await transport.request("session/new", {"cwd": "/tmp", "mcpServers": []})
        fake.mode = "trickle"  # ~0.6s of streamed progress
        result = await transport.request(
            "session/prompt",
            {"sessionId": created["sessionId"], "prompt": [{"type": "text", "text": "go"}]},
            idle_timeout=0.5,
        )
        assert result["stopReason"] == "end_turn"
    finally:
        fake.mode = "normal"
        await transport.close()


async def test_prompt_idle_budget_fails_a_silent_stream_with_its_own_number(
    http_server: tuple[str, FakeAcpHttp],
) -> None:
    url, fake = http_server
    transport = _transport(url, timeout=5.0)
    try:
        await transport.start()
        created = await transport.request("session/new", {"cwd": "/tmp", "mcpServers": []})
        fake.mode = "stall"
        with pytest.raises(AcpTimeout) as excinfo:
            await transport.request(
                "session/prompt",
                {"sessionId": created["sessionId"], "prompt": [{"type": "text", "text": "go"}]},
                idle_timeout=0.2,
            )
    finally:
        fake.mode = "normal"
        await transport.close()
    message = str(excinfo.value)
    assert "no progress for 0.2s" in message, message
    assert "did not answer within" not in message, message


async def test_timeout_maps_to_acp_timeout(http_server: tuple[str, FakeAcpHttp]) -> None:
    url, fake = http_server
    transport = _transport(url, timeout=0.2)
    try:
        await transport.start()
        fake.mode = "slow"
        with pytest.raises(AcpTimeout):
            await transport.request("initialize", {"protocolVersion": 1, "clientCapabilities": {}})
    finally:
        fake.mode = "normal"
        await transport.close()


# ---------------------------------------------------------------------------
# Bridge end-to-end over HTTP
# ---------------------------------------------------------------------------


async def test_bridge_runs_a_turn_over_http(http_server: tuple[str, FakeAcpHttp], tmp_path) -> None:
    url, fake = http_server
    bridge = AcpBridge(
        command=None,
        http_url=url,
        http_connect=CONNECT_PATH,
        http_headers={"x-codebuddy-request": "1"},
        state_dir=tmp_path / "state",
        request_timeout=3.0,
        permission_timeout=1.0,
        abort_timeout=3.0,
    )
    harness = Harness(bridge)
    try:
        init = await harness.result("initialize", {"protocol": 1, "workspace": str(tmp_path)})
        assert init["agent"]["name"] == "WorkBuddy (fake)"
        assert init["health"]["transport"] == "http"
        assert init["health"]["ready"] is True

        session = await harness.result("sessions.create", {"cwd": str(tmp_path)})
        assert session["id"].startswith("ses_http_")
        assert session["model"] == "default/model"

        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "hi"})
        events = await harness.wait_type("turn.finished", start=start)
        assert events[-1]["data"]["reason"] == "completed"
        assert "part.delta" in harness.event_types(start)
        assert fake.connects == 1
    finally:
        await bridge.on_shutdown()


async def test_bridge_surfaces_http_500_as_adapter_failed(
    http_server: tuple[str, FakeAcpHttp], tmp_path
) -> None:
    """A 5xx on a call becomes adapter_failed with the body, not a hang."""
    url, _fake = http_server
    bridge = AcpBridge(
        http_url=url,
        http_connect=CONNECT_PATH,
        http_headers={"x-codebuddy-request": "1"},
        state_dir=tmp_path / "state",
        request_timeout=0.5,
        max_restarts=0,
        backoff=(0.0,),
    )
    harness = Harness(bridge)
    try:
        # The server is up: the handshake succeeds.
        init = await harness.result("initialize", {"protocol": 1})
        assert init["health"]["ready"] is True
        # Now make config impossible to fetch and assert the adapter error shape.
        _fake.mode = "500"
        error = await harness.error("sessions.create", {"cwd": str(tmp_path)})
        assert error["code"] != 0
        assert "ACP session/new failed" in error["message"]
        assert "boom" in error["data"].get("acp_message", "")
    finally:
        _fake.mode = "normal"
        await bridge.on_shutdown()


async def test_connect_is_not_required_when_the_server_needs_no_handshake(
    http_server: tuple[str, FakeAcpHttp],
) -> None:
    """``connect_path=None`` keeps the plain headers-only mode working."""
    url, fake = http_server
    # Point at the ACP path but skip the connect endpoint: the fake rejects the
    # call (no connection header), which proves no implicit connect happened.
    transport = AcpHttpTransport(url, headers={"x-codebuddy-request": "1"}, timeout=2.0)
    try:
        await transport.start()
        assert fake.connects == 0
        with pytest.raises(AcpError) as refused:
            await transport.request("initialize", {"protocolVersion": 1, "clientCapabilities": {}})
        assert refused.value.code == 401
    finally:
        await transport.close()
    assert fake.connects == 0


async def test_close_is_idempotent_and_marks_not_alive(
    http_server: tuple[str, FakeAcpHttp],
) -> None:
    url, _fake = http_server
    transport = _transport(url)
    await transport.start()
    assert transport.alive
    assert transport.pid is None
    await transport.close()
    await transport.close()
    assert not transport.alive
    with pytest.raises(AcpProcessExited):
        await transport.request("initialize", {"protocolVersion": 1})


async def test_concurrent_requests_keep_their_ids(http_server: tuple[str, FakeAcpHttp]) -> None:
    url, _fake = http_server
    transport = _transport(url)
    try:
        await transport.start()
        results = await asyncio.gather(
            transport.request("initialize", {"protocolVersion": 1, "clientCapabilities": {}}),
            transport.request("session/new", {"cwd": "/tmp", "mcpServers": []}),
        )
        assert results[0]["agentInfo"]["name"] == "WorkBuddy (fake)"
        assert results[1]["sessionId"].startswith("ses_http_")
    finally:
        await transport.close()
