"""ACP ``authenticate`` for WorkBuddy / CodeBuddy Code style agents.

The real binary (``codebuddy`` 2.190.0 with a WorkBuddy product config) accepts
``session/new`` but rejects ``session/prompt`` with ``-32000 Authentication
required`` until ``authenticate`` succeeds, and ``authenticate`` itself has two
shapes: an immediate result (this machine already has a session) or an
``_codebuddy.ai/authUrl`` notification followed by a long block while a human
finishes the browser login.

These tests pin the adapter side of that contract against ``fake_agent.py``.
"""

from __future__ import annotations

import logging
import os
import signal
from pathlib import Path

import pytest
from acp_helpers import Harness, read_calls, read_log, running_bridge

pytestmark = pytest.mark.asyncio

ORDERED = ("initialize", "authenticate", "session/new", "session/prompt")


async def _create(harness: Harness, cwd: Path) -> dict:
    return await harness.result("sessions.create", {"cwd": str(cwd)})


async def _prompt_and_wait(harness: Harness, session_id: str, text: str) -> list[dict]:
    """``prompt`` returns immediately; wait for the turn to settle."""
    start = len(harness.sent)
    await harness.result("prompt", {"session": session_id, "text": text})
    return await harness.wait_type("turn.finished", start=start, timeout=10.0)


def _order(calls: list[str]) -> list[str]:
    """The method names that matter here, in the order the agent received them."""
    return [name for name in calls if name in ORDERED]


# ---------------------------------------------------------------------------
# 1. no --acp-auth == opencode behaviour (authenticate is never sent)
# ---------------------------------------------------------------------------


async def test_no_auth_config_never_calls_authenticate(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth="internal,external", record_calls=calls)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await _create(harness, tmp_path)
        events = await _prompt_and_wait(harness, session["id"], "hi")

    sequence = _order(read_calls(calls))
    assert "authenticate" not in sequence
    assert sequence == ["initialize", "session/new", "session/prompt"]
    assert events[-1]["data"]["reason"] == "completed"


# ---------------------------------------------------------------------------
# 2. --acp-auth internal: initialize -> authenticate -> session/new
# ---------------------------------------------------------------------------


