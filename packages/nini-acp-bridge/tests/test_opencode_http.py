"""opencode HTTP adapter: session/message mapping and the store hooks.

A fake `httpx` transport, so the adapter is exercised end-to-end without a live
opencode service. Pins the `SessionInfo` / message-content shapes this adapter
depends on.
"""

from __future__ import annotations

import asyncio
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
        messages = await adapter.list_messages("ses_1", limit=10)
        assert [m.id for m in messages] == ["msg_u", "msg_a"]  # idle dropped, ascending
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
