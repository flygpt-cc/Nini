"""T1375 — opencode's `/consolelog` history and turn join.

`OpenCodeHttpAdapter.console_log_page` reads opencode's own sqlite mirror
(`session_message` + `session_part`, read-only) and maps every finished
assistant row to the Nini `/consolelog` record shape. These tests pin:

* newest-first paging with `limit` / `before` (message id anchor), `has_more`
  and `next_before`;
* the `turn` join (nearest preceding user message by `seq`) on both the console
  records and the reloaded transcript messages (`list_messages` / `snapshot`);
* part aggregation (`session_part` text chars + tool count, inline-content
  fallback), and the usage/cache convention (`input` = non-cached + cache
  read + cache write; `cache_hit_rate = cached / input`);
* running/crashed rows without `time.completed` are skipped, a missing DB
  answers an empty page instead of raising, and an unknown session is empty.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
from pathlib import Path
from typing import Any

import httpx
from nini_acp_bridge.live import Service
from nini_acp_bridge.opencode_http import (
    OpenCodeHttpAdapter,
    console_log_page_from_db,
    message_of,
)


def _db(path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(path)
    connection.execute(
        "create table session_message (id text primary key, session_id text not null,"
        " type text not null, seq integer not null, time_created integer not null,"
        " time_updated integer not null, data text not null)"
    )
    connection.execute(
        "create table session_part (message_id text not null, session_id text not null,"
        " ordinal integer not null, type text not null, call_id text,"
        " time_created integer not null, time_updated integer not null, data text not null)"
    )
    return connection


def _message(
    connection: sqlite3.Connection,
    *,
    message_id: str,
    session_id: str,
    kind: str,
    seq: int,
    data: dict[str, Any],
    created: int | None = None,
) -> None:
    stamp = created if created is not None else int(data.get("time", {}).get("created", 0))
    connection.execute(
        "insert into session_message values (?,?,?,?,?,?,?)",
        (message_id, session_id, kind, seq, stamp, stamp, json.dumps(data)),
    )


def _part(
    connection: sqlite3.Connection,
    *,
    message_id: str,
    session_id: str,
    ordinal: int,
    kind: str,
    data: dict[str, Any],
    call_id: str | None = None,
) -> None:
    connection.execute(
        "insert into session_part values (?,?,?,?,?,?,?,?)",
        (message_id, session_id, ordinal, kind, call_id, 0, 0, json.dumps(data)),
    )


def _assistant(
    message_id: str,
    *,
    created: int,
    completed: int | None,
    input_tokens: int = 0,
    output_tokens: int = 0,
    reasoning_tokens: int = 0,
    cache_read: int = 0,
    cache_write: int = 0,
    content: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        "time": {"created": created},
        "agent": "build",
        "model": {"id": "deepseek-flash", "providerID": "deepseek-mainland"},
        "content": content or [],
        "finish": "stop",
        "cost": 0,
        "tokens": {
            "input": input_tokens,
            "output": output_tokens,
            "reasoning": reasoning_tokens,
            "cache": {"read": cache_read, "write": cache_write},
        },
    }
    if completed is not None:
        data["time"]["completed"] = completed
    return data


def _seed(path: Path) -> None:
    connection = _db(path)
    sid = "ses_1"
    _message(
        connection,
        message_id="msg_u1",
        session_id=sid,
        kind="user",
        seq=1,
        data={"text": "q1", "time": {"created": 1000}},
    )
    _message(
        connection,
        message_id="msg_a1",
        session_id=sid,
        kind="assistant",
        seq=2,
        data=_assistant(
            "msg_a1",
            created=1000,
            completed=1500,
            input_tokens=100,
            output_tokens=20,
            reasoning_tokens=5,
            cache_read=300,
            cache_write=10,
        ),
    )
    _message(
        connection,
        message_id="msg_u2",
        session_id=sid,
        kind="user",
        seq=3,
        data={"text": "q2", "time": {"created": 2000}},
    )
    _message(
        connection,
        message_id="msg_a2",
        session_id=sid,
        kind="assistant",
        seq=4,
        data=_assistant(
            "msg_a2",
            created=2000,
            completed=2500,
            input_tokens=50,
            output_tokens=10,
            content=[
                {"type": "text", "text": "abc"},
                {"type": "tool", "id": "call_1", "name": "shell"},
            ],
        ),
    )
    _message(
        connection,
        message_id="msg_a3",
        session_id=sid,
        kind="assistant",
        seq=5,
        data=_assistant("msg_a3", created=2600, completed=2800, input_tokens=0, output_tokens=7),
    )
    # A still-running / crashed row: no `time.completed`, must not be shown.
    _message(
        connection,
        message_id="msg_running",
        session_id=sid,
        kind="assistant",
        seq=6,
        data=_assistant("msg_running", created=3000, completed=None),
    )
    _part(
        connection,
        message_id="msg_a1",
        session_id=sid,
        ordinal=0,
        kind="reasoning",
        data={"type": "reasoning", "text": "thinking..."},
    )
    _part(
        connection,
        message_id="msg_a1",
        session_id=sid,
        ordinal=1,
        kind="text",
        data={"type": "text", "text": "hello"},
    )
    _part(
        connection,
        message_id="msg_a1",
        session_id=sid,
        ordinal=2,
        kind="text",
        data={"type": "text", "text": "world!"},
    )
    _part(
        connection,
        message_id="msg_a1",
        session_id=sid,
        ordinal=3,
        kind="tool",
        data={"type": "tool", "id": "call_1", "name": "shell"},
        call_id="call_1",
    )
    _part(
        connection,
        message_id="msg_a1",
        session_id=sid,
        ordinal=4,
        kind="tool",
        data={"type": "tool", "id": "call_2", "name": "read"},
        call_id="call_2",
    )
    _part(
        connection,
        message_id="msg_a3",
        session_id=sid,
        ordinal=0,
        kind="tool",
        data={"type": "tool", "id": "call_3", "name": "bash"},
        call_id="call_3",
    )
    connection.commit()
    connection.close()


def test_console_log_page_maps_records_and_pages(tmp_path: Path) -> None:
    db = tmp_path / "opencode.db"
    _seed(db)

    full = console_log_page_from_db("ses_1", limit=50, path=db)
    assert full["source"] == "db"
    assert full["has_more"] is False and full["next_before"] is None
    # Newest first; the running row is skipped.
    assert [item["id"] for item in full["items"]] == ["msg_a3", "msg_a2", "msg_a1"]

    first = full["items"][-1]
    assert first["turn"] == "msg_u1"
    assert first["model"] == "deepseek-mainland/deepseek-flash"
    assert first["status"] == "done" and first["source"] == "db"
    assert first["at"] == "1970-01-01T00:00:01.000Z"
    assert first["started_at"] == first["at"]
    assert first["finished_at"] == "1970-01-01T00:00:01.500Z"
    assert first["duration_ms"] == 500
    # usage: opencode input is non-cached; Nini total adds cache read + write.
    assert first["usage"] == {
        "input": 100 + 300 + 10,
        "output": 20,
        "cached": 300,
        "reasoning": 5,
    }
    assert first["cache_hit_rate"] == 300 / 410
    # session_part: two text parts ("hello" + "world!"), two tool parts.
    assert first["response"] == {"text_chars": 11, "tool_calls": 2}
    assert first["request"] == {"messages": 0, "chars": 0, "tools": 0, "roles": {}}
    assert first["prefix"]["reason"] == "none"
    assert first["prefix"]["system_hash"] == "" and first["prefix"]["tools_hash"] == ""
    assert first["prefix"]["common_prefix"] is None and first["prefix"]["diverged_at"] is None

    mid = full["items"][1]
    # Same turn's second assistant message shares msg_u2; inline content is the
    # fallback when a message has no `session_part` rows.
    assert mid["turn"] == "msg_u2"
    assert mid["response"] == {"text_chars": 3, "tool_calls": 1}
    assert mid["usage"] == {"input": 50, "output": 10, "cached": 0, "reasoning": 0}
    assert mid["cache_hit_rate"] == 0.0

    newest = full["items"][0]
    assert newest["turn"] == "msg_u2"
    assert newest["response"] == {"text_chars": 0, "tool_calls": 1}
    assert newest["usage"]["input"] == 0 and newest["cache_hit_rate"] is None

    page1 = console_log_page_from_db("ses_1", limit=1, path=db)
    assert [item["id"] for item in page1["items"]] == ["msg_a3"]
    assert page1["has_more"] is True and page1["next_before"] == "msg_a3"
    page2 = console_log_page_from_db("ses_1", limit=1, before="msg_a3", path=db)
    assert [item["id"] for item in page2["items"]] == ["msg_a2"]
    assert page2["has_more"] is True and page2["next_before"] == "msg_a2"
    page3 = console_log_page_from_db("ses_1", limit=1, before="msg_a2", path=db)
    assert [item["id"] for item in page3["items"]] == ["msg_a1"]
    assert page3["has_more"] is False and page3["next_before"] is None

    # limit clamps into 1..200.
    assert len(console_log_page_from_db("ses_1", limit=0, path=db)["items"]) == 1
    assert len(console_log_page_from_db("ses_1", limit=999, path=db)["items"]) == 3


def test_console_log_page_degrades_on_missing_db_and_unknown_session(tmp_path: Path) -> None:
    missing = tmp_path / "missing.db"
    empty = console_log_page_from_db("ses_1", limit=50, path=missing)
    assert empty == {"items": [], "has_more": False, "next_before": None, "source": "db"}

    db = tmp_path / "opencode.db"
    _seed(db)
    none = console_log_page_from_db("ses_nope", limit=50, path=db)
    assert none == {"items": [], "has_more": False, "next_before": None, "source": "db"}
    # An unknown anchor is an empty page, never a silent restart from newest.
    anchored = console_log_page_from_db("ses_1", limit=50, before="msg_missing", path=db)
    assert anchored["items"] == [] and anchored["has_more"] is False


def test_console_log_page_skips_running_and_only_finished_rows(tmp_path: Path) -> None:
    db = tmp_path / "opencode.db"
    connection = _db(db)
    _message(
        connection,
        message_id="msg_u",
        session_id="ses_run",
        kind="user",
        seq=1,
        data={"text": "q", "time": {"created": 10}},
    )
    _message(
        connection,
        message_id="msg_run",
        session_id="ses_run",
        kind="assistant",
        seq=2,
        data=_assistant("msg_run", created=10, completed=None),
    )
    connection.commit()
    connection.close()

    page = console_log_page_from_db("ses_run", limit=50, path=db)
    assert page == {"items": [], "has_more": False, "next_before": None, "source": "db"}


def test_adapter_console_log_page_uses_opencode_db_override(tmp_path: Path) -> None:
    db = tmp_path / "opencode.db"
    _seed(db)
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
    adapter.opencode_db = db
    page = asyncio.run(adapter.console_log_page("ses_1", limit=2))
    assert [item["id"] for item in page["items"]] == ["msg_a3", "msg_a2"]
    assert page["has_more"] is True and page["next_before"] == "msg_a2"

    adapter.opencode_db = tmp_path / "gone.db"
    gone = asyncio.run(adapter.console_log_page("ses_1", limit=2))
    assert gone["items"] == [] and gone["has_more"] is False


def test_message_of_sets_optional_turn_for_assistant_only() -> None:
    raw = {
        "id": "msg_a",
        "time": {"created": 3000},
        "type": "assistant",
        "content": [{"type": "text", "text": "hi"}],
    }
    plain = message_of(raw, "ses_1")
    assert plain is not None and plain.turn is None
    tagged = message_of(raw, "ses_1", turn="msg_u")
    assert tagged is not None and tagged.turn == "msg_u"

    user = message_of({"id": "msg_u", "type": "user", "text": "hello"}, "ses_1", turn="x")
    assert user is not None and user.turn is None


_MESSAGES = {
    "data": [
        {
            "id": "msg_a1",
            "time": {"created": 3000},
            "type": "assistant",
            "content": [{"type": "text", "text": "hi"}],
        },
        {
            "id": "msg_u1",
            "time": {"created": 2000},
            "type": "user",
            "text": "hello",
        },
    ]
}

_SESSION = {
    "id": "ses_1",
    "title": "Demo",
    "location": {"directory": "/tmp"},
    "time": {"created": 1000, "updated": 4000},
}


def test_list_messages_and_snapshot_carry_turn_for_text_join(tmp_path: Path) -> None:
    db = tmp_path / "opencode.db"
    connection = _db(db)
    _message(
        connection,
        message_id="msg_u1",
        session_id="ses_1",
        kind="user",
        seq=1,
        data={"text": "hello", "time": {"created": 2000}},
    )
    _message(
        connection,
        message_id="msg_a1",
        session_id="ses_1",
        kind="assistant",
        seq=2,
        data=_assistant("msg_a1", created=3000, completed=3500),
    )
    connection.commit()
    connection.close()

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/session/ses_1/message":
            return httpx.Response(200, json=_MESSAGES)
        if request.url.path == "/api/session/ses_1":
            return httpx.Response(200, json={"data": _SESSION})
        return httpx.Response(404, json={})

    adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
    adapter.opencode_db = db
    adapter._client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler),
        base_url="http://x",
        headers={"authorization": "Basic eA=="},
    )

    async def scenario() -> None:
        page = await adapter.list_messages("ses_1", limit=10)
        assistant = next(m for m in page["items"] if m.role.value == "assistant")
        assert assistant.turn == "msg_u1"
        assert assistant.model_dump(mode="json", exclude_none=True)["turn"] == "msg_u1"
        snapshot = await adapter.snapshot("ses_1")
        snapshot_assistant = next(m for m in snapshot["messages"] if m.role.value == "assistant")
        assert snapshot_assistant.turn == "msg_u1"
        if adapter._client is not None:
            await adapter._client.aclose()

    asyncio.run(scenario())


def test_list_messages_falls_back_to_item_order_without_a_db(tmp_path: Path) -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_MESSAGES)

    adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
    adapter.opencode_db = tmp_path / "missing.db"
    adapter._client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler),
        base_url="http://x",
        headers={"authorization": "Basic eA=="},
    )

    async def scenario() -> None:
        page = await adapter.list_messages("ses_1", limit=10)
        assistant = next(m for m in page["items"] if m.role.value == "assistant")
        assert assistant.turn == "msg_u1"
        if adapter._client is not None:
            await adapter._client.aclose()

    asyncio.run(scenario())


def test_opencode_adapter_declares_console_log_capability() -> None:
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
    assert adapter.capabilities_for_wire().get("console.log") is True
