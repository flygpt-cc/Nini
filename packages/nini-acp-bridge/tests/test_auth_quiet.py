"""Quiet authentication: no login from passive calls, one attempt per cooldown.

Regression suite for the "the provider keeps mailing me '本次登录请求来自 CodeBuddy
CLI'" bug. Three properties are pinned here, each against the fake agent or a
stand-in child process:

1. **passive RPCs never log in** — ``initialize`` (capabilities),
   ``sessions.list`` / ``sessions.get`` / ``sessions.remote``, ``snapshot`` and
   ``messages.list`` all answer logged out; a login that a poll can trigger means
   a fresh agent process and a fresh provider notification for every poll;
2. **one attempt per 10 minutes per ``--acp-auth`` method**, across processes
   (``<state-dir>/auth-attempt.json``), and the prompt says *when* the last
   attempt was instead of silently trying again;
3. **the child never outlives the bridge**: SIGTERM its process group, SIGKILL
   after 3s, and reap the pid a crashed bridge left in ``child.pid``.
"""

from __future__ import annotations

import asyncio
import logging
import subprocess
import sys
import time
from pathlib import Path

import pytest
from acp_helpers import Harness, read_calls, running_bridge
from nini_acp_bridge.authstate import (
    DEFAULT_AUTH_COOLDOWN,
    auth_attempt_path,
    read_auth_attempt,
    record_auth_attempt,
)
from nini_acp_bridge.childproc import (
    kill_stale_child,
    process_alive,
    process_command,
    read_child_pid,
    write_child_pid,
)
from nini_acp_bridge.supervisor import AcpSupervisor
from nini_acp_bridge.transport import AcpTransport

pytestmark = pytest.mark.asyncio

STUB = Path(__file__).with_name("acp_child_stub.py")
"""A child that ignores stdin EOF and records SIGTERM / SIGINT."""

FAKE_ACP = "internal"
"""The ``--acp-auth`` method id every test configures (the fake advertises it)."""


def state_dir(tmp_path: Path) -> Path:
    return tmp_path / "state"


def stub_command(*extra: str, out: Path, info: Path | None = None) -> list[str]:
    command = [sys.executable, str(STUB), "--out", str(out)]
    if info is not None:
        command.extend(["--info", str(info)])
    command.extend(extra)
    command.append("--acp")
    return command


async def wait_until(predicate, *, timeout: float = 5.0) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while not predicate():
        if loop.time() > deadline:
            raise AssertionError("condition did not become true in time")
        await asyncio.sleep(0.02)


async def prompt_and_wait(harness: Harness, session_id: str, text: str) -> list[dict]:
    start = len(harness.sent)
    await harness.result("prompt", {"session": session_id, "text": text})
    return await harness.wait_type("turn.finished", start=start, timeout=10.0)


async def create_session(harness: Harness, tmp_path: Path) -> dict:
    return await harness.result("sessions.create", {"cwd": str(tmp_path)})


# ---------------------------------------------------------------------------
# 1. passive RPCs never start a login (even with --acp-auth configured)
# ---------------------------------------------------------------------------


