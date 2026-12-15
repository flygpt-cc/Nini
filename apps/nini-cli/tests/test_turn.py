"""Turn lifecycle: cancellation (Ctrl-C) aborts the turn instead of leaking it."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest
from nini_cli.events import EventPrinter
from nini_cli.permissions import PermissionBroker
from nini_cli.turn import run_turn
from nini_client import NiniClient

pytestmark = [pytest.mark.asyncio, pytest.mark.respx(assert_all_called=False)]

SESSION: dict[str, Any] = {"id": "ses_1", "title": "t", "status": "idle"}


async def test_cancelled_turn_aborts_on_service(respx_mock, ws_server) -> None:
    server = ws_server([])  # accepts the connection, never sends an event
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 5})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": "msg_user"})
    )
    abort = respx_mock.post(f"{base}/api/sessions/ses_1/abort").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )

    async with NiniClient(base, token="tok") as client:
        task = asyncio.create_task(run_turn(client, "ses_1", "hi", EventPrinter(mode="live")))
        await asyncio.sleep(0.2)
        task.cancel()
        result = await task

    assert result.status == "interrupted"
    assert abort.called
    assert result.elapsed >= 0


async def test_completed_message_ends_turn(respx_mock, ws_server) -> None:
    events = [
        {
            "v": 1,
            "seq": 6,
            "ts": "2026-12-02T00:00:00.000Z",
            "type": "part.delta",
            "session": "ses_1",
            "data": {"message_id": "msg_a", "part_id": "prt_1", "delta": "ok"},
        },
        {
            "v": 1,
            "seq": 7,
            "ts": "2026-12-02T00:00:00.000Z",
            "type": "message.completed",
            "session": "ses_1",
            "data": {"message_id": "msg_a", "usage": {"input_tokens": 1, "output_tokens": 2}},
        },
        {
            "v": 1,
            "seq": 8,
            "ts": "2026-12-02T00:00:00.000Z",
            "type": "session.updated",
            "session": "ses_1",
            "data": {"session": {"id": "ses_1", "status": "idle"}},
        },
    ]
    server = ws_server(events)
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 5})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": "msg_user"})
    )

    async with NiniClient(base, token="tok") as client:
        result = await run_turn(client, "ses_1", "hi", EventPrinter(mode="live"))

    assert result.status == "done"
    assert result.usage == {"input_tokens": 1, "output_tokens": 2}


async def test_permission_after_completion_keeps_the_turn_open(respx_mock, ws_server) -> None:
    """The reported defect: the tool asks for approval *after* message.completed."""
    events = [
        {
            "v": 1,
            "seq": 6,
            "type": "message.created",
            "session": "ses_1",
            "data": {"message": {"id": "msg_a", "session": "ses_1", "role": "assistant"}},
        },
        {
            "v": 1,
            "seq": 7,
            "type": "message.completed",
            "session": "ses_1",
            "data": {"message_id": "msg_a", "usage": {"input_tokens": 1, "output_tokens": 2}},
        },
        {
            "v": 1,
            "seq": 8,
            "type": "permission.requested",
            "session": "ses_1",
            "data": {
                "request": {
                    "id": "perm_1",
                    "session": "ses_1",
                    "message_id": "msg_a",
                    "tool": "write",
                    "title": "write: a.txt",
                    "payload": {"path": "a.txt"},
                }
            },
        },
        {"$gate": True},
        {
            "v": 1,
            "seq": 9,
            "type": "tool.result",
            "session": "ses_1",
            "data": {"status": "completed"},
        },
        {
            "v": 1,
            "seq": 10,
            "type": "message.created",
            "session": "ses_1",
            "data": {"message": {"id": "msg_b", "session": "ses_1", "role": "assistant"}},
        },
        {
            "v": 1,
            "seq": 11,
            "type": "message.completed",
            "session": "ses_1",
            "data": {"message_id": "msg_b", "usage": {"input_tokens": 1, "output_tokens": 5}},
        },
        {
            "v": 1,
            "seq": 12,
            "type": "session.updated",
            "session": "ses_1",
            "data": {"session": {"id": "ses_1", "status": "idle"}},
        },
    ]
    server = ws_server(events)
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 5})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": "msg_user"})
    )
    answered: list[str] = []

    def resolve(request: httpx.Request) -> httpx.Response:
        answered.append(json.loads(request.content)["decision"])
        server.release()
        return httpx.Response(200, json={"ok": True})

    respx_mock.post(f"{base}/api/permissions/perm_1").mock(side_effect=resolve)

    async with NiniClient(base, token="tok") as client:
        result = await run_turn(
            client,
            "ses_1",
            "hi",
            EventPrinter(mode="live"),
            permissions=PermissionBroker(
                interactive=True, reader=_answer("y"), notice=lambda text: None
            ),
        )

    assert answered == ["allow"]  # the CLI was still alive to approve
    assert result.status == "done"
    assert result.usage == {"input_tokens": 1, "output_tokens": 5}
    assert result.decisions == [
        {"request_id": "perm_1", "tool": "write", "decision": "allow", "source": "you"}
    ]


async def test_aborted_completion_ends_turn_without_idle(respx_mock, ws_server) -> None:
    events = [
        {
            "v": 1,
            "seq": 6,
            "type": "message.completed",
            "session": "ses_1",
            "data": {"message_id": "msg_a", "aborted": True},
        },
    ]
    server = ws_server(events)
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 5})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": "msg_user"})
    )

    async with NiniClient(base, token="tok") as client:
        result = await run_turn(client, "ses_1", "hi", EventPrinter(mode="live"))

    assert result.status == "interrupted"


def _answer(value: str):
    async def reader(prompt: str, timeout: float) -> str | None:
        return value

    return reader


async def test_scope_answer_travels_to_the_service(respx_mock, ws_server) -> None:
    """Contract §23: `A` must be sent as `{scope:"turn", tool:"*"}`, not just "allow"."""
    events = [
        {
            "v": 1,
            "seq": 6,
            "type": "permission.requested",
            "session": "ses_1",
            "data": {
                "request": {
                    "id": "perm_1",
                    "session": "ses_1",
                    "message_id": "msg_a",
                    "tool": "write",
                    "title": "write: a.txt",
                    "payload": {"path": "a.txt"},
                }
            },
        },
        {"$gate": True},
        {
            "v": 1,
            "seq": 7,
            "type": "message.completed",
            "session": "ses_1",
            "data": {"message_id": "msg_b", "usage": {"input_tokens": 1, "output_tokens": 2}},
        },
        {
            "v": 1,
            "seq": 8,
            "type": "session.updated",
            "session": "ses_1",
            "data": {"session": {"id": "ses_1", "status": "idle"}},
        },
    ]
    server = ws_server(events)
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 5})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": "msg_user"})
    )
    bodies: list[dict[str, Any]] = []

    def resolve(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        server.release()
        return httpx.Response(200, json={"ok": True, "scope": "turn", "tool": "*"})

    respx_mock.post(f"{base}/api/permissions/perm_1").mock(side_effect=resolve)

    async with NiniClient(base, token="tok") as client:
        result = await run_turn(
            client,
            "ses_1",
            "hi",
            EventPrinter(mode="live"),
            permissions=PermissionBroker(
                interactive=True, reader=_answer("A"), notice=lambda text: None
            ),
        )

    assert bodies == [{"decision": "allow", "scope": "turn", "tool": "*"}]
    assert result.status == "done"


async def test_host_only_ask_is_not_resolved_by_a_guest_role(respx_mock, ws_server) -> None:
    events = [
        {
            "v": 1,
            "seq": 6,
            "type": "permission.requested",
            "session": "ses_1",
            "data": {
                "host_only": True,
                "request": {
                    "id": "perm_host",
                    "session": "ses_1",
                    "message_id": None,
                    "tool": "write",
                    "title": "Write src/main.py",
                    "payload": {"path": "src/main.py"},
                },
            },
        },
        {
            "v": 1,
            "seq": 7,
            "type": "message.completed",
            "session": "ses_1",
            "data": {"message_id": "msg_b", "usage": {"input_tokens": 1, "output_tokens": 2}},
        },
        {
            "v": 1,
            "seq": 8,
            "type": "session.updated",
            "session": "ses_1",
            "data": {"session": {"id": "ses_1", "status": "idle"}},
        },
    ]
    server = ws_server(events)
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 5})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": "msg_user"})
    )
    notices: list[str] = []

    async with NiniClient(base, token="tok") as client:
        result = await run_turn(
            client,
            "ses_1",
            "hi",
            EventPrinter(mode="live"),
            permissions=PermissionBroker(
                interactive=True,
                reader=_answer("y"),
                notice=notices.append,
                actor_role="member",
            ),
        )

    assert result.status == "done"
    assert result.decisions[0]["source"] == "host_only"
    assert any("等待主机批准" in line for line in notices), notices


async def test_max_iterations_is_shown_not_silent(respx_mock, ws_server, monkeypatch) -> None:
    """Contract §24/§34: the budget notice must reach the user, not vanish."""
    events = [
        {
            "v": 1,
            "seq": 6,
            "type": "message.completed",
            "session": "ses_1",
            "data": {
                "message_id": "msg_a",
                "usage": {"input_tokens": 1, "output_tokens": 2},
                "error": "max_iterations",
                "iterations": 32,
            },
        },
        {
            "v": 1,
            "seq": 7,
            "type": "session.updated",
            "session": "ses_1",
            "data": {"session": {"id": "ses_1", "status": "idle"}},
        },
    ]
    server = ws_server(events)
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 5})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": "msg_user"})
    )
    notices: list[str] = []
    monkeypatch.setattr(EventPrinter, "notice", lambda self, text, **_: notices.append(text))

    async with NiniClient(base, token="tok") as client:
        result = await run_turn(client, "ses_1", "hi", EventPrinter(mode="live"))

    assert result.status == "done"
    assert result.limit_reached is True
    assert notices, "§24: the budget must be announced, never a silent stop"
    assert "32" in notices[0], notices  # the iteration count is part of the copy


async def _permission_bodies(
    respx_mock, ws_server, broker: PermissionBroker
) -> list[dict[str, Any]]:
    events = [
        {
            "v": 1,
            "seq": 6,
            "type": "permission.requested",
            "session": "ses_1",
            "data": {
                "request": {
                    "id": "perm_1",
                    "session": "ses_1",
                    "message_id": "msg_a",
                    "tool": "write",
                    "title": "write: a.txt",
                    "payload": {"path": "a.txt"},
                }
            },
        },
        {"$gate": True},
        {
            "v": 1,
            "seq": 7,
            "type": "message.completed",
            "session": "ses_1",
            "data": {"message_id": "msg_b", "usage": {"input_tokens": 1, "output_tokens": 2}},
        },
        {
            "v": 1,
            "seq": 8,
            "type": "session.updated",
            "session": "ses_1",
            "data": {"session": {"id": "ses_1", "status": "idle"}},
        },
    ]
    server = ws_server(events)
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 5})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": "msg_user"})
    )
    bodies: list[dict[str, Any]] = []

    def resolve(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        server.release()
        return httpx.Response(200, json={"ok": True})

    respx_mock.post(f"{base}/api/permissions/perm_1").mock(side_effect=resolve)
    async with NiniClient(base, token="tok") as client:
        result = await run_turn(
            client, "ses_1", "hi", EventPrinter(mode="live"), permissions=broker
        )
    assert result.status == "done"
    return bodies


async def test_yes_permission_sends_source_yes(respx_mock, ws_server) -> None:
    broker = PermissionBroker(interactive=True, allow_all=True, notice=lambda text: None)
    bodies = await _permission_bodies(respx_mock, ws_server, broker)
    assert bodies == [{"decision": "allow", "scope": "once", "source": "yes"}]


async def test_non_interactive_permission_sends_source_auto(respx_mock, ws_server) -> None:
    broker = PermissionBroker(interactive=False, notice=lambda text: None)
    bodies = await _permission_bodies(respx_mock, ws_server, broker)
    assert bodies == [{"decision": "deny", "scope": "once", "source": "auto"}]


async def test_interactive_permission_omits_source(respx_mock, ws_server) -> None:
    broker = PermissionBroker(interactive=True, reader=_answer("y"), notice=lambda text: None)
    bodies = await _permission_bodies(respx_mock, ws_server, broker)
    assert bodies == [{"decision": "allow", "scope": "once"}]
