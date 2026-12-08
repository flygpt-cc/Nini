"""ACP ``authenticate`` for WorkBuddy / CodeBuddy Code style agents.

The real binary (``codebuddy`` 2.190.0 with a WorkBuddy product config) accepts
``session/new`` but rejects ``session/prompt`` with ``-32000 Authentication
required`` until ``authenticate`` succeeds, and ``authenticate`` itself has two
shapes: an immediate result (this machine already has a session) or an
``_codebuddy.ai/authUrl`` notification followed by a long block while a human
finishes the browser login.

Two rules are pinned here:

* a **prompt** is the only RPC that may start a login (``initialize``,
  ``sessions.list``, ``snapshot``, ... are passive and answer logged out);
* one login per agent process, and never a second attempt inside the
  cross-process cooldown (see ``test_auth_quiet.py``).

These tests pin the adapter side of that contract against ``fake_agent.py``.
"""

from __future__ import annotations

import asyncio
import logging
import os
import signal
import time
from pathlib import Path

import pytest
from acp_helpers import Harness, read_calls, read_log, running_bridge
from nini_acp_bridge.bridge import DEFAULT_SESSION_NEW_AUTH_WAIT, AcpAuthRequired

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
# 2. --acp-auth internal: the *prompt* logs in, never the handshake
# ---------------------------------------------------------------------------


async def test_configured_auth_logs_in_on_the_first_prompt(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, log = fake(advertise_auth="iOA,internal", record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method="internal") as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await _create(harness, tmp_path)
        # initialize + sessions.create are passive: no login yet.
        assert read_calls(calls).count("authenticate") == 0
        await _prompt_and_wait(harness, session["id"], "hi")

    sequence = _order(read_calls(calls))
    assert "authenticate" in sequence
    assert sequence.index("authenticate") > sequence.index("session/new")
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
# 4. authenticate answers an error -> the next turn reports auth_required
#    (initialize itself must stay fast: a failed login is not a handshake failure)
# ---------------------------------------------------------------------------


async def test_failed_authenticate_reports_auth_required(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(
        advertise_auth="internal", auth_fail=True, require_auth=True, record_calls=calls
    )
    async with running_bridge(tmp_path, command, auth_method="internal") as (_bridge, harness):
        started = time.monotonic()
        result = await harness.result("initialize", {"protocol": 1})
        elapsed = time.monotonic() - started
        session = await _create(harness, tmp_path)
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "hi"})
        await harness.wait_type("turn.finished", start=start, timeout=10.0)
        error = next(
            frame["params"]
            for frame in harness.sent[start:]
            if frame.get("method") == "event" and frame["params"]["type"] == "error"
        )

    assert elapsed < 2.0  # a broken login never blocks the handshake
    assert [item["id"] for item in result["auth_methods"]] == ["internal"]
    assert error["data"]["code"] == "auth_required"
    assert error["data"]["method"] == "internal"
    assert "Authentication failed" in error["data"]["message"]
    assert read_calls(calls).count("authenticate") <= 2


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
            session = await _create(harness, tmp_path)
            start = len(harness.sent)
            # The login only starts on a prompt; it runs in the background, so the
            # notification lands after `prompt` already answered.
            await harness.result("prompt", {"session": session["id"], "text": "hi"})
            events = await harness.wait_type("adapter.auth_required", start=start, timeout=5.0)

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
    command, _log = fake(
        advertise_auth="internal", require_auth=True, load_any=True, record_calls=calls
    )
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
    # Authenticated and *still* refused: the turn says auth_required (with the
    # method), not a generic acp_error, and it does not loop.
    error = next(event for event in events if event["type"] == "error")["data"]
    assert error["code"] == "auth_required"
    assert error["method"] == "internal"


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
    # `load_any`: a real agent (opencode) keeps its sessions across a process
    # restart, so the new process can replay this one — the bridge is the side
    # that lost its memory, not the agent.
    command, _log = fake(
        advertise_auth="internal", require_auth=True, load_any=True, record_calls=calls
    )
    async with running_bridge(tmp_path, command, auth_method="internal") as (bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await _create(harness, tmp_path)
        # The first prompt logs in (that is the only place a login starts).
        await _prompt_and_wait(harness, session["id"], "Say ok")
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


# ---------------------------------------------------------------------------
# No login from the handshake: `initialize` is passive and always fast
# ---------------------------------------------------------------------------


async def test_initialize_never_starts_a_login(tmp_path: Path, fake) -> None:
    """---[ regression: a login per handshake = one mail per poll ]---"""
    calls = tmp_path / "calls.txt"
    # authenticate would send the authUrl and then never answer (a human is
    # somewhere in a browser); the host's handshake_timeout is 60s.
    command, _log = fake(
        advertise_auth="internal", auth_url=True, auth_block=True, record_calls=calls
    )
    async with running_bridge(tmp_path, command, auth_method="internal", auth_timeout=60.0) as (
        bridge,
        harness,
    ):
        started = time.monotonic()
        result = await harness.result("initialize", {"protocol": 1})
        elapsed = time.monotonic() - started
        session = await _create(harness, tmp_path)

        assert elapsed < 2.0
        assert [item["id"] for item in result["auth_methods"]] == ["internal"]
        assert result["health"]["ready"] is True
        # initialize + sessions.create are passive: no `authenticate` at all.
        assert read_calls(calls).count("authenticate") == 0
        assert bridge._auth_task is None

        # The prompt is what starts the login; its URL still arrives, and the
        # login is still running in the background when the turn gives up.
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "hi"})
        events = await harness.wait_type("adapter.auth_required", start=start, timeout=5.0)
        payload = next(item for item in events if item["type"] == "adapter.auth_required")
        assert payload["data"]["url"].startswith("https://www.workbuddy.cn/login")
        assert read_calls(calls).count("authenticate") == 1
        task = bridge._auth_task
        assert task is not None and not task.done()

    # ... and shutdown cancels it instead of leaking it.
    assert bridge._auth_task is None


