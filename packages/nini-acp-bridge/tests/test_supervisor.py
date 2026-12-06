"""`AcpSupervisor`: handshake, restart after a crash, bounded restart budget."""

from __future__ import annotations

import asyncio
import os
import signal

import pytest
from acp_helpers import read_log
from nini_acp_bridge.supervisor import AcpSupervisor
from nini_acp_bridge.transport import AcpUnavailable

pytestmark = pytest.mark.asyncio


async def _wait_dead(supervisor: AcpSupervisor, timeout: float = 3.0) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while supervisor.ready:
        if loop.time() > deadline:
            raise AssertionError("agent did not die")
        await asyncio.sleep(0.01)


async def test_start_initializes_and_calls(fake) -> None:
    command, _log = fake("normal")
    supervisor = AcpSupervisor(command, request_timeout=2.0, backoff=(0.01,))
    try:
        await supervisor.start()
        assert supervisor.ready
        assert supervisor.init_result["agentInfo"]["name"] == "Fake ACP"
        created = await supervisor.call("session/new", {"cwd": "/tmp", "mcpServers": []})
        assert created["sessionId"].startswith("ses_acp_")
    finally:
        await supervisor.close()


async def test_restart_after_a_crash(fake) -> None:
    command, log = fake("normal")
    supervisor = AcpSupervisor(command, request_timeout=2.0, backoff=(0.01,))
    try:
        await supervisor.start()
        pid = supervisor.transport.pid
        assert pid is not None
        os.kill(pid, signal.SIGKILL)
        await _wait_dead(supervisor)
        created = await supervisor.call("session/new", {"cwd": "/tmp", "mcpServers": []})
        assert created["sessionId"].startswith("ses_acp_")
        assert supervisor.state.restarts == 1
        inits = [row for row in read_log(log) if row.get("method") == "initialize"]
        assert len(inits) == 2
    finally:
        await supervisor.close()


async def test_restart_budget_is_enforced(fake) -> None:
    command, _log = fake("normal")
    supervisor = AcpSupervisor(
        command, request_timeout=2.0, max_restarts=1, backoff=(0.01,), restart_window=60.0
    )
    try:
        await supervisor.start()
        pid = supervisor.transport.pid
        assert pid is not None
        os.kill(pid, signal.SIGKILL)
        await _wait_dead(supervisor)
        await supervisor.call("session/new", {"cwd": "/tmp", "mcpServers": []})
        assert supervisor.state.restarts == 1
        pid = supervisor.transport.pid
        assert pid is not None
        os.kill(pid, signal.SIGKILL)
        await _wait_dead(supervisor)
        with pytest.raises(AcpUnavailable):
            await supervisor.call("session/new", {"cwd": "/tmp", "mcpServers": []})
    finally:
        await supervisor.close()


async def test_failed_first_start_can_recover(tmp_path, fake) -> None:
    marker = tmp_path / "died-once"
    command, _log = fake("normal", die_once=marker)
    supervisor = AcpSupervisor(command, request_timeout=2.0, backoff=(0.01,))
    try:
        with pytest.raises(AcpUnavailable):
            await supervisor.start()
        assert not supervisor.ready
        created = await supervisor.call("session/new", {"cwd": "/tmp", "mcpServers": []})
        assert created["sessionId"].startswith("ses_acp_")
        assert supervisor.ready
    finally:
        await supervisor.close()
