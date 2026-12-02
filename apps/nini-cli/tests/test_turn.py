"""Turn lifecycle: cancellation (Ctrl-C) aborts the turn instead of leaking it."""

from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest
from nini_cli.events import EventPrinter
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
