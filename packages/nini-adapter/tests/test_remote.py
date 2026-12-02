"""`RemoteRuntime`: handshake, proxying, event bridge, restart and error mapping."""

from __future__ import annotations

import asyncio
import os
import signal
import sys
from collections.abc import AsyncIterator

import pytest
import pytest_asyncio
from nini_adapter import (
    AdapterSessionBusy,
    AdapterSpec,
    AdapterTimeout,
    RemoteRuntime,
)
from nini_adapter.remote import probe

pytestmark = pytest.mark.asyncio

SILENT_ADAPTER = r"""
import json, sys
HELLO = {"name": "silent", "version": "0.0.1",
         "capabilities": {"tools": False, "pty": True}}
for line in sys.stdin:
    frame = json.loads(line)
    if frame.get("method") == "initialize":
        answer = {"jsonrpc": "2.0", "id": frame["id"], "result": HELLO}
        print(json.dumps(answer), flush=True)
"""


async def wait_for(runtime: RemoteRuntime, type_: str, timeout: float = 10.0) -> dict:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        for event in await runtime.replay(0):
            if event["type"] == type_:
                return event
        await asyncio.sleep(0.02)
    raise AssertionError(f"no {type_} event; got {[e['type'] for e in await runtime.replay(0)]}")


async def wait_until(predicate, timeout: float = 10.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.02)
    raise AssertionError("condition never became true")


@pytest_asyncio.fixture
async def runtime(echo_command: list[str]) -> AsyncIterator[RemoteRuntime]:
    spec = AdapterSpec(command=echo_command, restart_backoff=(0.05, 0.1))
    proxy = RemoteRuntime(spec, workspace="/tmp")
    await proxy.start()
    try:
        yield proxy
    finally:
        await proxy.stop()


async def test_handshake_exposes_identity_and_capabilities(runtime: RemoteRuntime) -> None:
    assert runtime.name == "echo-agent"
    assert runtime.agent_version == "0.1.0"
    assert runtime.capabilities == {"tools": True, "pty": False, "resume": True}
    assert runtime.supports_pty is False
    assert runtime.connected is True
    assert runtime.info()["model_source"] == "adapter"


async def test_all_nine_methods_through_one_runtime(runtime: RemoteRuntime) -> None:
    sessions = await runtime.list_sessions()
    assert {session.title for session in sessions} == {"Morning notes", "Ship checklist"}

    created = await runtime.create_session(title="Adapter smoke", cwd="/tmp", model="echo-1")
    assert created.title == "Adapter smoke" and created.status == "idle"

    fetched = await runtime.get_session(created.id)
    assert fetched.id == created.id

    message_id = await runtime.prompt(created.id, "hello adapter")
    assert message_id.startswith("msg_")

    permission = await wait_for(runtime, "permission.requested")
    request_id = permission["data"]["request"]["id"]
    resolved = await runtime.resolve_permission(request_id, "allow", by="web", scope="session")
    assert resolved and resolved["decision"] == "allow" and resolved["by"] == "web"

    await wait_for(runtime, "message.completed")
    messages = await runtime.list_messages(created.id)
    assert [message.role for message in messages] == ["user", "assistant"]
    assert all(message.parts for message in messages), "REST reads must carry parts"

    snapshot = await runtime.snapshot(created.id)
    assert snapshot["session"].id == created.id
    assert len(snapshot["messages"]) == 2
    assert snapshot["last_seq"] >= 1

    assert await runtime.abort(created.id) in {True, False}
    await runtime.delete_session(created.id)
    with pytest.raises(KeyError):
        await runtime.get_session(created.id)


async def test_unknown_session_maps_to_lookup_error(runtime: RemoteRuntime) -> None:
    with pytest.raises(KeyError):
        await runtime.get_session("ses_missing")
    with pytest.raises(KeyError):
        await runtime.list_messages("ses_missing")


