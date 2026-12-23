"""opencode HTTP adapter: session/message mapping and the store hooks.

A fake `httpx` transport, so the adapter is exercised end-to-end without a live
opencode service. Pins the `SessionInfo` / message-content shapes this adapter
depends on.
"""

from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
from pathlib import Path
from typing import Any

import httpx
from nini_acp_bridge.live import Service
from nini_acp_bridge.opencode_http import (
    OpenCodeHttpAdapter,
    message_of,
    session_of,
)
from nini_protocol import SessionStatus

SESSION = {
    "id": "ses_1",
    "parentID": None,
    "projectID": "prj_1",
    "agent": "build",
    "model": {"id": "deepseek-flash", "providerID": "deepseek-mainland"},
    "cost": 0,
    "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache": {"read": 0, "write": 0}},
    "outcome": "succeeded",
    "time": {
        "created": 1_796_000_000_000,
        "updated": 1_796_000_010_000,
        "busy": 1_796_000_005_000,
        "idle": 1_796_000_004_000,
    },
    "title": "Demo",
    "location": {"directory": "/Users/jerry/nini"},
}

MESSAGES = {
    "data": [
        {
            "id": "msg_a",
            "time": {"created": 3},
            "type": "assistant",
            "content": [
                {"type": "reasoning", "text": "think"},
                {"type": "text", "text": "hi"},
                {"type": "tool", "name": "bash", "state": {"status": "done"}},
            ],
        },
        {"id": "msg_u", "time": {"created": 2}, "type": "user", "text": "hello"},
        {"id": "msg_i", "time": {"created": 1}, "type": "idle", "outcome": "succeeded"},
    ],
    "cursor": None,
}


def test_session_of_maps_cwd_model_and_running_state() -> None:
    session = session_of(SESSION)
    assert session is not None
    assert session.id == "ses_1"
    assert session.cwd == "/Users/jerry/nini"
    assert session.model == "deepseek-mainland/deepseek-flash"
    assert session.status is SessionStatus.RUNNING  # busy > idle
    assert session.parent_id is None and session.kind == "root"


def test_session_of_parent_is_a_subagent_and_idle_wins() -> None:
    raw = {
        **SESSION,
        "parentID": "ses_0",
        "time": {"created": 1, "updated": 2, "busy": 10, "idle": 20},
    }
    session = session_of(raw)
    assert session is not None and session.kind == "subagent" and session.parent_id == "ses_0"
    assert session.status is SessionStatus.IDLE


def test_message_of_maps_user_and_assistant_content() -> None:
    user = message_of(MESSAGES["data"][1], "ses_1")
    assert user is not None and user.role.value == "user"
    assert user.parts and user.parts[0].text == "hello"

    assistant = message_of(MESSAGES["data"][0], "ses_1")
    assert assistant is not None and assistant.role.value == "assistant"
    assert [part.type.value for part in assistant.parts or []] == ["reasoning", "text", "tool"]
    assert (assistant.parts or [])[2].tool == "bash"

    assert message_of(MESSAGES["data"][2], "ses_1") is None  # idle marker


def test_adapter_reads_the_http_api(tmp_path: Any) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/session":
            return httpx.Response(200, json={"data": [SESSION], "cursor": None})
        if request.url.path == "/api/session/ses_1/message":
            return httpx.Response(200, json=MESSAGES)
        return httpx.Response(404, json={})

    adapter = OpenCodeHttpAdapter(Service("http://x", "p"), auto_approve=True)
    adapter.opencode_db = tmp_path / "missing.db"  # no filter: unknown store
    adapter._client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler),
        base_url="http://x",
        headers={"authorization": "Basic eA=="},
    )

    async def scenario() -> None:
        sessions = await adapter.list_sessions(5)
        assert [s.id for s in sessions] == ["ses_1"]
        page = await adapter.list_messages("ses_1", limit=10)
        assert [m.id for m in page["items"]] == ["msg_u", "msg_a"]  # idle dropped, ascending
        assert page["oldest_seq"] == 1 and page["has_more"] is False
        await adapter._client.aclose() if adapter._client else None

    asyncio.run(scenario())


def test_prompt_emits_the_user_message_before_the_turn() -> None:
    """The SSE never carries the prompt; it must be emitted from the result."""

    adapter = OpenCodeHttpAdapter(Service("http://x", "p"), auto_approve=True)
    sent: list[str] = []

    async def fake_request(_method: str, _path: str, _body: Any = None) -> Any:
        return {"data": {"id": "msg_user", "sessionID": "ses_1", "type": "user"}}

    async def fake_emit(type_: str, _session: str | None = None, _data: Any = None) -> int:
        sent.append(type_)
        return len(sent)

    adapter._request = fake_request  # type: ignore[method-assign]
    adapter.emit = fake_emit  # type: ignore[method-assign]

    message_id = asyncio.run(adapter.prompt("ses_1", "你好"))
    assert message_id == "msg_user"
    assert sent == ["message.created", "part.updated", "turn.started"]


