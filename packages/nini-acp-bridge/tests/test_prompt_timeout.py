"""A turn is bounded by *silence*, not by the 30s request clock.

Regression for the app symptom ``ACP_ERROR ACP session/prompt did not answer
within 30s``: a real turn ("model thinks, then runs tools") outlives 30s all the
time while streaming ``session/update`` frames, so a flat wall clock killed
healthy turns. ``--prompt-timeout`` is an **idle** budget instead: every frame
about the session re-arms it.

The 45s variant is real-time and therefore opt-in:
``NINI_ACP_SLOW=1 uv run pytest packages/nini-acp-bridge -q -k 45s``.
"""

from __future__ import annotations

import os
import time
from pathlib import Path

import pytest
from acp_helpers import running_bridge
from nini_acp_bridge.bridge import (
    DEFAULT_PROMPT_IDLE_TIMEOUT,
    DEFAULT_REQUEST_TIMEOUT,
    AcpBridge,
)
from nini_acp_bridge.transport import AcpTimeout, AcpTransport

pytestmark = pytest.mark.asyncio

PROMPT = {"prompt": [{"type": "text", "text": "go"}]}
SLOW = pytest.mark.skipif(
    not os.environ.get("NINI_ACP_SLOW"),
    reason="real-time 45s scenario; set NINI_ACP_SLOW=1 and run -k 45s",
)


async def _create(harness, cwd: Path) -> dict:
    return await harness.result("sessions.create", {"cwd": str(cwd)})


def _failed(events: list[dict]) -> list[dict]:
    return [event for event in events if event["type"] == "error"]


# ---------------------------------------------------------------------------
# The reported bug: progress keeps a long turn alive
# ---------------------------------------------------------------------------


async def test_progress_keeps_a_turn_alive_past_the_request_timeout(tmp_path: Path, fake) -> None:
    """3x the request budget, but never silent → must finish normally."""
    command, _log = fake("slow", prompt_delay=1.5, progress_interval=0.1)
    async with running_bridge(
        tmp_path, command, request_timeout=0.5, prompt_timeout=1.0, permission_timeout=0.5
    ) as (
        _bridge,
        harness,
    ):
        session = await _create(harness, tmp_path)
        start = len(harness.sent)
        began = time.monotonic()
        await harness.result("prompt", {"session": session["id"], "text": "go"})
        events = await harness.wait_type("turn.finished", start=start, timeout=10.0)
        elapsed = time.monotonic() - began

        assert elapsed > 0.5, "the fake agent must outlive request_timeout"
        assert _failed(events) == [], [event["data"] for event in _failed(events)]
        finished = events[-1]["data"]
        assert finished["reason"] == "completed"
        assert finished.get("error") is None
        # The thinking really was streamed, not swallowed.
        assert any(event["type"] == "part.delta" for event in events)


@SLOW
async def test_45s_turn_with_progress_does_not_hit_the_default_30s_clock(
    tmp_path: Path, fake
) -> None:
    """The reported scenario verbatim: 45s of work, default 30s request clock."""
    command, _log = fake("slow", prompt_delay=45.0, progress_interval=2.0)
    async with running_bridge(tmp_path, command) as (bridge, harness):
        assert bridge.request_timeout == 3.0  # helper default, still < 45s
        session = await _create(harness, tmp_path)
        start = len(harness.sent)
        began = time.monotonic()
        await harness.result("prompt", {"session": session["id"], "text": "long job"})
        events = await harness.wait_type("turn.finished", start=start, timeout=90.0)
        elapsed = time.monotonic() - began

        assert elapsed >= 44.0
        assert _failed(events) == [], [event["data"] for event in _failed(events)]
        assert events[-1]["data"]["reason"] == "completed"


# ---------------------------------------------------------------------------
# The other half: silence still fails, and says the budget that was in force
# ---------------------------------------------------------------------------


async def test_silent_turn_times_out_and_reports_the_idle_budget(fake) -> None:
    """No frame at all → the idle budget fires, and the message says which one."""
    command, _log = fake("silent")
    transport = AcpTransport(command, request_timeout=5.0, prompt_idle_timeout=0.5)
    await transport.start()
    try:
        with pytest.raises(AcpTimeout) as excinfo:
            await transport.request(
                "session/prompt", {"sessionId": "ses_x", **PROMPT}, idle_timeout=0.5
            )
    finally:
        await transport.close()
    message = str(excinfo.value)
    assert "no progress for 0.5s" in message, message
    assert "did not answer within" not in message, message


async def test_session_new_keeps_the_flat_request_timeout(fake) -> None:
    """Only ``session/prompt`` gets an idle budget; short calls keep 30s semantics."""
    command, _log = fake("normal", silent_methods="session/new")
    transport = AcpTransport(command, request_timeout=0.3, prompt_idle_timeout=30.0)
    await transport.start()
    try:
        with pytest.raises(AcpTimeout) as excinfo:
            # No `idle_timeout` → the flat budget, even though the transport knows
            # a generous prompt budget.
            await transport.request("session/new", {"cwd": "/tmp", "mcpServers": []})
    finally:
        await transport.close()
    message = str(excinfo.value)
    assert "session/new did not answer within 0.3s" in message, message


async def test_bridge_session_create_still_fails_on_the_request_clock(tmp_path: Path, fake) -> None:
    """End to end: a stuck ``session/new`` fails fast, it does not inherit a turn."""
    command, _log = fake("slow", silent_methods="session/new", prompt_delay=0.0)
    async with running_bridge(tmp_path, command, request_timeout=0.3, prompt_timeout=30.0) as (
        _bridge,
        harness,
    ):
        began = time.monotonic()
        frame = await harness.call("sessions.create", {"cwd": str(tmp_path)})
        elapsed = time.monotonic() - began
        assert "error" in frame, frame
        assert elapsed < 2.0  # flat budget (0.3s), not the 30s turn budget
        assert "session/new did not answer within 0.3s" in str(frame), frame


# ---------------------------------------------------------------------------
# Defaults / wiring
# ---------------------------------------------------------------------------


async def test_defaults_put_a_turn_on_the_idle_budget(tmp_path: Path) -> None:
    assert DEFAULT_REQUEST_TIMEOUT == 30.0  # untouched: short calls keep 30s
    assert DEFAULT_PROMPT_IDLE_TIMEOUT >= 120.0
    assert DEFAULT_PROMPT_IDLE_TIMEOUT > DEFAULT_REQUEST_TIMEOUT
    bridge = AcpBridge(state_dir=tmp_path / "state")  # no process is spawned
    assert bridge.request_timeout == DEFAULT_REQUEST_TIMEOUT
    assert bridge.prompt_timeout == DEFAULT_PROMPT_IDLE_TIMEOUT
    assert bridge.supervisor.prompt_idle_timeout == DEFAULT_PROMPT_IDLE_TIMEOUT


async def test_prompt_timeout_is_configurable(tmp_path: Path, fake) -> None:
    command, _log = fake("normal")
    async with running_bridge(tmp_path, command, prompt_timeout=42.0) as (bridge, harness):
        assert bridge.prompt_timeout == 42.0
        assert bridge.supervisor.prompt_idle_timeout == 42.0
        assert bridge.supervisor.transport is None  # not spawned yet
        await harness.result("initialize", {"protocol": 1, "workspace": str(tmp_path)})
        assert bridge.supervisor.transport is not None
        assert bridge.supervisor.transport.prompt_idle_timeout == 42.0
