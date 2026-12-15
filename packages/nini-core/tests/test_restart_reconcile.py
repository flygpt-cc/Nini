"""A restart must not leave a session "running" with an empty reply.

用户反馈（2026-12-09）：「Android-module 还在回合进行中呢，上屏消息不对，丢失对话
历史了」。实际是 daemon 在回合中途被重启：会话行停在 `status='running'`，最后一条
助手消息只写了空推理，客户端于是显示「运行中」但没有任何回复。重启时要做两件事：
把行改回 `idle`，并给那条没有正文的助手消息一个诚实的原因（`interrupted`）。
"""

from __future__ import annotations

import pytest
from core_helpers import event_data, event_type
from nini_core import EchoProvider, SqliteRuntime, text_turn

pytestmark = pytest.mark.asyncio


async def _seed_running_turn(runtime: SqliteRuntime) -> tuple[str, str]:
    session = await runtime.create_session("interrupted")
    await runtime.store.update_session(session.id, status="running")
    await runtime.store.insert_message(
        {
            "id": "msg_dead",
            "session": session.id,
            "role": "assistant",
            "content": "",
            "data": {"turn": "turn_dead", "usage": {"input_tokens": 0, "output_tokens": 0}},
            "created_at": "2026-12-09T11:06:38.000Z",
        }
    )
    await runtime.store.upsert_part(
        {
            "id": "part_dead",
            "message_id": "msg_dead",
            "session": session.id,
            "idx": 0,
            "type": "reasoning",
            "text": "",
            "data": None,
            "created_at": "2026-12-09T11:06:38.000Z",
        }
    )
    return session.id, "msg_dead"


async def test_restart_resets_a_running_session_and_labels_the_empty_reply(tmp_path) -> None:
    db = tmp_path / "nini.db"
    first = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")]))
    await first.start()
    session_id, message_id = await _seed_running_turn(first)
    await first.stop()

    second = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")]))
    await second.start()
    try:
        session = await second.get_session(session_id)
        assert session.status == "idle", "a turn cannot survive a restart"
        message = await second.store.get_message(message_id)
        assert (message.get("data") or {}).get("error") == "interrupted"
    finally:
        await second.stop()


async def test_a_partial_answer_is_not_rewritten_by_the_restart(tmp_path) -> None:
    db = tmp_path / "nini.db"
    first = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")]))
    await first.start()
    session_id, message_id = await _seed_running_turn(first)
    # The turn *did* stream text before the daemon stopped: keep it as it is.
    await first.store.upsert_part(
        {
            "id": "part_text",
            "message_id": message_id,
            "session": session_id,
            "idx": 1,
            "type": "text",
            "text": "已经写出来的部分",
            "data": None,
            "created_at": "2026-12-09T11:06:38.000Z",
        }
    )
    await first.stop()

    second = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")]))
    await second.start()
    try:
        message = await second.store.get_message(message_id)
        assert not (message.get("data") or {}).get("error")
        assert (await second.get_session(session_id)).status == "idle"
    finally:
        await second.stop()


async def test_restart_closes_a_tool_part_left_pending(tmp_path) -> None:
    """T951: a tool part pending when the daemon died is not left waiting.

    The permission/decision sweeps clear the dialog bars, but history would
    still show a tool block stuck at ``pending`` forever. Restart
    reconciliation now closes it as an interrupted error with the same
    ``reason="restart"`` the permission sweep uses; completed parts are left
    alone and the permission event is still the single one (no second
    contradictory event).
    """
    db = tmp_path / "nini.db"
    first = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")]))
    await first.start()
    try:
        session = await first.create_session("pending tool")
        await first.store.update_session(session.id, status="running")
        await first.store.insert_message(
            {
                "id": "msg_tool",
                "session": session.id,
                "role": "assistant",
                "content": "",
                "data": {"turn": "turn_tool"},
                "created_at": "2026-12-09T11:06:38.000Z",
            }
        )
        await first.store.upsert_part(
            {
                "id": "part_pending",
                "message_id": "msg_tool",
                "session": session.id,
                "idx": 0,
                "type": "tool",
                "tool": {"name": "write", "input": {"path": "a.txt"}, "call_id": "call_1"},
                "state": {"status": "pending"},
                "created_at": "2026-12-09T11:06:38.000Z",
            }
        )
        await first.store.upsert_part(
            {
                "id": "part_done",
                "message_id": "msg_tool",
                "session": session.id,
                "idx": 1,
                "type": "tool",
                "tool": {"name": "read", "input": {"path": "b.txt"}, "call_id": "call_2"},
                "state": {"status": "completed", "output": "ok"},
                "created_at": "2026-12-09T11:06:39.000Z",
            }
        )
        await first.store.insert_permission(
            {
                "id": "perm_tool",
                "session": session.id,
                "message_id": "msg_tool",
                "tool": "write",
                "title": "write: a.txt",
                "payload": {"path": "a.txt"},
                "status": "pending",
                "created_at": "2026-12-09T11:06:38.000Z",
                "expires_at": "2026-12-09T11:08:38.000Z",
            }
        )
    finally:
        await first.stop()

    second = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")]))
    await second.start()
    try:
        messages = await second.list_messages(session.id)
        parts = {part.id: part for message in messages for part in (message.parts or [])}
        assert parts["part_pending"].state["status"] == "error"
        assert parts["part_pending"].state["error"] == "interrupted"
        assert parts["part_pending"].state["reason"] == "restart"
        assert parts["part_done"].state["status"] == "completed"

        replay = await second.replay(0)
        events = [event for event in replay if event_type(event) == "permission.resolved"]
        assert len(events) == 1
        data = event_data(events[0])
        assert (data["decision"], data["by"], data["reason"]) == ("deny", "system", "restart")
        # The tool part correction adds no second, contradictory event.
        assert not [event for event in replay if event_type(event) == "part.updated"]
    finally:
        await second.stop()