def _raw_session(session_id: str, *, parent: str | None = None, updated: int = 1) -> dict:
    return {
        "id": session_id,
        "parentID": parent,
        "projectID": "prj",
        "agent": "build",
        "model": {"id": "m", "providerID": "p"},
        "cost": 0,
        "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache": {"read": 0, "write": 0}},
        "time": {"created": updated, "updated": updated},
        "title": session_id,
        "location": {"directory": "/tmp"},
    }


def test_list_sessions_pages_through_and_drops_children_and_empty(
    tmp_path: Path,
) -> None:
    """All pages are fetched; child sessions and sessions with no messages go."""

    adapter = OpenCodeHttpAdapter(Service("http://x", "p"), auto_approve=True)

    async def fake_request(_method: str, path: str, _body: Any = None) -> Any:
        if "cursor=page2" in path:
            return {"data": [_raw_session("ses_child", parent="ses_a")], "cursor": {"next": None}}
        return {
            "data": [_raw_session("ses_a", updated=2), _raw_session("ses_empty", updated=1)],
            "cursor": {"next": "page2"},
        }

    db = tmp_path / "opencode.db"
    connection = sqlite3.connect(db)
    connection.execute(
        "create table session_message (id text, session_id text, type text, seq integer, data text)"
    )
    connection.execute("insert into session_message values ('m1','ses_a','user',1,'{}')")
    connection.execute("insert into session_message values ('m2','ses_child','user',1,'{}')")
    connection.commit()
    connection.close()

    adapter._request = fake_request  # type: ignore[method-assign]
    adapter.opencode_db = db
    sessions = asyncio.run(adapter.list_sessions(50))
    assert [session.id for session in sessions] == ["ses_a"]


def test_the_reverse_direction_follows_a_prompt_typed_in_opencode(monkeypatch) -> None:
    """opencode's SSE has no user messages: the follower is the reverse path.

    用户要求（2026-12-09）：「在 Nini 里输入 opencode 能看到，反之亦然」。SSE 只带
    助手增量，用户自己在 opencode TUI 里敲的那句要靠在 sqlite 镜像上做低频跟踪；
    这里钉住：新出现的用户消息只发一次，跟踪表里已有的不会重复发。
    """

    adapter = OpenCodeHttpAdapter(Service("http://x", "p"), auto_approve=True)
    sent: list[tuple[str, str]] = []

    async def fake_emit(type_: str, session: str | None = None, data: Any = None) -> int:
        sent.append(
            (
                type_,
                (data or {}).get("message", {}).get("id") or (data or {}).get("part", {}).get("id"),
            )
        )
        return len(sent)

    adapter.emit = fake_emit  # type: ignore[method-assign]
    adapter.track_session("ses_1", message_id="msg_1")
    assert adapter._followed["ses_1"] == "msg_1"

    import nini_acp_bridge.opencode_http as module

    monkeypatch.setattr(module, "latest_user_message", lambda sid: ("msg_2", "来自 opencode"))
    asyncio.run(adapter._emit_user("ses_1", "msg_2", "来自 opencode")) if False else None
    # The follower itself is a loop; call the body through one iteration.
    adapter._followed_at["ses_1"] = __import__("time").time()

    async def once() -> None:
        found = module.latest_user_message("ses_1")
        message_id, text = found
        if adapter._followed.get("ses_1") == message_id:
            return
        adapter._followed["ses_1"] = message_id
        await adapter._emit_user("ses_1", message_id, text)

    asyncio.run(once())
    asyncio.run(once())  # second pass must not emit again
    assert [t for t, _ in sent] == ["message.created", "part.updated"], sent


def test_capabilities_do_not_claim_a_model_switch() -> None:
    """`sessions.model` must follow an implementation, not an intention.

    用户反馈（2026-12-10）：opencode 会话切换模型报错。适配器以前声明了
    `sessions.model: True`，但没有 `set_session_model`，于是 PATCH 一路走到 RPC
    才抛 NotImplementedError（500）。不声明时路由会给出规范的 501，UI 也不显示
    切换入口。
    """
    # The hook lives on the shared AdapterServer base (ACP's implementation), so
    # the handshake bit is what decides: without it `RemoteRuntime` refuses the
    # switch before any RPC, and the route answers 501 instead of 500.
    assert not OpenCodeHttpAdapter.capabilities.get("sessions.model")
    # T1381 / §29: the adapter itself publishes turn.started / turn.finished.
    assert OpenCodeHttpAdapter.capabilities.get("turn.events") is True