async def test_configured_auth_authenticates_before_session_new(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, log = fake(advertise_auth="iOA,internal", record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method="internal") as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        await _create(harness, tmp_path)

    assert _order(read_calls(calls)) == ["initialize", "authenticate", "session/new"]
    auth = [row for row in read_log(log) if row.get("method") == "authenticate"]
    assert len(auth) == 1
    assert auth[0]["params"]["methodId"] == "internal"


# ---------------------------------------------------------------------------
# 3. a method that is not advertised fails initialize, without authenticating
# ---------------------------------------------------------------------------


async def test_unadvertised_auth_method_fails_with_available_ids(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth="iOA", record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method="internal") as (_bridge, harness):
        error = await harness.error("initialize", {"protocol": 1})
        sent = _order(read_calls(calls))

    assert "authenticate" not in sent
    assert error["data"]["code"] == "auth_required"
    assert error["data"]["method"] == "internal"
    assert error["data"]["available"] == ["iOA"]
    assert "internal" in error["message"]
    assert "iOA" in error["message"]


# ---------------------------------------------------------------------------
# 4. authenticate answers an error -> auth_required with the method
# ---------------------------------------------------------------------------


async def test_failed_authenticate_reports_auth_required(tmp_path: Path, fake) -> None:
    command, _log = fake(advertise_auth="internal", auth_fail=True)
    async with running_bridge(tmp_path, command, auth_method="internal") as (_bridge, harness):
        error = await harness.error("initialize", {"protocol": 1})

    assert error["data"]["code"] == "auth_required"
    assert error["data"]["method"] == "internal"
    assert error["data"]["acp_code"] == -32000
    assert "Authentication failed" in error["message"]


# ---------------------------------------------------------------------------
# 5. an authUrl notification becomes an adapter event (and a stderr line)
# ---------------------------------------------------------------------------


async def test_auth_url_notification_is_forwarded(tmp_path: Path, fake, caplog) -> None:
    command, _log = fake(advertise_auth="internal", auth_url=True)
    with caplog.at_level(logging.INFO, logger="nini_acp_bridge.bridge"):
        async with running_bridge(tmp_path, command, auth_method="internal") as (
            _bridge,
            harness,
        ):
            await harness.result("initialize", {"protocol": 1})
            events = harness.events()

    event = next(item for item in events if item["type"] == "adapter.auth_required")
    data = event["data"]
    assert data["url"].startswith("https://www.workbuddy.cn/login")
    assert data["method"] == "_codebuddy.ai/authUrl"
    assert data["provider"] == "external"
    assert data["auth_method"] == "internal"
    # A headless bridge must also print it: that log line is the only way a
    # stuck login prompt found in a journal can be explained later.
    assert any("https://www.workbuddy.cn/login" in record.getMessage() for record in caplog.records)


# ---------------------------------------------------------------------------
# 6. after a successful authenticate the prompt works
# ---------------------------------------------------------------------------


async def test_prompt_works_once_authenticated(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth="internal", require_auth=True, record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method="internal") as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await _create(harness, tmp_path)
        events = await _prompt_and_wait(harness, session["id"], "Say ok")

    assert events[-1]["data"]["reason"] == "completed"
    assert read_calls(calls).count("authenticate") == 1
    text = "".join(event["data"]["delta"] for event in events if event["type"] == "part.delta")
    assert text


# ---------------------------------------------------------------------------
# 7. an "Authentication required" prompt is authenticated + retried exactly once
# ---------------------------------------------------------------------------


async def test_prompt_auth_error_authenticates_and_retries_once(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth="internal", reject_prompts=1, record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method="internal") as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await _create(harness, tmp_path)
        events = await _prompt_and_wait(harness, session["id"], "Say ok")

    order = read_calls(calls)
    assert order.count("authenticate") == 2  # the handshake one + the retry one
    assert order.count("session/prompt") == 2  # rejected once, retried once
    assert events[-1]["data"]["reason"] == "completed"


async def test_prompt_auth_error_retries_only_once(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth="internal", reject_prompts=2, record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method="internal") as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await _create(harness, tmp_path)
        events = await _prompt_and_wait(harness, session["id"], "Say ok")

    order = read_calls(calls)
    assert order.count("session/prompt") == 2  # one retry, never a third attempt
    assert order.count("authenticate") == 2  # handshake + the single retry
    assert events[-1]["data"]["reason"] == "error"


# ---------------------------------------------------------------------------
# 8. unknown notifications are logged once, not once per frame
# ---------------------------------------------------------------------------


async def test_unknown_notification_is_logged_once(tmp_path: Path, fake, caplog) -> None:
    command, _log = fake()
    with caplog.at_level(logging.DEBUG, logger="nini_acp_bridge.bridge"):
        async with running_bridge(tmp_path, command) as (bridge, harness):
            await harness.result("initialize", {"protocol": 1})
            caplog.clear()
            for _ in range(5):
                await bridge._on_session_update("agent/keepalive", {"sessionId": "ses_x"})
            lines = [
                record.getMessage()
                for record in caplog.records
                if "agent/keepalive" in record.getMessage()
            ]

    assert len(lines) == 1


# ---------------------------------------------------------------------------
# Process scope: a restart starts logged out, so authenticate runs again
# ---------------------------------------------------------------------------


async def test_restart_re_authenticates(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth="internal", require_auth=True, record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method="internal") as (bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await _create(harness, tmp_path)
        assert read_calls(calls).count("authenticate") == 1
        pid = bridge.supervisor.transport.pid
        assert pid is not None
        os.kill(pid, signal.SIGKILL)
        # Any later call notices the dead child and restarts it; the *new* process
        # has no login state, so the bridge authenticates again before the prompt
        # can succeed (the fake only answers prompts when authenticated).
        events = await _prompt_and_wait(harness, session["id"], "Say ok")

    assert bridge.supervisor.generation >= 2
    assert read_calls(calls).count("authenticate") == 2
    assert events[-1]["data"]["reason"] == "completed"