async def test_background_login_lets_the_prompt_run(tmp_path: Path, fake) -> None:
    """authUrl → 1s later success: initialize is fast, the turn still works."""
    calls = tmp_path / "calls.txt"
    command, _log = fake(
        advertise_auth="internal",
        require_auth=True,
        auth_url=True,
        auth_delay=1.0,
        record_calls=calls,
    )
    async with running_bridge(tmp_path, command, auth_method="internal") as (_bridge, harness):
        started = time.monotonic()
        await harness.result("initialize", {"protocol": 1})
        assert time.monotonic() - started < 2.0
        session = await _create(harness, tmp_path)
        events = await _prompt_and_wait(harness, session["id"], "Say ok")

    assert events[-1]["data"]["reason"] == "completed"
    assert read_calls(calls).count("authenticate") == 1


async def test_background_login_failure_surfaces_on_the_prompt(tmp_path: Path, fake) -> None:
    """A login that keeps failing: one extra attempt, then `auth_required`."""
    calls = tmp_path / "calls.txt"
    command, _log = fake(
        advertise_auth="internal", auth_fail=True, require_auth=True, record_calls=calls
    )
    async with running_bridge(tmp_path, command, auth_method="internal") as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await _create(harness, tmp_path)
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "Say ok"})
        await harness.wait_type("turn.finished", start=start, timeout=10.0)
        error = next(
            frame["params"]
            for frame in harness.sent[start:]
            if frame.get("method") == "event" and frame["params"]["type"] == "error"
        )

    assert error["data"]["code"] == "auth_required"
    assert error["data"]["method"] == "internal"
    assert error["data"]["available"] == ["internal"]
    # one background attempt + at most one retry attempt: never a loop
    assert read_calls(calls).count("authenticate") <= 2