async def test_bad_params_surface_as_value_error(runtime: RemoteRuntime) -> None:
    with pytest.raises(ValueError):
        await runtime.resolve_permission("perm_x", "maybe")


async def test_session_busy_is_typed(runtime: RemoteRuntime) -> None:
    await runtime.prompt("ses_echo_0", "first")
    with pytest.raises(AdapterSessionBusy):
        await runtime.prompt("ses_echo_0", "second")
    await runtime.abort("ses_echo_0")


async def test_events_are_forwarded_with_fresh_wire_seq(
    echo_command: list[str], tmp_path
) -> None:
    """Two counters: the adapter resumes at 501, the host's wire log starts at 1."""
    state = tmp_path / "echo-state"
    state.mkdir(parents=True, exist_ok=True)
    (state / "seq.json").write_text('{"seq": 500}', encoding="utf-8")

    spec = AdapterSpec(command=echo_command, restart_backoff=(0.05, 0.1))
    proxy = RemoteRuntime(spec, workspace="/tmp")
    await proxy.start()
    try:
        await proxy.prompt("ses_echo_0", "numbering")
        first = await wait_for(proxy, "message.created")
        assert first["seq"] == 1
        events = await proxy.replay(0)
        assert [event["seq"] for event in events] == list(range(1, len(events) + 1))
        assert proxy._last_adapter_seq >= 501
        await proxy.abort("ses_echo_0")
    finally:
        await proxy.stop()


async def test_crash_restarts_and_realigns_sessions(runtime: RemoteRuntime) -> None:
    await runtime.prompt("ses_echo_1", "will die mid-turn")
    await wait_for(runtime, "session.updated")
    pid = runtime.pid
    assert pid is not None
    os.kill(pid, signal.SIGKILL)

    await wait_until(lambda: runtime.restarts >= 1 and runtime.connected, timeout=15)
    sessions = await runtime.list_sessions()
    assert len(sessions) == 2
    healed = [
        event
        for event in await runtime.replay(0)
        if event["type"] == "session.updated"
        and event["session"] == "ses_echo_1"
        and event["data"].get("session", {}).get("status") == "idle"
    ]
    assert healed, "a turn that died with the process must be reported as idle"


async def test_request_timeout_raises_adapter_timeout(tmp_path) -> None:
    spec = AdapterSpec(
        command=[sys.executable, "-c", SILENT_ADAPTER],
        request_timeout=0.4,
        restart=False,
    )
    proxy = RemoteRuntime(spec)
    await proxy.start()
    try:
        assert proxy.name == "silent"
        assert proxy.supports_pty is True  # pty=true means the *agent* owns a shell
        with pytest.raises(AdapterTimeout):
            await proxy.list_sessions()
    finally:
        await proxy.stop()


async def test_probe_hands_back_the_agent_without_touching_the_spec(
    echo_command: list[str],
) -> None:
    spec = AdapterSpec(command=echo_command, restart_backoff=(0.05, 0.1))
    info = await probe(spec, workspace="/tmp")
    assert info["name"] == "echo-agent"
    assert info["capabilities"]["pty"] is False
    # The probe is a one-shot handshake; the live runtime keeps its restart policy.
    assert spec.restart is True


async def test_start_fails_loudly_when_the_command_does_not_exist() -> None:
    spec = AdapterSpec(command=["/nonexistent/agent", "--nini-adapter"], restart=False)
    proxy = RemoteRuntime(spec)
    with pytest.raises(Exception) as failure:
        await proxy.start()
    assert "cannot start adapter" in str(failure.value)
    await proxy.stop()


async def test_prompt_forwards_idempotency_key(runtime: RemoteRuntime) -> None:
    first = await runtime.prompt("ses_echo_1", "same prompt", client_request_id="req-1")
    second = await runtime.prompt("ses_echo_1", "same prompt", client_request_id="req-1")
    assert first == second
    await runtime.abort("ses_echo_1")
