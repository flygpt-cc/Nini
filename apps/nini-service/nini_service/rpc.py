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

import asyncio
import base64
import json
from typing import Any
from urllib.parse import urlsplit

from nini_service import guest_policy as gp
from nini_service.approvals import host_only_for_request, session_engine, session_from_path
from nini_service.redaction import sanitize_text
from nini_service.scope import SessionScope

# Contract §15 caps the RPC `body` at 8 MiB. The relay's bridged-payload cap is
# 16 MiB (T1003: sized for the 10 MiB `files.raw` base64 result), and that
# payload is the whole RPC envelope ({"type","id","method","path","body"}, plus
# "v"/"seq" once it is a frame), not just the body. Keep 8 KiB of slack for the
# envelope so a body at the contract limit is never 413'd for the wrapper.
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

#: T803 — a readable refusal for the bits a guest most often trips over. The
#: wire always carries `code`/`capability`/`reason` (machine readable); this map
#: adds the one human sentence a phone can render without translating a code. A
#: capability without an entry keeps the pre-T803 body byte-for-byte.
GUEST_REFUSAL_MESSAGES: dict[str, str] = {
    "files.write": "访客只读：不能写入主机文件",
    "files.upload": "访客只读：不能上传文件到主机",
    "sessions.create": "访客默认不能新建会话，请主机在访客权限里开启",
    "agents.tools": "访客默认不能驱动会执行主机工具的 agent，请主机在访客权限里开启",
}

#: T1227/T1253 — the same refusal sentences in English, shipped beside the
#: Chinese ones (``message_en``) so an English client is not left rendering a
#: Chinese sentence or falling back to the bare code. Existing clients keep
#: reading ``message`` unchanged.
GUEST_REFUSAL_MESSAGES_EN: dict[str, str] = {
    "files.write": "Visitors are read-only: cannot write host files",
    "files.upload": "Visitors are read-only: cannot upload files to the host",
    "sessions.create": (
        "Visitors cannot start a new session by default; ask the host to enable it "
        "in guest permissions"
    ),
    "agents.tools": (
        "Visitors cannot drive an agent that runs host tools by default; ask the host to "
        "enable it in guest permissions"
    ),
}

#: T1029 — an `ask` refusal means "the host has been asked", not "it failed".
#: The refused call is already over (nothing waits in the service queue), so the
#: client is told the approval releases the **next** attempt.
ASK_MESSAGE = "已提交主机批准；主机批准后请重新执行该操作"
ASK_MESSAGE_EN = "Approval requested from the host; re-run the action once it is approved"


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