async def test_prompt_reports_the_url_when_the_login_is_still_pending(tmp_path: Path, fake) -> None:
    """The turn waits a bounded time, then hands back the URL — login keeps running."""
    calls = tmp_path / "calls.txt"
    command, _log = fake(
        advertise_auth="internal",
        require_auth=True,
        auth_url=True,
        auth_block=True,
        record_calls=calls,
    )
    async with running_bridge(
        tmp_path,
        command,
        auth_method="internal",
        auth_timeout=60.0,
        auth_retry_wait=0.4,
    ) as (bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await _create(harness, tmp_path)
        started = time.monotonic()
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "Say ok"})
        await harness.wait_type("turn.finished", start=start, timeout=10.0)
        elapsed = time.monotonic() - started
        error = next(
            frame["params"]
            for frame in harness.sent[start:]
            if frame.get("method") == "event" and frame["params"]["type"] == "error"
        )
        # The pending login was NOT cancelled: finishing it in the browser is
        # enough for the next turn.
        assert bridge._auth_task is not None and not bridge._auth_task.done()

    assert elapsed < 5.0  # bounded by auth_retry_wait, not by auth_timeout
    assert error["data"]["code"] == "auth_required"
    assert error["data"]["auth_url"].startswith("https://www.workbuddy.cn/login")
    assert read_calls(calls).count("authenticate") == 1  # waiting ≠ re-login


# ---------------------------------------------------------------------------
# 11. a successful authenticate announces `adapter.auth_ok` exactly once
# ---------------------------------------------------------------------------


async def test_successful_authenticate_emits_auth_ok_once(tmp_path: Path, fake) -> None:
    command, _log = fake(advertise_auth="internal", auth_url=True)
    async with running_bridge(tmp_path, command, auth_method="internal") as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await _create(harness, tmp_path)
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "hi"})
        await harness.wait_type("adapter.auth_ok", start=start, timeout=5.0)
        # Give a wrong second emit a chance to land before counting.
        await asyncio.sleep(0.1)
        events = harness.events(start)

    ok = [event for event in events if event["type"] == "adapter.auth_ok"]
    assert len(ok) == 1
    assert ok[0]["data"]["method"] == "internal"
    # The userinfo blob the fake returns names the account.
    assert ok[0]["data"]["user"] == "fake-user"


# ---------------------------------------------------------------------------
# 12. sessions.create reacts to a rejection (WorkBuddy needs auth for session/new)
# ---------------------------------------------------------------------------


async def test_session_new_reacts_to_an_auth_rejection(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth="internal", fail_new=True, record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method="internal", auth_retry_wait=5.0) as (
        bridge,
        harness,
    ):
        await harness.result("initialize", {"protocol": 1})
        # Creating a session is not a poll: no login happens up front ...
        assert read_calls(calls).count("authenticate") == 0
        started = time.monotonic()
        with pytest.raises(AcpAuthRequired) as info:
            await bridge.create_session()
        elapsed = time.monotonic() - started
        # ... but the agent *asked* for credentials, so exactly one login runs and
        # the still-refused call reports auth_required instead of looping.
        assert read_calls(calls).count("authenticate") == 1

    assert elapsed < 2.0
    assert info.value.data["code"] == "auth_required"
    # Kept for compatibility with hosts that read the knob from `initialize`.
    assert DEFAULT_SESSION_NEW_AUTH_WAIT == 10.0


# ---------------------------------------------------------------------------
# 13. a turn still uses the long auth_retry_wait (regression: must not speed up)
# ---------------------------------------------------------------------------


async def test_session_prompt_still_waits_the_full_retry_budget(tmp_path: Path, fake) -> None:
    command, _log = fake(
        advertise_auth="internal",
        require_auth=True,
        auth_url=True,
        auth_block=True,
    )
    async with running_bridge(
        tmp_path,
        command,
        auth_method="internal",
        auth_timeout=60.0,
        auth_retry_wait=0.8,
        session_new_auth_wait=0.2,
    ) as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await _create(harness, tmp_path)
        started = time.monotonic()
        await _prompt_and_wait(harness, session["id"], "Say ok")
        elapsed = time.monotonic() - started

    assert elapsed >= 0.6  # bounded by auth_retry_wait, not by session_new_auth_wait
    assert elapsed < 5.0