async def test_passive_calls_never_start_a_login(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth=FAKE_ACP, own_sessions=1, record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method=FAKE_ACP) as (bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await create_session(harness, tmp_path)
        for _ in range(3):
            await harness.result("sessions.list", {"limit": 10})
        await harness.result("sessions.get", {"id": session["id"]})
        await harness.result("snapshot", {"session": session["id"]})
        await harness.result("messages.list", {"session": session["id"]})
        assert bridge._auth_task is None

    assert read_calls(calls).count("authenticate") == 0


# ---------------------------------------------------------------------------
# 2. a prompt is the one call that may start a login
# ---------------------------------------------------------------------------


async def test_prompt_starts_exactly_one_login(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth=FAKE_ACP, require_auth=True, record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method=FAKE_ACP) as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await create_session(harness, tmp_path)
        assert read_calls(calls).count("authenticate") == 0
        events = await prompt_and_wait(harness, session["id"], "Say ok")

    assert events[-1]["data"]["reason"] == "completed"
    assert read_calls(calls).count("authenticate") == 1


# ---------------------------------------------------------------------------
# 3. a second prompt in the same process does not log in again
# ---------------------------------------------------------------------------


async def test_second_prompt_does_not_repeat_the_login(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth=FAKE_ACP, require_auth=True, record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method=FAKE_ACP) as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await create_session(harness, tmp_path)
        await prompt_and_wait(harness, session["id"], "first")
        await prompt_and_wait(harness, session["id"], "second")

    assert read_calls(calls).count("authenticate") == 1


# ---------------------------------------------------------------------------
# 4. cooldown: a recent attempt means `auth_required`, not another login
# ---------------------------------------------------------------------------


async def test_prompt_reports_the_previous_attempt_during_cooldown(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth=FAKE_ACP, record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method=FAKE_ACP) as (bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await create_session(harness, tmp_path)
        # A previous bridge logged in 60s ago and died before the user answered.
        attempt = record_auth_attempt(
            state_dir(tmp_path), FAKE_ACP, now=time.time() - 60, url="https://login.example/x"
        )
        error = await harness.error("prompt", {"session": session["id"], "text": "hi"})
        assert bridge._auth_task is None

    data = error["data"]
    assert data["code"] == "auth_required"
    assert data["method"] == FAKE_ACP
    assert data["last_attempt"] == attempt.at
    assert data["auth_url"] == "https://login.example/x"
    assert 0 < data["retry_after"] <= DEFAULT_AUTH_COOLDOWN
    assert "deferred" in error["message"]
    sent = read_calls(calls)
    assert sent.count("authenticate") == 0
    assert "session/prompt" not in sent  # nothing reached the agent


# ---------------------------------------------------------------------------
# 5. ... but once the window has passed, the login is allowed again
# ---------------------------------------------------------------------------


async def test_prompt_logs_in_again_after_the_cooldown(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth=FAKE_ACP, require_auth=True, record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method=FAKE_ACP) as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await create_session(harness, tmp_path)
        record_auth_attempt(state_dir(tmp_path), FAKE_ACP, now=time.time() - 660)
        events = await prompt_and_wait(harness, session["id"], "Say ok")

    assert events[-1]["data"]["reason"] == "completed"
    assert read_calls(calls).count("authenticate") == 1


# ---------------------------------------------------------------------------
# 6. a successful login clears the record, so it never blocks a later turn
# ---------------------------------------------------------------------------


async def test_successful_login_clears_the_attempt_marker(tmp_path: Path, fake) -> None:
    command, _log = fake(advertise_auth=FAKE_ACP, require_auth=True)
    async with running_bridge(tmp_path, command, auth_method=FAKE_ACP) as (_bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        session = await create_session(harness, tmp_path)
        await prompt_and_wait(harness, session["id"], "Say ok")
        assert read_auth_attempt(state_dir(tmp_path)) is None

    assert not auth_attempt_path(state_dir(tmp_path)).exists()


# ---------------------------------------------------------------------------
# 7. exiting the bridge SIGTERMs the whole group (and SIGKILLs a stubborn one)
# ---------------------------------------------------------------------------


async def test_bridge_exit_sigterms_the_child_group(tmp_path: Path) -> None:
    out, info = tmp_path / "signals.txt", tmp_path / "child.json"
    transport = AcpTransport(stub_command("--grandchild", out=out, info=info), request_timeout=2.0)
    await transport.start()
    try:
        await wait_until(info.exists)
        payload = read_json(info)
        assert process_alive(payload["pid"])
        await transport.close()
    finally:
        await transport.close()

    lines = out.read_text(encoding="utf-8").split()
    assert "TERM" in lines  # the child saw SIGTERM ...
    assert not process_alive(payload["pid"])  # ... and is gone ...
    assert not process_alive(payload["grandchild"])  # ... together with its group.


async def test_sigkill_follows_a_sigterm_the_child_ignores(tmp_path: Path) -> None:
    out, info = tmp_path / "signals.txt", tmp_path / "child.json"
    transport = AcpTransport(
        stub_command("--ignore-term", out=out, info=info),
        request_timeout=2.0,
        close_grace=0.3,
    )
    await transport.start()
    pid = transport.pid
    assert pid is not None
    await wait_until(info.exists)  # the stub installed its signal handlers
    started = time.monotonic()
    await transport.close()
    elapsed = time.monotonic() - started

    assert "TERM" in out.read_text(encoding="utf-8").split()  # it was asked politely
    assert not process_alive(pid)  # and then killed
    assert elapsed >= 0.3  # the grace was really waited
    assert elapsed < 3.0


# ---------------------------------------------------------------------------
# 8. the next bridge reaps the orphan a crashed bridge left in `child.pid`
# ---------------------------------------------------------------------------


async def test_startup_reaps_the_recorded_child(tmp_path: Path) -> None:
    out, info = tmp_path / "signals.txt", tmp_path / "child.json"
    stub = subprocess.Popen(stub_command(out=out, info=info), start_new_session=True)
    try:
        await wait_until(info.exists)  # the stub installed its signal handlers
        write_child_pid(state_dir(tmp_path), stub.pid, " ".join(stub.args))
        assert read_child_pid(state_dir(tmp_path)).pid == stub.pid  # type: ignore[union-attr]
        killed = kill_stale_child(state_dir(tmp_path), " ".join(stub.args), grace=2.0)
        assert killed == stub.pid
        stub.wait(timeout=5)
    finally:
        if stub.poll() is None:
            stub.kill()

    assert "TERM" in out.read_text(encoding="utf-8").split()
    assert not process_alive(stub.pid)
    assert read_child_pid(state_dir(tmp_path)) is None


async def test_reap_matches_a_wrapper_that_exec_d_the_real_binary(tmp_path: Path) -> None:
    """The record holds the *observed* ps line: `workbuddy-cli.sh` → `codebuddy`."""
    out, info = tmp_path / "signals.txt", tmp_path / "child.json"
    stub = subprocess.Popen(stub_command(out=out, info=info), start_new_session=True)
    try:
        await wait_until(info.exists)
        observed = process_command(stub.pid)
        assert observed is not None
        write_child_pid(state_dir(tmp_path), stub.pid, observed)
        # The bridge is configured with a wrapper that exec'd this process.
        killed = kill_stale_child(state_dir(tmp_path), "workbuddy-cli.sh --acp", grace=2.0)
        assert killed == stub.pid
        stub.wait(timeout=5)
    finally:
        if stub.poll() is None:
            stub.kill()

    assert "TERM" in out.read_text(encoding="utf-8").split()


async def test_startup_leaves_a_foreign_pid_alone(tmp_path: Path) -> None:
    """A recycled pid must not make the bridge kill an innocent process."""
    out = tmp_path / "signals.txt"
    # A live process that is *not* an ACP agent, recorded as if it were one.
    other = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        write_child_pid(state_dir(tmp_path), other.pid, "codebuddy --acp")
        killed = kill_stale_child(state_dir(tmp_path), "codebuddy --acp", grace=2.0)
        assert killed is None
        assert other.poll() is None  # untouched
    finally:
        other.kill()
        other.wait(timeout=5)

    assert not out.exists()
    assert read_child_pid(state_dir(tmp_path)) is None  # the useless record is dropped


async def test_supervisor_reaps_before_it_spawns(tmp_path: Path, fake, monkeypatch) -> None:
    seen: list[tuple[str, str]] = []
    real = kill_stale_child

    def spy(state, expected=None, **kwargs):
        seen.append((str(state), expected or ""))
        return real(state, expected, **kwargs)

    monkeypatch.setattr("nini_acp_bridge.supervisor.kill_stale_child", spy)
    command, _log = fake("normal")
    supervisor = AcpSupervisor(
        command, request_timeout=2.0, state_dir=state_dir(tmp_path), backoff=(0.01,)
    )
    try:
        await supervisor.start()
        # `child.pid` now names the child that was just started ...
        record = read_child_pid(state_dir(tmp_path))
        assert record is not None and record.pid == supervisor.transport.pid  # type: ignore[union-attr]
    finally:
        await supervisor.close()

    assert seen and seen[0][1] == " ".join(command)
    # ... and a clean close leaves nothing behind for the next run to find.
    assert read_child_pid(state_dir(tmp_path)) is None


# ---------------------------------------------------------------------------
# 9. `sessions.remote` (list / probe) is passive too — regression
# ---------------------------------------------------------------------------


async def test_sessions_remote_never_starts_a_login(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.txt"
    command, _log = fake(advertise_auth=FAKE_ACP, own_sessions=2, record_calls=calls)
    async with running_bridge(tmp_path, command, auth_method=FAKE_ACP) as (bridge, harness):
        await harness.result("initialize", {"protocol": 1})
        page = await harness.result("sessions.remote", {"scope": "all"})
        assert page["items"]
        assert bridge._auth_task is None

    assert read_calls(calls).count("authenticate") == 0


# ---------------------------------------------------------------------------
# The cooldown is explained once, not once per request
# ---------------------------------------------------------------------------


async def test_cooldown_deferral_is_logged_once(tmp_path: Path, fake, caplog) -> None:
    command, _log = fake(advertise_auth=FAKE_ACP, record_calls=tmp_path / "calls.txt")
    with caplog.at_level(logging.INFO, logger="nini_acp_bridge.bridge"):
        async with running_bridge(tmp_path, command, auth_method=FAKE_ACP) as (_bridge, harness):
            await harness.result("initialize", {"protocol": 1})
            session = await create_session(harness, tmp_path)
            record_auth_attempt(state_dir(tmp_path), FAKE_ACP, now=time.time() - 60)
            for _ in range(4):
                await harness.error("prompt", {"session": session["id"], "text": "hi"})
            lines = [
                record.getMessage()
                for record in caplog.records
                if "auth deferred (cooldown)" in record.getMessage()
            ]

    assert len(lines) == 1


def read_json(path: Path) -> dict:
    import json

    return json.loads(path.read_text(encoding="utf-8"))
