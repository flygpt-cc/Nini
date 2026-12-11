"""WS RPC — `{"type":"rpc",...}` frames answered with `rpc.result` (contract §14/§15).

Remote clients cannot reach the daemon's REST surface directly when they are
behind a relay, so the write channel is multiplexed onto the same event socket.
An RPC frame is *not* a new API: it is dispatched into this very application's
ASGI stack, with the daemon's own token attached, so validation, error mapping,
auth and business rules are exactly the ones `/api/**` already has. Nothing goes
over the network loopback — `call_asgi` builds the scope in-process.

The guard rails live here and nowhere else:

* `path` must start with `/api/` (no `/health`, no relative paths);
* `/api/pty` is refused — PTY keeps its own duplex websocket;
* the JSON `body` is capped at 8 MiB − 8 KiB (`413`);
* the response status is whatever the REST layer would have answered, so a
  client can treat `rpc.result.status` as `response.status_code`.
"""

from __future__ import annotations

import base64
import json
from typing import Any
from urllib.parse import urlsplit

# Contract §15 says 8 MiB of body; the relay caps one bridged payload at 8 MiB of
# *decoded* payload, and that payload is the whole RPC envelope
# ({"type","id","method","path","body"}, plus "v"/"seq" once it is a frame), not
# just the body. Keep 8 KiB of slack for the envelope so a body at the limit still
# fits through the relay instead of being killed with close 1009 before the 413.
MAX_BODY_BYTES = 8 * 1024 * 1024 - 8 * 1024  # 8_380_416
API_PREFIX = "/api/"
# Exact path and everything below it. `/api/pty` keeps its own duplex websocket,
# so it is not available over rpc. `/api/workspaces` is deliberately *not*
# forbidden any more: `POST /api/workspaces` no longer authorises on
# `is_loopback` (an rpc frame fakes that with a synthetic `("127.0.0.1", 0)`
# client) but on the channel that carried the frame — a §17-proven relay channel
# (`RelayClient._serve` -> `e2e.server_handshake`, before `serve_stream`) or a
# bearer-token HTTP/WS peer (`security.TokenAuthMiddleware`). No route reads the
# client address any more, so a synthetic one cannot widen anything; the path
# guard (`workspaces_api._too_broad`) is what keeps roots narrow.
FORBIDDEN_PATHS = ("/api/pty",)

ALLOWED_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"})

JSON_HEADERS = [(b"content-type", b"application/json")]