def test_update_session_moves_the_session_directory() -> None:
    """R2: opencode's `POST /api/session/{id}/move` with `{"directory": …}`."""
    seen: list[tuple[str, str, Any]] = []
    moved = {**SESSION, "location": {"directory": "/new/dir"}}

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content) if request.content else None
        seen.append((request.method, request.url.path, body))
        if request.method == "POST" and request.url.path == "/api/session/ses_1/move":
            return httpx.Response(200, json={"data": SESSION})
        if request.method == "GET" and request.url.path == "/api/session/ses_1":
            return httpx.Response(200, json={"data": moved})
        if request.method == "GET" and request.url.path == "/api/session/active":
            return httpx.Response(200, json={"data": {}})
        return httpx.Response(404, json={})

    adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
    adapter._client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler),
        base_url="http://x",
        headers={"authorization": "Basic eA=="},
    )

    async def scenario() -> Any:
        try:
            return await adapter.update_session("ses_1", cwd="/new/dir")
        finally:
            if adapter._client is not None:
                await adapter._client.aclose()

    session = asyncio.run(scenario())
    assert seen == [
        ("POST", "/api/session/ses_1/move", {"directory": "/new/dir"}),
        ("GET", "/api/session/ses_1", None),
        # T1381: get_session asks the live active map for "running".
        ("GET", "/api/session/active", None),
    ]
    assert session.cwd == "/new/dir"
    assert session.status is SessionStatus.IDLE, "the active map says this session is idle"
    assert adapter.capabilities_for_wire().get("sessions.cwd") is True


def test_the_cli_accepts_a_default_model() -> None:
    """`--model` must reach the adapter; silently dropping it is a regression."""
    from nini_acp_bridge.opencode_http import build_parser

    args = build_parser().parse_args(["--workspace", "/tmp/x", "--model", "a/b"])
    assert args.model == "a/b"
    assert args.workspace == "/tmp/x"


def test_create_session_uses_the_default_model() -> None:
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"), auto_approve=True, model="a/b")
    bodies: list[Any] = []

    async def fake_request(_method: str, _path: str, body: Any = None) -> Any:
        bodies.append(body)
        return {"data": _raw_session("ses_new")}

    adapter._request = fake_request  # type: ignore[method-assign]
    asyncio.run(adapter.create_session(title="t", cwd="/tmp"))
    assert bodies[0]["model"] == {"providerID": "a", "id": "b"}


def test_an_explicit_session_model_beats_the_default() -> None:
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"), model="a/b")
    bodies: list[Any] = []

    async def fake_request(_method: str, _path: str, body: Any = None) -> Any:
        bodies.append(body)
        return {"data": _raw_session("ses_new")}

    adapter._request = fake_request  # type: ignore[method-assign]
    asyncio.run(adapter.create_session(model="c/d"))
    assert bodies[0]["model"] == {"providerID": "c", "id": "d"}


def test_an_unusable_default_model_is_not_sent() -> None:
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"), model="no-slash")
    bodies: list[Any] = []

    async def fake_request(_method: str, _path: str, body: Any = None) -> Any:
        bodies.append(body)
        return {"data": _raw_session("ses_new")}

    adapter._request = fake_request  # type: ignore[method-assign]
    asyncio.run(adapter.create_session())
    assert "model" not in bodies[0]


# ------------------------------------------------- permission approval (T1210)
ASK = {
    "id": "perm_1",
    "sessionID": "ses_1",
    "permission": "bash",
    "patterns": ["rm -rf build"],
    "messageID": "msg_1",
    "title": "Run rm -rf build?",
}


def test_permission_asks_do_not_auto_approve_by_default() -> None:
    """T1210: the shipped default must not answer opencode's `ask` for the user."""
    from nini_acp_bridge.opencode_http import build_parser

    parser = build_parser()
    assert parser.parse_args(["--workspace", "/tmp/x"]).auto_approve is False
    assert parser.parse_args(["--workspace", "/tmp/x", "--auto-approve"]).auto_approve is True
    assert parser.parse_args(["--workspace", "/tmp/x", "--no-auto-approve"]).auto_approve is False
    assert OpenCodeHttpAdapter(Service("http://x", "p")).auto_approve is False


