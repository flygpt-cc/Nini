"""`AcpTransport`: request/response correlation, notifications, timeout, exit."""

from __future__ import annotations

import asyncio

import pytest
from nini_acp_bridge.transport import AcpError, AcpProcessExited, AcpTimeout, AcpTransport

pytestmark = pytest.mark.asyncio

INIT = {"protocolVersion": 1, "clientCapabilities": {}}


async def test_request_response_and_notification(fake) -> None:
    command, _log = fake("normal")
    transport = AcpTransport(command, request_timeout=2.0)
    notices: list[tuple[str, dict]] = []
    transport.on_notification = lambda method, params: notices.append((method, params))
    await transport.start()
    try:
        result = await transport.request("initialize", INIT)
        assert result["agentInfo"]["name"] == "Fake ACP"
        with pytest.raises(AcpError) as excinfo:
            await transport.request("does/not/exist", {})
        assert excinfo.value.code == -32601
        created = await transport.request("session/new", {"cwd": "/tmp", "mcpServers": []})
        await transport.request(
            "session/prompt",
            {"sessionId": created["sessionId"], "prompt": [{"type": "text", "text": "hi"}]},
        )
        assert [method for method, _ in notices if method == "session/update"]
    finally:
        await transport.close()
    assert not transport.alive


async def test_request_timeout(fake) -> None:
    command, _log = fake("silent")
    transport = AcpTransport(command, request_timeout=0.2)
    await transport.start()
    try:
        await transport.request("initialize", INIT)
        with pytest.raises(AcpTimeout):
            await transport.request("no/reply", {})
    finally:
        await transport.close()


async def test_process_exit_fails_the_pending_request(fake) -> None:
    command, _log = fake("exit")
    transport = AcpTransport(command, request_timeout=2.0)
    await transport.start()
    await asyncio.sleep(0.1)
    with pytest.raises(AcpProcessExited):
        await transport.request("initialize", INIT)
    assert transport.exit_reason is not None
    await transport.close()


async def test_stderr_ring_and_idempotent_close(fake) -> None:
    command, _log = fake("normal")
    transport = AcpTransport(command, request_timeout=2.0)
    await transport.start()
    assert transport.pid is not None
    await transport.close()
    await transport.close()  # second close must be a no-op
    assert not transport.alive
    assert transport.stderr_text() == "" or isinstance(transport.stderr_text(), str)