async def handle_rpc(
    app: Any, frame: dict[str, Any], actor: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Dispatch one `rpc` frame inside `app` and return the `rpc.result` frame.

    `actor` defaults to the host: existing callers keep working and a direct
    `/ws` peer is the machine owner. A guest actor is checked against the
    capability map *before* `call_asgi`, so a refused request never runs a route.
    """
    frame_id = frame.get("id") if isinstance(frame.get("id"), str) else None
    try:
        method, path, query, body = parse_request(frame)
    except RpcRejected as exc:
        return _result(frame_id, exc.status, exc.body())

    # T824: refresh the caller's role from the guest table on **every** call, so
    # a promotion/demotion reaches an already-connected guest without a
    # reconnect. `resolve_actor` also normalises a host actor (`role: host`).
    actor = gp.resolve_actor(app.state, actor)
    if gp.is_guest(actor):
        denied = await _guest_gate(app, actor, frame_id, method, path, body)
        if denied is not None:
            return denied

    token = app.state.token_store.read()
    try:
        status, payload, content_type = await call_asgi(
            app,
            method=method,
            path=path,
            query=query,
            body=body,
            headers=[(b"authorization", f"Bearer {token}".encode()), *JSON_HEADERS],
            actor=actor,
        )
    except Exception as exc:  # noqa: BLE001 - never kill the socket over one request
        return _result(frame_id, 500, {"code": "internal", "message": str(exc) or repr(exc)})

    return _result(frame_id, status, _decode_body(payload, content_type))


async def _guest_gate(
    app: Any,
    actor: dict[str, Any],
    frame_id: str | None,
    method: str,
    path: str,
    body: bytes = b"",
) -> dict[str, Any] | None:
    """Return a 403 `rpc.result` when a guest may not call `(method, path)`.

    `body` is decoded only to answer "did the guest **explicitly** name a
    project/agent?" (§43.4): an implicit value is inherited from the host, an
    explicit one needs its select bit.
    """
    state = app.state
    policy = getattr(state, "guest_policy", None)
    code_id = actor.get("code_id")
    # The policy and roster APIs are host-only by construction: a guest that
    # could rewrite its own bits (or promote itself) would escalate in one
    # request, so they are denied before the map is consulted.
    if path == "/api/policy" or path.startswith("/api/policy/"):
        gp.record_denial(state, actor, "guest.policy", gp.DENY, method=method, path=path)
        return _forbidden(frame_id, "guest.policy", "host_only")
    if path == "/api/guest" or path.startswith("/api/guest/"):
        gp.record_denial(state, actor, "guest.policy", gp.DENY, method=method, path=path)
        return _forbidden(frame_id, "guest.policy", "host_only")
    if gp.is_admin_only(method, path):
        # T799: `/api/relay/pair*` + `rotate-key` admit on **role alone**
        # (`is_super_admin`), not on `pairing.manage`. `handle_rpc` re-resolved
        # this actor's role from the guest table on this very call, so a guest
        # that was demoted a second ago is refused here — no reconnect, no cache.
        # An admin passes *instead of* the capability check: the card's rule is
        # "super admin", and layering a second allow-bit on top would make the
        # role answer unreachable.
        if gp.is_super_admin(actor):
            return None
        gp.record_denial(state, actor, None, gp.DENY, method=method, path=path)
        return _forbidden(frame_id, None, "admin_required", code="admin_required")
    # T1303: a host-level guest is host-equivalent after the two hard host-only
    # prefixes above: skip capability bits, `ask` approvals and host-only
    # approval interception. It still went through `is_admin_only` just above
    # (and `is_super_admin` admits it), and `guest_api` / `guest_policy_api`
    # keep their own `is_guest` refusal for the local-only management APIs.
    if gp.is_host_access(actor):
        return None
    # T804 rule ①-2: a host-only request is the machine owner's decision and
    # nobody else's. A guest that tries to settle one gets `403
    # host_only_approval` **before** the capability map is consulted — and the
    # route leaves the row pending, so a curious click cannot close the queue.
    if method.upper() == "POST" and path.startswith("/api/permissions/"):
        request_id = path[len("/api/permissions/") :].split("/", 1)[0]
        appro = getattr(state, "approvals", None)
        target = appro.lookup(request_id) if appro is not None else None
        if target is not None:
            gp.record_denial(state, actor, target.capability, gp.DENY, method=method, path=path)
            return _forbidden(frame_id, target.capability, "host_only", code="host_only_approval")
        # T1028: the model's own asks are not in that queue — the runtime creates
        # them from inside a turn. Their ledger row records the initiator, and an
        # ask a guest's prompt caused is host-only for exactly the same reason,
        # checked here so a `permissions.approve` grant cannot reach it.
        initiated = await host_only_for_request(state, request_id)
        if initiated is not None:
            tool, author = initiated
            gp.record_denial(state, actor, tool, gp.DENY, method=method, path=path)
            # T1123 (option A): name *why* the model-initiated ask is host-only,
            # so the restart window (ledger not read yet / unattributed) is a
            # distinguishable refusal instead of a bare `host_only`. The code
            # (`host_only_approval`) is unchanged; clients branch on the code.
            reason = "host_only_guest" if author else "host_only_unattributed"
            return _forbidden(
                frame_id,
                tool,
                reason,
                code="host_only_approval",
                approval_id=request_id,
            )
    required = gp.required_capabilities(method, path, _json_object(body))
    if required is None:
        # Allow-list semantics: an unlisted /api/** path is a deny, never a
        # "and now fall through to the route's own auth" default.
        gp.record_denial(state, actor, None, gp.DENY, method=method, path=path)
        return _forbidden(frame_id, None, "deny")
    for capability in required:
        refusal = await _settle_capability(
            state, actor, code_id, policy, frame_id, capability, method, path
        )
        if refusal is not None:
            return refusal
    if "sessions.prompt" in required:
        refusal = await _session_tools_gate(state, actor, code_id, policy, frame_id, method, path)
        if refusal is not None:
            return refusal
    return None


async def _settle_capability(
    state: Any,
    actor: dict[str, Any],
    code_id: str | None,
    policy: Any,
    frame_id: str | None,
    capability: str,
    method: str,
    path: str,
    *,
    deny_code: str = "guest_forbidden",
) -> dict[str, Any] | None:
    """One capability bit for this call: `None` = may continue, else the 403 frame.

    The single implementation behind both the static bit list and the
    engine-derived one (`agents.tools`, T1141): a new gate must not grow a
    second copy of "allow / ask-the-host / deny", because the copies drift
    exactly where the semantics are subtle (a one-shot grant, a queue entry
    that must stay pending).
    """
    decision = policy.state(capability, code_id) if policy is not None else gp.DENY
    if decision == gp.ALLOW:
        return None
    # T804: `ask` is a host-only approval, not a flat refusal. The mode is
    # `policy.approval.mode`; `deny` keeps the pre-T804 answer (no event).
    if decision == gp.ASK:
        session = session_from_path(path)
        appro = getattr(state, "approvals", None)
        if appro is not None and appro.consume_grant(code_id, capability, session):
            return None
        created = await _open_host_only(state, appro, actor, capability, session, method, path)
        if created is not None:
            gp.record_denial(state, actor, capability, decision, method=method, path=path)
            return _forbidden(frame_id, capability, "ask", approval_id=created.id)
        # `policy.approval.mode="deny"`: the operator asked for the pre-T804
        # plain refusal, so the answer is a deny — not a dangling "ask".
        gp.record_denial(state, actor, capability, gp.DENY, method=method, path=path)
        return _forbidden(frame_id, capability, "deny", code=deny_code)
    gp.record_denial(state, actor, capability, decision, method=method, path=path)
    return _forbidden(frame_id, capability, decision, code=deny_code)


async def _session_tools_gate(
    state: Any,
    actor: dict[str, Any],
    code_id: str | None,
    policy: Any,
    frame_id: str | None,
    method: str,
    path: str,
) -> dict[str, Any] | None:
    """T1141: may this guest prompt a session that executes tools on the host?

    Asked only for routes the one route table already says need
    `sessions.prompt` — so a new prompt door inherits it — and judged by the
    **session's engine**, so it does not matter which create path produced the
    row (an `agent=None` create binds `nini`, the registry default, or `echo`
    depending on the topology).

    Visibility is settled first and **here**, not by returning 403 for a row the
    actor cannot see: `403` on an invisible id would confirm it exists, and
    `404` is the answer §43.3 promises.
    """
    session_id = session_from_path(path)
    if session_id is None:
        return None
    scope = SessionScope(state, actor)
    if not await scope.may_see(session_id):
        return None
    engine = await session_engine(state, session_id)
    refusal: dict[str, Any] | None = None
    for capability in gp.session_tool_capabilities(engine):
        refusal = await _settle_capability(
            state,
            actor,
            code_id,
            policy,
            frame_id,
            capability,
            method,
            path,
            deny_code="agent_tools_denied",
        )
        if refusal is not None:
            return refusal
    return refusal


async def _open_host_only(
    state: Any,
    approvals: Any,
    actor: dict[str, Any],
    capability: str,
    session: str | None,
    method: str,
    path: str,
) -> Any:
    """Create (or dedupe) the host-only request behind one refused `ask`."""
    if approvals is None:
        return None
    return await approvals.create(
        state,
        actor,
        capability,
        session=session,
        method=method,
        path=path,
    )


def _json_object(body: bytes) -> dict[str, Any] | None:
    """The rpc body as a JSON object, or `None` when it is empty/not an object."""
    if not body:
        return None
    try:
        parsed = json.loads(body)
    except (ValueError, UnicodeDecodeError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _forbidden(
    frame_id: str | None,
    capability: str | None,
    reason: str,
    *,
    code: str = "guest_forbidden",
    approval_id: str | None = None,
) -> dict[str, Any]:
    # T1144: the capability is quoted back to a guest, so it is a public field:
    # a host path an adapter derived a tool name from is reduced to its basename.
    public_capability = sanitize_text(capability) if isinstance(capability, str) else capability
    body: dict[str, Any] = {
        "code": code,
        "capability": public_capability,
        "reason": reason,
    }
    # T804: the guest that was refused may look its own request up
    # (`GET /api/permissions?session=`); the id is the only handle it gets.
    if approval_id is not None:
        body["approval_id"] = approval_id
    # T803: one readable sentence for the common refusals (a phone shows it
    # verbatim). Only for a real deny — `ask` keeps its own `reason` semantics.
    message = GUEST_REFUSAL_MESSAGES.get(capability or "")
    if message and reason == "deny":
        body["message"] = message
        english = GUEST_REFUSAL_MESSAGES_EN.get(capability or "")
        if english:
            body["message_en"] = english
    if reason == "ask":
        # T1029: tell the visitor the next attempt is what the approval unlocks.
        body["message"] = ASK_MESSAGE
        body["message_en"] = ASK_MESSAGE_EN
    if reason == "admin_required":
        # T799: the client hides the pairing entry when it reads this.
        body["message"] = "只有主机或管理员可以管理配对"
        body["message_en"] = "Only the host or an administrator can manage pairing"
    return _result(frame_id, 403, body)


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
    actor: dict[str, Any] | None = None,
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
        "state": {"actor": actor} if actor is not None else {},
        "app": app,
    }

    status = 500
    response_headers: list[tuple[bytes, bytes]] = []
    chunks: list[bytes] = []
    body_sent = False
    # T836: a *streaming* response (`files.raw`, §41) reads `receive()` through
    # Starlette's `listen_for_disconnect` task. Answering `http.disconnect` on
    # the second poll cancelled that task group **before** the first body chunk
    # was sent, so a relayed guest got `200` with an empty body — the one channel
    # it has for image/audio bytes delivered nothing. The listener now waits for
    # this request to finish (and is cancelled by the task group when the stream
    # completes), which is what an in-process ASGI client is supposed to do.
    finished = asyncio.Event()

    async def receive() -> dict[str, Any]:
        nonlocal body_sent
        if not body_sent:
            body_sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        await finished.wait()
        return {"type": "http.disconnect"}

    async def send(message: dict[str, Any]) -> None:
        nonlocal status, response_headers
        kind = message["type"]
        if kind == "http.response.start":
            status = int(message["status"])
            response_headers = list(message.get("headers") or [])
        elif kind == "http.response.body":
            chunks.append(message.get("body") or b"")

    try:
        await app(scope, receive, send)
    finally:
        finished.set()
    return status, b"".join(chunks), _header(response_headers, b"content-type")