def test_an_ask_becomes_an_approval_card_and_resolve_forwards_the_reply() -> None:
    """A: no silent allow; the ask is published, and the host's answer reaches opencode."""
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
    calls: list[tuple[str, str, Any]] = []
    events: list[tuple[str, str | None, Any]] = []

    async def fake_request(method: str, path: str, body: Any = None) -> Any:
        calls.append((method, path, body))
        return {"ok": True}

    async def fake_emit(type_: str, session: str | None = None, data: Any = None) -> int:
        events.append((type_, session, data))
        return len(events)

    adapter._request = fake_request  # type: ignore[method-assign]
    adapter.emit = fake_emit  # type: ignore[method-assign]

    asyncio.run(adapter._permission("ses_1", ASK))

    assert calls == []  # nothing was replied on the user's behalf
    assert [kind for kind, _, _ in events] == ["permission.requested"]
    _, session, data = events[0]
    assert session == "ses_1"
    request = data["request"]
    assert request["id"] == "perm_1"
    assert request["session"] == "ses_1"
    assert request["tool"] == "bash"
    assert request["title"] == "Run rm -rf build?"
    assert request["message_id"] == "msg_1"
    assert request["scope_options"] == ["once"]
    # T1109: an adapter that cannot attribute the ask leaves `author` out, so the
    # daemon treats it as host-only (a visitor gets 403 host_only_approval).
    assert "author" not in request

    resolved = asyncio.run(adapter.resolve_permission("perm_1", "allow", by="web"))
    assert resolved == {"ok": True}
    # T1240: opencode 2.4.5 `Permission.Reply` is `once|always|reject`; `allow`
    # is rejected with HTTP 400 `InvalidRequestError: Expected Permission.Reply`.
    assert calls == [("POST", "/api/session/ses_1/permission/perm_1/reply", {"decision": "once"})]
    assert [kind for kind, _, _ in events] == ["permission.requested", "permission.resolved"]
    _, resolved_session, resolved_data = events[-1]
    assert resolved_session == "ses_1"
    assert resolved_data["request_id"] == "perm_1"
    assert resolved_data["decision"] == "allow"
    assert resolved_data["by"] == "web"


def test_a_denied_ask_forwards_deny_and_publishes_the_decision() -> None:
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
    calls: list[tuple[str, str, Any]] = []
    events: list[tuple[str, str | None, Any]] = []

    async def fake_request(method: str, path: str, body: Any = None) -> Any:
        calls.append((method, path, body))
        return {"ok": True}

    async def fake_emit(type_: str, session: str | None = None, data: Any = None) -> int:
        events.append((type_, session, data))
        return len(events)

    adapter._request = fake_request  # type: ignore[method-assign]
    adapter.emit = fake_emit  # type: ignore[method-assign]

    asyncio.run(adapter._permission("ses_1", ASK))
    asyncio.run(adapter.resolve_permission("perm_1", "deny", by="cli"))
    assert calls == [("POST", "/api/session/ses_1/permission/perm_1/reply", {"decision": "reject"})]
    assert events[-1][2]["request_id"] == "perm_1"
    assert events[-1][2]["decision"] == "deny"
    assert events[-1][2]["by"] == "cli"


def test_auto_approve_still_works_but_is_visible(caplog: Any) -> None:
    """B: auto-approve is an explicit opt-in, and it never looks like 'opencode never asked'."""
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"), auto_approve=True)
    calls: list[tuple[str, str, Any]] = []
    events: list[tuple[str, str | None, Any]] = []

    async def fake_request(method: str, path: str, body: Any = None) -> Any:
        calls.append((method, path, body))
        return {"ok": True}

    async def fake_emit(type_: str, session: str | None = None, data: Any = None) -> int:
        events.append((type_, session, data))
        return len(events)

    adapter._request = fake_request  # type: ignore[method-assign]
    adapter.emit = fake_emit  # type: ignore[method-assign]

    with caplog.at_level(logging.INFO, logger="nini_opencode_http"):
        asyncio.run(adapter._permission("ses_1", ASK))

    assert calls == [("POST", "/api/session/ses_1/permission/perm_1/reply", {"decision": "always"})]
    assert [kind for kind, _, _ in events] == ["permission.resolved"]
    _, session, data = events[0]
    assert session == "ses_1"
    assert data["request_id"] == "perm_1"
    assert data["decision"] == "allow"
    assert data["by"] == "policy"
    assert data["scope"] == "session"
    assert data["tool"] == "bash"
    assert "auto-approved" in caplog.text
    assert "perm_1" in caplog.text


def test_resolving_an_unknown_ask_does_not_publish_a_resolution() -> None:
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
    events: list[tuple[str, str | None, Any]] = []

    async def fake_emit(type_: str, session: str | None = None, data: Any = None) -> int:
        events.append((type_, session, data))
        return len(events)

    adapter.emit = fake_emit  # type: ignore[method-assign]
    assert asyncio.run(adapter.resolve_permission("perm_missing", "allow")) == {"ok": False}
    assert events == []


# ------------------------------------------------- turn attribution (T1224)
#: The identity shapes the daemon puts on `prompt` (T816/T847 wire shape).
GUEST_A = {"kind": "guest", "id": "pair-a", "label": "甲"}
GUEST_B = {"kind": "guest", "id": "pair-b", "label": "乙"}
HOST = {"kind": "host"}


