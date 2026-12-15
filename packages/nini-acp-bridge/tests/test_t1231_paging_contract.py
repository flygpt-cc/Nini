"""T1231 — the bridge's cursor is honest: ``before`` honoured, ``truncated`` said.

* ``TranscriptCache`` records when its 2000-message cap dropped the oldest rows,
  and ``messages.list`` reports ``truncated: true`` (never a silent full history);
* both ACP bridge and opencode-http declare ``messages.paging`` (via
  ``message_cursor_trusted``), so the daemon reads their cursor through
  ``RemoteRuntime.history_page`` instead of guessing from a 200-row snapshot;
* ``opencode-http.list_messages`` no longer ignores ``before``.
"""

from __future__ import annotations

from typing import Any

import httpx
import pytest
from acp_helpers import running_bridge
from nini_acp_bridge.history import TranscriptCache
from nini_acp_bridge.live import Service
from nini_acp_bridge.opencode_http import OpenCodeHttpAdapter
from nini_protocol import Message

pytestmark = pytest.mark.asyncio


async def test_bridge_messages_list_reports_truncated_when_cache_dropped_head(
    tmp_path: Any, fake
) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (bridge, harness):
        session = await harness.result("sessions.create", {"cwd": str(tmp_path)})
        bridge.history = TranscriptCache(max_messages_per_session=3)
        for index in range(5):
            bridge.history.insert_message(
                Message(id=f"msg_{index}", session=session["id"], role="user")
            )
        assert bridge.history.head_dropped(session["id"]) is True

        newest = await harness.result("messages.list", {"session": session["id"], "limit": 2})
        assert newest["truncated"] is True
        assert [row["id"] for row in newest["items"]] == ["msg_3", "msg_4"]
        assert newest["has_more"] is True
        assert newest["oldest_seq"] == 4

        oldest = await harness.result(
            "messages.list",
            {"session": session["id"], "limit": 2, "before": newest["oldest_seq"]},
        )
        assert [row["id"] for row in oldest["items"]] == ["msg_2"]
        assert oldest["truncated"] is True
        assert oldest["oldest_seq"] == 3


async def test_bridge_handshake_declares_trusted_paging_and_derived_birth_time(
    tmp_path: Any, fake
) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (bridge, harness):
        result = await harness.result("initialize", {"protocol": 1, "workspace": str(tmp_path)})
        assert result["capabilities"]["messages.paging"] is True
        assert result["capabilities"]["sessions.birth_time"] is False
        assert bridge.message_cursor_trusted is True


async def test_opencode_http_honours_before_and_declares_paging() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/session/ses_1/message":
            return httpx.Response(
                200,
                json={
                    "data": [
                        {"id": "m3", "time": {"created": 3}, "type": "user", "text": "three"},
                        {"id": "m1", "time": {"created": 1}, "type": "user", "text": "one"},
                        {"id": "m2", "time": {"created": 2}, "type": "user", "text": "two"},
                    ]
                },
            )
        return httpx.Response(404, json={})

    adapter = OpenCodeHttpAdapter(Service("http://x", "p"), auto_approve=True)
    adapter._client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler),
        base_url="http://x",
        headers={"authorization": "Basic eA=="},
    )
    assert adapter.capabilities_for_wire().get("messages.paging") is True

    newest = await adapter.list_messages("ses_1", limit=2)
    assert [m.id for m in newest["items"]] == ["m2", "m3"]
    assert newest["oldest_seq"] == 2
    assert newest["has_more"] is True
    older = await adapter.list_messages("ses_1", limit=2, before=newest["oldest_seq"])
    assert [m.id for m in older["items"]] == ["m1"]
    assert older["oldest_seq"] == 1
    assert older["has_more"] is False
    assert adapter._client is not None
    await adapter._client.aclose()