class RpcRejected(Exception):
    """An RPC frame that must be answered with `rpc.result` and a bad status."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message

    def body(self) -> dict[str, Any]:
        return {"code": self.code, "message": self.message}


def _bad(status: int, code: str, message: str) -> RpcRejected:
    return RpcRejected(status, code, message)


def parse_request(frame: dict[str, Any]) -> tuple[str, str, str, bytes]:
    """Validate one `rpc` frame into `(method, path, query, body_json)`.

    Raises `RpcRejected` for anything a client can get wrong, so the caller only
    has to format the answer.
    """
    frame_id = frame.get("id")
    if not isinstance(frame_id, str) or not frame_id:
        raise _bad(400, "bad_request", "rpc frame needs a non-empty string id")

    method = frame.get("method")
    if not isinstance(method, str) or method.upper() not in ALLOWED_METHODS:
        raise _bad(400, "bad_method", f"method must be one of {sorted(ALLOWED_METHODS)}")
    method = method.upper()

    raw_path = frame.get("path")
    if not isinstance(raw_path, str) or not raw_path:
        raise _bad(400, "bad_request", "rpc frame needs a path")
    if not raw_path.startswith(API_PREFIX):
        raise _bad(403, "forbidden", f"rpc path must start with {API_PREFIX}")
    for forbidden in FORBIDDEN_PATHS:
        if raw_path == forbidden or raw_path.startswith(forbidden + "/"):
            raise _bad(403, "forbidden", f"{forbidden} is not available over rpc")

    split = urlsplit(raw_path)
    if split.fragment or split.scheme or split.netloc:
        raise _bad(403, "forbidden", "rpc path must be a local /api/ path")
    path = split.path
    if not path.startswith(API_PREFIX):
        raise _bad(403, "forbidden", f"rpc path must start with {API_PREFIX}")

    body = frame.get("body")
    if body is None:
        payload = b""
    elif isinstance(body, dict | list):
        payload = json.dumps(body, separators=(",", ":")).encode()
    elif isinstance(body, str):
        payload = body.encode()
    else:
        raise _bad(400, "bad_request", "rpc body must be a JSON object, array, string or null")
    if len(payload) > MAX_BODY_BYTES:
        raise _bad(413, "payload_too_large", f"rpc body exceeds {MAX_BODY_BYTES} bytes")

    return method, path, split.query, payload


async def handle_rpc(app: Any, frame: dict[str, Any]) -> dict[str, Any]:
    """Dispatch one `rpc` frame inside `app` and return the `rpc.result` frame."""
    frame_id = frame.get("id") if isinstance(frame.get("id"), str) else None
    try:
        method, path, query, body = parse_request(frame)
    except RpcRejected as exc:
        return _result(frame_id, exc.status, exc.body())

    token = app.state.token_store.read()
    try:
        status, payload, content_type = await call_asgi(
            app,
            method=method,
            path=path,
            query=query,
            body=body,
            headers=[(b"authorization", f"Bearer {token}".encode()), *JSON_HEADERS],
        )
    except Exception as exc:  # noqa: BLE001 - never kill the socket over one request
        return _result(frame_id, 500, {"code": "internal", "message": str(exc) or repr(exc)})

    return _result(frame_id, status, _decode_body(payload, content_type))


def _result(frame_id: str | None, status: int, body: Any) -> dict[str, Any]:
    return {"type": "rpc.result", "id": frame_id, "status": int(status), "body": body}


def _decode_body(payload: bytes, content_type: str) -> Any:
    if not payload:
        return None
    if "json" in content_type or not content_type:
        try:
            return json.loads(payload)
        except (ValueError, UnicodeDecodeError):
            pass
    try:
        return {"content_type": content_type, "text": payload.decode()}
    except UnicodeDecodeError:
        return {"content_type": content_type, "base64": base64.b64encode(payload).decode()}


def _header(headers: list[tuple[bytes, bytes]], name: bytes) -> str:
    for key, value in headers:
        if key.lower() == name:
            return value.decode("latin-1")
    return ""


async def call_asgi(
    app: Any,
    *,
    method: str,
    path: str,
    query: str = "",
    body: bytes = b"",
    headers: list[tuple[bytes, bytes]] | None = None,
) -> tuple[int, bytes, str]:
    """Run one request through `app`'s full ASGI stack, in-process.

    No httpx, no loopback socket: the daemon's middleware (token auth, CORS,
    error handlers) runs exactly as it does for a real HTTP peer.
    """
    request_headers = list(headers or [])
    request_headers.append((b"content-length", str(len(body)).encode()))
    request_headers.append((b"host", b"nini-service.internal"))
    scope: dict[str, Any] = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": query.encode(),
        "root_path": "",
        "headers": request_headers,
        "client": ("127.0.0.1", 0),
        "server": ("nini-service.internal", 80),
        "state": {},
        "app": app,
    }

    status = 500
    response_headers: list[tuple[bytes, bytes]] = []
    chunks: list[bytes] = []
    body_sent = False

    async def receive() -> dict[str, Any]:
        nonlocal body_sent
        if not body_sent:
            body_sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    async def send(message: dict[str, Any]) -> None:
        nonlocal status, response_headers
        kind = message["type"]
        if kind == "http.response.start":
            status = int(message["status"])
            response_headers = list(message.get("headers") or [])
        elif kind == "http.response.body":
            chunks.append(message.get("body") or b"")

    await app(scope, receive, send)
    return status, b"".join(chunks), _header(response_headers, b"content-type")