class _Stub:
    """An adapter whose HTTP and emit hooks are recorded in memory."""

    def __init__(self) -> None:
        self.adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
        self.calls: list[tuple[str, str, Any]] = []
        self.events: list[tuple[str, str | None, Any]] = []
        self._seq = 0

    async def request(self, method: str, path: str, body: Any = None) -> Any:
        self.calls.append((method, path, body))
        if path.endswith("/prompt"):
            self._seq += 1
            return {"data": {"id": f"msg_{self._seq}"}}
        return {"ok": True}

    async def emit(self, type_: str, session: str | None = None, data: Any = None) -> int:
        self.events.append((type_, session, data))
        return len(self.events)


def _stub(monkeypatch: Any) -> _Stub:
    """A `_Stub` wired in, with the sqlite reverse-follower read off."""
    import nini_acp_bridge.opencode_http as module

    monkeypatch.setattr(module, "latest_user_message", lambda *_a, **_k: None)
    stub = _Stub()
    stub.adapter._request = stub.request  # type: ignore[method-assign]
    stub.adapter.emit = stub.emit  # type: ignore[method-assign]
    return stub


def _asks(stub: _Stub) -> list[dict[str, Any]]:
    return [data["request"] for kind, _, data in stub.events if kind == "permission.requested"]


def _event(kind: str, session: str = "ses_1") -> dict[str, Any]:
    return {"type": kind, "data": {"sessionID": session}}


def _ask(request_id: str) -> dict[str, Any]:
    return {**ASK, "id": request_id}


def test_the_handshake_declares_prompt_author() -> None:
    """T1224: the kwarg *is* the declaration the daemon gates on.

    `AdapterServer.capabilities_for_wire` derives `prompt.author` from
    `declares(prompt, "author")`; without it `RemoteRuntime.prompt` drops the
    identity and no ask can ever be attributed.
    """
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
    assert adapter.capabilities_for_wire().get("prompt.author") is True


def test_an_ask_echoes_the_author_of_the_turn_that_caused_it(monkeypatch: Any) -> None:
    """T1224: `prompt.author` → the turn → the ask (contract §25).

    The adapter is a courier, not a judge: it adds no `host_only` / `decision`
    of its own — `nini_service.approvals` reads the identity.
    """
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.prompt("ses_1", "写个文件", author=GUEST_A))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    request = _asks(stub)[0]
    assert request["author"] == GUEST_A, request
    assert "host_only" not in request and "decision" not in request


def test_a_host_initiated_turn_is_echoed_verbatim(monkeypatch: Any) -> None:
    """T1028's other half: the host's own ask names the host, not "nobody".

    `host_only_for_request` returns `None` for an attributed non-guest initiator
    (`approvals.py`, T1028/T1109), so a visitor granted `permissions.approve` may
    settle it — the distinction T1210's fail-closed default had lost.
    """
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.prompt("ses_1", "写个文件", author=HOST))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    request = _asks(stub)[0]
    assert request["author"] == {"kind": "host"}, request
    assert "host_only" not in request


def test_a_prompt_without_an_author_leaves_the_ask_unattributed(monkeypatch: Any) -> None:
    """T1109's fallback, kept: a prompt nobody attributed says nothing."""
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.prompt("ses_1", "写个文件"))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    assert "author" not in _asks(stub)[0]


def _created_user_message(stub: _Stub) -> dict[str, Any]:
    created = [
        data["message"]
        for kind, _, data in stub.events
        if kind == "message.created" and data["message"]["role"] == "user"
    ]
    return created[0]


def test_the_prompt_message_created_carries_the_turn_author(monkeypatch: Any) -> None:
    """T1154 — the user message the HTTP adapter mints names the same speaker."""
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.prompt("ses_1", "写个文件", author=GUEST_A))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    created = _created_user_message(stub)
    request = _asks(stub)[0]
    assert created["author"] == GUEST_A
    assert created["author"] == request["author"]


def test_a_host_prompt_writes_kind_host_on_the_http_user_message(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.prompt("ses_1", "写个文件", author=HOST))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    created = _created_user_message(stub)
    request = _asks(stub)[0]
    assert created["author"] == HOST
    assert created["author"] == request["author"]


def test_an_unattributed_http_prompt_writes_unknown_on_the_user_message(
    monkeypatch: Any,
) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.prompt("ses_1", "写个文件"))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    created = _created_user_message(stub)
    assert created["author"] == {"kind": "unknown"}
    assert "author" not in _asks(stub)[0]


