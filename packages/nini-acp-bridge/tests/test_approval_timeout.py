"""T1142 — an unanswered approval must not kill the turn with `acp_error`.

Two 120s clocks used to collide: `session/prompt`'s idle clock started when the
turn started, and `--permission-timeout` started when the ask arrived. Both were
120s, so the turn died with ``ACP session/prompt made no progress for 120s``
*before* the approval timeout could deny the ask and let the turn finish.

The fix has two halves:

* the permission budget is now strictly shorter than the turn's idle budget
  (60s < 120s by default), and a bridge configured otherwise refuses to start;
* while an approval is pending the bridge *holds* the turn's idle clock, so a
  pending ask is not silence.
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from acp_helpers import running_bridge
from nini_acp_bridge.bridge import (
    DEFAULT_PERMISSION_TIMEOUT,
    DEFAULT_PROMPT_IDLE_TIMEOUT,
    AcpBridge,
)
from nini_acp_bridge.transport import AcpTimeout, AcpTransport


def test_default_permission_timeout_is_shorter_than_the_turn_idle_budget() -> None:
    assert DEFAULT_PERMISSION_TIMEOUT == 60.0
    assert DEFAULT_PROMPT_IDLE_TIMEOUT == 120.0
    assert DEFAULT_PERMISSION_TIMEOUT < DEFAULT_PROMPT_IDLE_TIMEOUT


def test_a_bridge_refuses_to_start_when_the_permission_clock_races_the_turn(
    tmp_path: Path,
) -> None:
    with pytest.raises(ValueError, match="permission_timeout"):
        AcpBridge(state_dir=tmp_path / "state", prompt_timeout=120.0, permission_timeout=120.0)
    with pytest.raises(ValueError, match="permission_timeout"):
        AcpBridge(state_dir=tmp_path / "state", prompt_timeout=120.0, permission_timeout=121.0)
    with pytest.raises(ValueError, match="permission_timeout"):
        AcpBridge(state_dir=tmp_path / "state", prompt_timeout=120.0, permission_timeout=0.0)
    # 0 disables the turn's idle check, so any positive permission budget is safe.
    bridge = AcpBridge(state_dir=tmp_path / "state", prompt_timeout=0.0, permission_timeout=60.0)
    assert bridge.prompt_timeout == 0.0
    assert bridge.permission_timeout == 60.0


@pytest.mark.asyncio
async def test_a_pending_approval_holds_the_turn_idle_clock_open(tmp_path: Path, fake) -> None:
    command, _log = fake("silent")
    transport = AcpTransport(command, request_timeout=5.0, prompt_idle_timeout=0.15)
    await transport.start()
    try:
        with transport.hold_idle("ses_x"):
            task = asyncio.create_task(
                transport.request(
                    "session/prompt",
                    {"sessionId": "ses_x", "prompt": [{"type": "text", "text": "go"}]},
                    idle_timeout=0.15,
                )
            )
            await asyncio.sleep(0.4)
            assert not task.done(), "a held idle clock must not expire while an approval is pending"
        with pytest.raises(AcpTimeout) as excinfo:
            await asyncio.wait_for(task, timeout=1.0)
        assert "no progress for 0.15s" in str(excinfo.value)
    finally:
        await transport.close()


@pytest.mark.asyncio
async def test_permission_timeout_denies_and_the_turn_finishes_without_acp_error(
    tmp_path: Path, fake
) -> None:
    command, _log = fake("permission")
    async with running_bridge(tmp_path, command, prompt_timeout=0.4, permission_timeout=0.2) as (
        bridge,
        harness,
    ):
        session = await harness.result("sessions.create", {"cwd": str(tmp_path)})
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "run ls"})
        events = await harness.wait_type("permission.requested", start=start)
        assert any(event["type"] == "permission.requested" for event in events)
        transport = bridge.supervisor.transport
        assert transport is not None
        for _ in range(100):
            if session["id"] in transport._holds:
                break
            await asyncio.sleep(0.01)
        assert session["id"] in transport._holds, "a pending ask must hold the turn's idle clock"

        events = await harness.wait_type("turn.finished", start=start, timeout=5.0)
        types = [event["type"] for event in events]
        assert "error" not in types, types
        resolved = [event for event in events if event["type"] == "permission.resolved"]
        assert resolved, types
        assert resolved[0]["data"]["decision"] == "deny"
        assert resolved[0]["data"]["by"] == "system"
        assert resolved[0]["data"]["reason"] == "timeout"
        finished = events[-1]["data"]
        assert finished["reason"] == "completed"
        assert finished.get("error") is None
        assert session["id"] not in transport._holds
