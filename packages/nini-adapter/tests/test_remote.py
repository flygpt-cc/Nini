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

SUBAGENT_ADAPTER = r"""
import asyncio, sys
from datetime import UTC, datetime

from nini_adapter import AdapterServer
from nini_protocol import Session

PINNED_AT = datetime(2026, 12, 3, 5, 0, 0, tzinfo=UTC)


class Sub(AdapterServer):
    def __init__(self):
        super().__init__(name="sub-agent", version="1.2.3")
        self.rows = {
            "ses_p": Session(id="ses_p", title="parent", status="running"),
            "ses_c": Session(id="ses_c", title="child", parent_id="ses_p",
                             kind="subagent", label="explore"),
        }
        self.pinned = []

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        rows = list(self.rows.values())
        if parent_id is not None:
            rows = [row for row in rows if row.parent_id == parent_id]
        elif not include_all:
            rows = [row for row in rows if not row.parent_id]
        return rows[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        raise NotImplementedError("create is not exercised here")

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return "msg_1"

    async def abort(self, session_id):
        return False

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"decision": decision}

    async def subagent_summaries(self, parent_ids):
        if "ses_p" not in parent_ids:
            return {}
        return {"ses_p": {"total": 1, "running": 0, "descendants": 1, "children": [
            {"id": "ses_c", "label": "explore", "status": "idle", "started_at": None,
             "finished_at": None, "tool_calls": 2, "tokens": 7, "cost": None}]}}

    async def list_pinned_sessions(self, limit=50):
        return [self.rows[sid] for sid in self.pinned[:limit]]

    async def set_pin(self, session_id, *, pinned=True):
        row = self.rows[session_id]
        row.pinned_at = PINNED_AT if pinned else None
        if pinned and session_id not in self.pinned:
            self.pinned.insert(0, session_id)
        elif not pinned and session_id in self.pinned:
            self.pinned.remove(session_id)
        return row

    async def rename_session(self, session_id, title):
        row = self.rows[session_id]
        row.title = title  # updated_at deliberately untouched (§35)
        return row


asyncio.run(Sub().run_stdio())
"""

MULTI_ADAPTER = r"""
import asyncio

from nini_adapter import AdapterServer
from nini_protocol import Session


class Multi(AdapterServer):
    def __init__(self):
        super().__init__(name="multi-agent", version="1.0.0")
        self.rows = {}

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return []

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id="ses_multi", title=title or "multi")
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "msg_1"}

    async def abort(self, session_id):
        return False

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"decision": decision}

    async def agents_list(self):
        return {
            "items": [
                {"id": "alpha", "name": "Alpha", "transport": "stdio",
                 "default": True, "running": True, "pid": 1},
                {"id": "beta", "name": "Beta", "transport": "stdio",
                 "default": False, "running": False, "pid": None},
            ],
            "default": "alpha",
        }


asyncio.run(Multi().run_stdio())
"""