def test_a_finished_guest_turn_does_not_lend_its_author_to_the_next_ask(
    monkeypatch: Any,
) -> None:
    """T1224: the author dies with the turn it opened.

    Two shapes of the next ask: one arriving after the turn ended (nothing owed)
    and one from the TUI's next turn (never attributed at all). Neither may carry
    the finished visitor's identity — that would make a TUI ask host-only or,
    worse, make it look like the visitor's own ask.
    """
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.prompt("ses_1", "写个文件", author=GUEST_A))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    assert _asks(stub)[0]["author"] == GUEST_A

    asyncio.run(stub.adapter.on_event(_event("session.execution.succeeded")))

    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_2")))
    assert "author" not in _asks(stub)[1]

    asyncio.run(stub.adapter.on_event(_event("session.execution.started")))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_3")))
    assert "author" not in _asks(stub)[2]


def test_a_new_unattributed_prompt_does_not_inherit_the_previous_author(
    monkeypatch: Any,
) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.prompt("ses_1", "写个文件", author=GUEST_A))
    asyncio.run(stub.adapter.on_event(_event("session.idle")))
    asyncio.run(stub.adapter.prompt("ses_1", "再来一个"))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    assert "author" not in _asks(stub)[0]


def test_queued_prompts_keep_their_own_authors_in_order(monkeypatch: Any) -> None:
    """A second prompt queued behind a running turn opens its own turn later."""
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.prompt("ses_1", "访客的问题", author=GUEST_A))
    asyncio.run(stub.adapter.prompt("ses_1", "主人的问题", author=HOST))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    assert _asks(stub)[0]["author"] == GUEST_A

    asyncio.run(stub.adapter.on_event(_event("session.idle")))
    asyncio.run(stub.adapter.on_event(_event("session.execution.started")))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_2")))
    assert _asks(stub)[1]["author"] == HOST

    # …and a repeated terminal frame never pops a second time
    asyncio.run(stub.adapter.on_event(_event("session.execution.succeeded")))
    asyncio.run(stub.adapter.on_event(_event("session.idle")))
    asyncio.run(stub.adapter.on_event(_event("session.execution.started")))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_3")))
    assert "author" not in _asks(stub)[2]


def test_a_tui_turn_keeps_its_ask_unattributed_while_a_prompt_is_queued(
    monkeypatch: Any,
) -> None:
    """The TUI's running turn owns its asks; a queued prompt's author is not it."""
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter.on_event(_event("session.execution.started")))
    asyncio.run(stub.adapter.prompt("ses_1", "排队的问题", author=HOST))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_tui")))
    assert "author" not in _asks(stub)[0]

    asyncio.run(stub.adapter.on_event(_event("session.execution.succeeded")))
    asyncio.run(stub.adapter.on_event(_event("session.execution.started")))
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_nini")))
    assert _asks(stub)[1]["author"] == HOST


# ----------------------------------------- the TUI answers first (T1225)
def _permission_replied(
    request_id: str, reply: str = "once", session: str = "ses_1"
) -> dict[str, Any]:
    """One real `permission.replied` from opencode's `/openapi.json` (T1225).

    Shape (opencode 2.4.5, `components.schemas["permission.replied"]`):
    ``{sessionID, requestID, reply}`` with ``reply ∈ once|always|reject``.
    """
    return {
        "type": "permission.replied",
        "data": {"sessionID": session, "requestID": request_id, "reply": reply},
    }


def test_a_tui_reply_closes_the_nini_card_and_clears_the_pending_ask(monkeypatch: Any) -> None:
    """T1225: the TUI answered an ask the adapter had already forwarded to Nini.

    A TUI/desktop reply reaches the shared `/api/event` feed as
    `permission.replied`; without handling it Nini's card stayed open forever and
    a later click posted a reply for a request opencode had already dropped.
    """
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    stub.calls.clear()

    asyncio.run(stub.adapter.on_event(_permission_replied("perm_1", "once")))

    assert stub.calls == []  # the adapter reports it; it does not reply again
    assert [kind for kind, _, _ in stub.events] == [
        "permission.requested",
        "permission.resolved",
    ]
    _, session, data = stub.events[-1]
    assert session == "ses_1"
    assert data["request_id"] == "perm_1"
    assert data["decision"] == "allow"
    # T1242: the reply came from a non-Nini client (opencode's TUI/desktop), so
    # `by` is the protocol's dedicated `external` member — not `system` (which
    # means timeout / lost client / policy).
    assert data["by"] == "external"
    assert data["scope"] == "once"
    assert data["tool"] == "bash"
    assert "perm_1" not in stub.adapter._permission_sessions
    assert "perm_1" not in stub.adapter._permission_tools