HISTORY_ADAPTER = r"""
import asyncio

from nini_adapter import AdapterServer
from nini_protocol import Session


class History(AdapterServer):
    def __init__(self):
        super().__init__(name="history-agent", version="2.0.0")
        self.own = {
            "ses_own_2": "second chat",
            "ses_own_1": "first chat",
        }
        self.rows = {}

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id="ses_new", title=title or "new")
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "msg_1"}

    async def abort(self, session_id):
        return False

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"decision": decision}

    async def remote_sessions(self, limit=50, *, before=None):
        rows = [
            {"id": sid, "title": title, "cwd": "/tmp/own",
             "updated_at": f"2026-12-0{index + 1}T00:00:00.000Z", "messages": index + 1}
            for index, (sid, title) in enumerate(self.own.items())
        ]
        return {"items": rows[:limit], "has_more": len(rows) > limit, "next_before": None}

    async def adopt_session(self, session_id, *, title=None, cwd=None):
        already = session_id in self.rows
        if already:
            return self.rows[session_id], True
        row = Session(id=session_id, title=title or self.own.get(session_id, "adopted"), cwd=cwd)
        self.rows[row.id] = row
        return row, False


asyncio.run(History().run_stdio())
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


async def test_events_are_forwarded_with_fresh_wire_seq(echo_command: list[str], tmp_path) -> None:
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


async def test_subagents_and_pins_round_trip_through_the_proxy() -> None:
    """§33/§32 over the real wire: the daemon sees the same session shape as REST."""
    spec = AdapterSpec(command=[sys.executable, "-c", SUBAGENT_ADAPTER], restart=False)
    proxy = RemoteRuntime(spec)
    await proxy.start()
    try:
        assert proxy.capabilities.get("sessions.subagents") is True
        assert proxy.capabilities.get("sessions.pin") is True
        assert proxy.capabilities.get("sessions.rename") is True
        # `/api/info` probes these attributes to decide what to advertise.
        assert hasattr(proxy, "subagent_summaries")
        assert hasattr(proxy, "pin_session")
        assert hasattr(proxy, "rename_session")

        sessions = await proxy.list_sessions()
        assert [session.id for session in sessions] == ["ses_p"]
        assert sessions[0].model_dump(mode="json")["subagent_summary"]["total"] == 1

        # The service asks for the page it just read: a cache hit, no extra RPC.
        summaries = await proxy.subagent_summaries(["ses_p", "ses_c"])
        assert list(summaries) == ["ses_p"]
        assert summaries["ses_p"]["children"][0]["label"] == "explore"

        fetched = await proxy.get_session("ses_p")
        assert fetched.subagent_summary is not None
        assert fetched.subagent_summary.descendants == 1

        # `/api/sessions/{id}/children` probes this one (contract §33.2).
        single = await proxy.subagent_summary("ses_p")
        assert single["total"] == 1 and single["children"][0]["id"] == "ses_c"
        assert (await proxy.subagent_summary("ses_c"))["total"] == 0

        pinned = await proxy.pin_session("ses_c", pinned=True)
        assert pinned.pinned_at is not None
        assert [session.id for session in await proxy.list_pinned_sessions()] == ["ses_c"]
        await proxy.pin_session("ses_c", pinned=False)
        assert await proxy.list_pinned_sessions() == []

        # §35: rename round-trips through the proxy; the agent keeps updated_at.
        before = await proxy.get_session("ses_p")
        renamed = await proxy.rename_session("ses_p", "renamed parent")
        assert renamed.title == "renamed parent"
        assert renamed.updated_at == before.updated_at
        assert (await proxy.get_session("ses_p")).title == "renamed parent"
    finally:
        await proxy.stop()


async def test_an_old_agent_does_not_advertise_the_optional_reads(
    runtime: RemoteRuntime,
) -> None:
    """A pre-§32/§33 agent keeps working: no capability, no summaries, no crash."""
    assert "sessions.subagents" not in runtime.capabilities
    assert "agents.multi" not in runtime.capabilities
    assert not hasattr(runtime, "subagent_summaries")
    assert not hasattr(runtime, "subagent_summary")
    assert not hasattr(runtime, "pin_session")
    # ADR-0006: no `agents.list` => no `agents()`; the host treats it as one agent.
    assert getattr(runtime, "agents", None) is None
    # Agent history: no `sessions.remote`/`adopt` => neither method is bound.
    assert getattr(runtime, "remote_sessions", None) is None
    assert getattr(runtime, "adopt_session", None) is None
    assert await runtime.list_pinned_sessions() == []


async def test_agent_history_round_trips_through_the_proxy() -> None:
    """`sessions.remote` / `sessions.adopt` over the real wire (additive §25)."""
    spec = AdapterSpec(command=[sys.executable, "-c", HISTORY_ADAPTER], restart=False)
    proxy = RemoteRuntime(spec)
    await proxy.start()
    try:
        assert proxy.capabilities.get("sessions.remote") is True
        assert proxy.capabilities.get("sessions.adopt") is True
        assert callable(getattr(proxy, "remote_sessions", None))
        assert callable(getattr(proxy, "adopt_session", None))

        page = await proxy.remote_sessions(limit=1)
        assert [item["id"] for item in page["items"]] == ["ses_own_2"]
        assert page["has_more"] is True
        assert page["items"][0]["messages"] == 1

        session, already = await proxy.adopt_session("ses_own_2", title="imported")
        assert already is False
        assert session.id == "ses_own_2"
        assert session.title == "imported"

        again, already_again = await proxy.adopt_session("ses_own_2")
        assert already_again is True
        assert again.title == "imported"

        # Remote rows are not Nini sessions: only the adopted one entered the
        # local session cache (the proxy never caches un-adopted history rows).
        assert [row.id for row in await proxy.list_sessions()] == ["ses_own_2"]
    finally:
        await proxy.stop()


async def test_agents_list_is_exposed_only_when_the_adapter_declares_it() -> None:
    """A multi-agent adapter's catalogue travels over the same proxy (§25 + ADR-0006)."""
    spec = AdapterSpec(command=[sys.executable, "-c", MULTI_ADAPTER], restart=False)
    proxy = RemoteRuntime(spec)
    await proxy.start()
    try:
        assert proxy.capabilities.get("agents.multi") is True
        assert callable(getattr(proxy, "agents", None))
        catalogue = await proxy.agents()
        assert catalogue["default"] == "alpha"
        assert [item["id"] for item in catalogue["items"]] == ["alpha", "beta"]
    finally:
        await proxy.stop()


async def test_remote_prompt_forwards_delivery_only_when_declared() -> None:
    """§36: the handshake decides; a silent adapter gets DeliveryUnsupported."""

    import pytest
    from nini_adapter.errors import DeliveryUnsupported
    from nini_adapter.remote import RemoteRuntime

    sent: list[dict] = []

    def make(capabilities: dict) -> RemoteRuntime:
        runtime = RemoteRuntime(AdapterSpec(command=["true"]), capabilities=capabilities)

        async def fake_rpc(method: str, params: dict) -> dict:
            sent.append({"method": method, "params": params})
            return {"message_id": "msg_1"}

        runtime._rpc = fake_rpc  # type: ignore[method-assign]
        return runtime

    silent = make({"tools": True})
    assert silent.delivery_supported is False
    with pytest.raises(DeliveryUnsupported):
        await silent.prompt("ses_1", "hi", delivery="steer")

    declaring = make({"tools": True, "prompt.delivery": True, "prompt.queue": True})
    assert declaring.delivery_supported is True
    await declaring.prompt("ses_1", "hi", delivery="steer")
    assert sent[-1]["params"]["delivery"] == "steer"