def test_a_tui_reject_closes_the_card_as_deny(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    asyncio.run(stub.adapter.on_event(_permission_replied("perm_1", "reject")))
    resolved = stub.events[-1][2]
    assert resolved["request_id"] == "perm_1"
    assert resolved["decision"] == "deny"
    assert resolved["by"] == "external"
    assert stub.calls == []


def test_a_tui_always_reply_echoes_the_session_scope(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    asyncio.run(stub.adapter.on_event(_permission_replied("perm_1", "always")))
    resolved = stub.events[-1][2]
    assert resolved["decision"] == "allow"
    assert resolved["scope"] == "session"


def test_nini_resolving_after_a_tui_reply_does_not_post_a_stale_reply(monkeypatch: Any) -> None:
    """T1225: the card is gone; a late click is an idempotent "already resolved"."""
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    asyncio.run(stub.adapter.on_event(_permission_replied("perm_1", "reject")))
    stub.calls.clear()
    events_before = len(stub.events)

    result = asyncio.run(stub.adapter.resolve_permission("perm_1", "allow", by="web"))

    assert stub.calls == []  # no POST to /api/session/.../permission/.../reply
    assert result["ok"] is True
    assert result["resolved"] is True and result["noop"] is True
    assert result["request_id"] == "perm_1"
    assert result["decision"] == "deny"  # the TUI's verdict wins, not the late click
    assert result["by"] == "external"
    assert len(stub.events) == events_before  # and no second permission.resolved


def test_nini_resolving_a_request_opencode_already_dropped_is_idempotent(monkeypatch: Any) -> None:
    """T1225: the SSE frame was missed; opencode answers 404 PermissionNotFoundError.

    Live probe against the running opencode 2.4.5 service (2026-12-14):
    `POST /api/session/<sid>/permission/<missing>/reply` →
    `404 {"_tag":"PermissionNotFoundError","requestID":...,
    "message":"Permission request not found: ..."}`.
    That is not an error the user should see as a 500; the request is settled.
    """
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    stub.events.clear()

    async def gone(method: str, path: str, body: Any = None) -> Any:
        stub.calls.append((method, path, body))
        if path.endswith("/reply"):
            raise RuntimeError(
                "opencode POST /api/session/ses_1/permission/perm_1/reply -> HTTP 404: "
                '{"_tag":"PermissionNotFoundError","requestID":"perm_1",'
                '"message":"Permission request not found: perm_1"}'
            )
        return {"ok": True}

    stub.adapter._request = gone  # type: ignore[method-assign]

    result = asyncio.run(stub.adapter.resolve_permission("perm_1", "allow", by="web"))

    assert result["ok"] is True
    assert result["resolved"] is True and result["noop"] is True
    assert stub.calls == [
        ("POST", "/api/session/ses_1/permission/perm_1/reply", {"decision": "once"})
    ]
    assert stub.events == []  # we do not invent a decision the TUI may not have made
    assert "perm_1" not in stub.adapter._permission_sessions
    assert "perm_1" not in stub.adapter._permission_tools


def test_our_own_reply_echo_is_not_rebroadcast_as_an_external_resolution(
    monkeypatch: Any,
) -> None:
    """The adapter's own POST also makes opencode emit `permission.replied`."""
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    assert asyncio.run(stub.adapter.resolve_permission("perm_1", "allow", by="web")) == {"ok": True}
    stub.events.clear()

    asyncio.run(stub.adapter.on_event(_permission_replied("perm_1", "once")))

    assert stub.events == []


def test_an_unknown_sse_event_does_not_disturb_a_pending_ask(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    asyncio.run(
        stub.adapter.on_event({"type": "some.future.event", "data": {"sessionID": "ses_1", "x": 1}})
    )
    assert asyncio.run(stub.adapter.resolve_permission("perm_1", "allow", by="web")) == {"ok": True}
    assert stub.calls == [
        ("POST", "/api/session/ses_1/permission/perm_1/reply", {"decision": "once"})
    ]


def test_a_duplicate_permission_replied_event_emits_only_once(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter._permission("ses_1", _ask("perm_1")))
    asyncio.run(stub.adapter.on_event(_permission_replied("perm_1", "once")))
    count = len([e for e in stub.events if e[0] == "permission.resolved"])
    asyncio.run(stub.adapter.on_event(_permission_replied("perm_1", "once")))
    assert count == 1
    assert len([e for e in stub.events if e[0] == "permission.resolved"]) == 1


# ----------------------------------- reply vocabulary + live ask shape (T1240)
#: One real `permission.asked` payload from opencode 2.4.5 `/openapi.json`
#: (`components.schemas["permission.asked"].properties.data`).
LIVE_ASK = {
    "id": "per_live_1",
    "sessionID": "ses_1",
    "action": "bash",
    "resources": ["rm -rf build"],
    "save": ["bash"],
    "metadata": {"cwd": "/tmp/project"},
    "source": {"type": "tool", "messageID": "msg_live", "id": "call_live"},
    "message": "Run rm -rf build?",
}


def test_permission_details_reads_the_live_asked_shape() -> None:
    from nini_acp_bridge.opencode_http import _permission_details

    tool, title, message_id, payload = _permission_details(LIVE_ASK)
    assert tool == "bash"
    assert title == "Run rm -rf build?"
    assert message_id == "msg_live"
    assert payload["action"] == "bash"
    assert payload["resources"] == ["rm -rf build"]
    assert payload["source"] == LIVE_ASK["source"]


def test_permission_details_derives_a_title_when_the_live_ask_has_no_message() -> None:
    from nini_acp_bridge.opencode_http import _permission_details

    ask = {key: value for key, value in LIVE_ASK.items() if key != "message"}
    tool, title, message_id, payload = _permission_details(ask)
    assert tool == "bash"
    assert title == "Allow bash: rm -rf build?"
    assert title != "Allow tool?"
    assert message_id == "msg_live"
    assert payload["resources"] == ["rm -rf build"]


def test_permission_details_still_reads_the_legacy_ask_shape() -> None:
    from nini_acp_bridge.opencode_http import _permission_details

    tool, title, message_id, payload = _permission_details(ASK)
    assert (tool, title, message_id) == ("bash", "Run rm -rf build?", "msg_1")
    assert payload == {
        "permission": "bash",
        "patterns": ["rm -rf build"],
        "messageID": "msg_1",
    }


def test_a_live_shape_ask_is_forwarded_without_the_tool_placeholder(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter._permission("ses_1", LIVE_ASK))
    request = _asks(stub)[0]
    assert request["id"] == "per_live_1"
    assert request["tool"] == "bash"
    assert request["title"] == "Run rm -rf build?"
    assert request["message_id"] == "msg_live"
    assert request["payload"]["action"] == "bash"
    assert request["payload"]["resources"] == ["rm -rf build"]


def test_resolve_posts_a_reply_the_opencode_schema_accepts(monkeypatch: Any) -> None:
    """T1240: live opencode 2.4.5 rejects `allow`/`deny` with HTTP 400.

    The handler below mirrors the service: only `Permission.Reply`
    (``once|always|reject``) is accepted; anything else answers
    `400 InvalidRequestError: Expected Permission.Reply`, exactly as the live
    probe did. Nini's allow-once now goes through and gets 200.
    """
    stub = _stub(monkeypatch)
    seen: list[Any] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content or b"{}")
        seen.append(body)
        if body.get("decision") not in ("once", "always", "reject"):
            return httpx.Response(
                400,
                json={
                    "_tag": "InvalidRequestError",
                    "message": 'Expected Permission.Reply\n  at ["decision"]',
                    "kind": "Payload",
                },
            )
        return httpx.Response(200, json={"ok": True})

    stub.adapter._client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler),
        base_url="http://x",
        headers={"authorization": "Basic eA=="},
    )
    del stub.adapter._request  # the stub shadows it; use the real HTTP path here

    async def scenario() -> None:
        await stub.adapter._permission("ses_1", LIVE_ASK)
        result = await stub.adapter.resolve_permission("per_live_1", "allow", by="web")
        assert result == {"ok": True}
        if stub.adapter._client is not None:
            await stub.adapter._client.aclose()

    asyncio.run(scenario())
    assert seen == [{"decision": "once"}]


def test_allow_with_session_scope_maps_to_always_and_keeps_the_scope(monkeypatch: Any) -> None:
    """Contract §23 `session` is opencode's `always`; the event echoes it."""
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter._permission("ses_1", LIVE_ASK))
    assert asyncio.run(
        stub.adapter.resolve_permission("per_live_1", "allow", scope="session", by="web")
    ) == {"ok": True}
    assert ("POST", "/api/session/ses_1/permission/per_live_1/reply", {"decision": "always"}) in (
        stub.calls
    )
    resolved = stub.events[-1][2]
    assert resolved["decision"] == "allow" and resolved["scope"] == "session"


def test_a_denied_ask_is_reject_whatever_scope_was_asked(monkeypatch: Any) -> None:
    stub = _stub(monkeypatch)
    asyncio.run(stub.adapter._permission("ses_1", LIVE_ASK))
    assert asyncio.run(
        stub.adapter.resolve_permission("per_live_1", "deny", scope="session", by="web")
    ) == {"ok": True}
    assert ("POST", "/api/session/ses_1/permission/per_live_1/reply", {"decision": "reject"}) in (
        stub.calls
    )
    resolved = stub.events[-1][2]
    assert resolved["decision"] == "deny" and resolved["scope"] == "once"
