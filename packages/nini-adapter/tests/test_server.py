"""`AdapterServer`: handshake, the 9 methods, error mapping, durable seq."""

from __future__ import annotations

import asyncio
import io
import json

import pytest
from helpers import FakeAgent, Harness
from nini_adapter import ADAPTER_PROTOCOL, AdapterServer
from nini_adapter.protocol import encode, request
from nini_adapter.seq import SeqStore
from nini_protocol import Session

pytestmark = pytest.mark.asyncio


async def test_initialize_reports_identity_and_capabilities(harness: Harness) -> None:
    result = await harness.result(
        "initialize",
        {
            "protocol": ADAPTER_PROTOCOL,
            "workspace": "/work",
            "client": {"name": "nini", "version": "0.1.0"},
        },
    )
    assert result["name"] == "fake-agent"
    assert result["version"] == "9.9.9"
    assert result["capabilities"] == {"tools": True, "pty": False, "resume": True}
    assert harness.agent.client == {"name": "nini", "version": "0.1.0"}


async def test_initialize_refuses_a_future_protocol(harness: Harness) -> None:
    error = await harness.error("initialize", {"protocol": 99})
    assert error["code"] == -32602
    assert error["data"]["supported"] == ADAPTER_PROTOCOL


class _MultiAgent(FakeAgent):
    """FakeAgent plus the ADR-0006 catalogue hook, so `agents.list` is callable."""

    async def agents_list(self):
        return {
            "items": [
                {"id": "alpha", "name": "Alpha", "default": True},
                {"id": "beta", "name": "Beta", "default": False},
            ],
            "default": "alpha",
        }


async def test_agents_list_is_an_optional_method(harness: Harness) -> None:
    """A stock single-agent adapter refuses `agents.list` and declares nothing."""
    error = await harness.error("agents.list", {})
    assert error["code"] == -32601
    info = await harness.result("initialize", {"protocol": ADAPTER_PROTOCOL})
    assert "agents.multi" not in info["capabilities"]


async def test_a_multi_agent_adapter_declares_and_answers_agents_list() -> None:
    agent = _MultiAgent()
    harness = Harness(agent)
    info = await harness.result("initialize", {"protocol": ADAPTER_PROTOCOL})
    assert info["capabilities"]["agents.multi"] is True
    catalogue = await harness.result("agents.list", {})
    assert catalogue["default"] == "alpha"
    assert [item["id"] for item in catalogue["items"]] == ["alpha", "beta"]


async def test_session_crud_roundtrip(harness: Harness) -> None:
    created = await harness.result("sessions.create", {"title": "Ship it", "model": "m1"})
    assert created["title"] == "Ship it" and created["status"] == "idle"
    session_id = created["id"]

    listing = await harness.result("sessions.list", {"limit": 5})
    assert [item["id"] for item in listing["items"]] == [session_id]

    fetched = await harness.result("sessions.get", {"id": session_id})
    assert fetched["id"] == session_id

    assert await harness.result("sessions.delete", {"id": session_id}) == {"ok": True}
    empty = await harness.result("sessions.list", {})
    assert empty["items"] == [] and empty["pinned"] == []

    missing = await harness.error("sessions.get", {"id": "ses_nope"})
    assert missing["code"] == -32010
    assert missing["data"]["code"] == "session_not_found"


async def test_prompt_streams_events_and_returns_message_id(harness: Harness) -> None:
    session_id = (await harness.result("sessions.create"))["id"]
    harness.sent.clear()
    result = await harness.result("prompt", {"session": session_id, "text": "hello"})
    assert result["message_id"].startswith("msg_")

    events = harness.events()
    assert [event["type"] for event in events] == ["message.created", "permission.requested"]
    assert [event["seq"] for event in events] == [1, 2]
    assert events[0]["session"] == session_id
    assert events[1]["data"]["request"]["tool"] == "remember"


async def test_messages_list_and_default_snapshot(harness: Harness) -> None:
    session_id = (await harness.result("sessions.create"))["id"]
    await harness.result("prompt", {"session": session_id, "text": "one"})
    await harness.result("prompt", {"session": session_id, "text": "two"})

    page = await harness.result("messages.list", {"session": session_id, "limit": 1})
    assert len(page["items"]) == 1
    assert page["items"][0]["parts"][0]["text"] == "two"

    snapshot = await harness.result("snapshot", {"session": session_id})
    assert snapshot["session"]["id"] == session_id
    assert [message["parts"][0]["text"] for message in snapshot["messages"]] == ["one", "two"]
    assert snapshot["last_seq"] >= 1


async def test_abort_and_permissions_resolve(harness: Harness) -> None:
    session_id = (await harness.result("sessions.create"))["id"]
    await harness.result("prompt", {"session": session_id, "text": "go"})

    resolved = await harness.result(
        "permissions.resolve",
        {"request_id": "perm_1", "decision": "allow", "scope": "turn", "by": "web"},
    )
    assert resolved["ok"] is True
    assert harness.agent.decisions["perm_1"] == {
        "decision": "allow",
        "by": "web",
        "scope": "turn",
        "tool": None,
    }

    unknown = await harness.error(
        "permissions.resolve", {"request_id": "perm_nope", "decision": "allow"}
    )
    assert unknown["code"] == -32010

    aborted = await harness.result("abort", {"session": session_id})
    assert aborted == {"ok": True, "aborted": False}


async def test_session_busy_is_reported_as_minus_32011(harness: Harness) -> None:
    session_id = (await harness.result("sessions.create"))["id"]
    harness.agent.busy.add(session_id)
    error = await harness.error("prompt", {"session": session_id, "text": "again"})
    assert error["code"] == -32011
    assert error["data"]["code"] == "session_busy"


async def test_unknown_method_and_bad_params(harness: Harness) -> None:
    assert (await harness.error("sessions.explode"))["code"] == -32601
    assert (await harness.error("sessions.get", {}))["code"] == -32602
    bad_decision = await harness.error(
        "permissions.resolve", {"request_id": "p", "decision": "maybe"}
    )
    assert bad_decision["code"] == -32602


class _HistoryAgent(FakeAgent):
    """FakeAgent plus the agent-history hooks, so both optional bits are declared."""

    async def remote_sessions(self, limit: int = 50, *, before: str | None = None):
        """A pre-``cwd`` hook on purpose: the base class filters the page itself."""
        rows = [
            {
                "id": "ses_own_3",
                "title": "own 3",
                "cwd": "/tmp/agent-history/sub",
                "updated_at": "2026-12-03T00:00:00.000Z",
                "messages": 3,
            },
            {
                "id": "ses_own_2",
                "title": "own 2",
                "cwd": "/tmp/agent-history",
                "updated_at": "2026-12-02T00:00:00.000Z",
                "messages": 2,
            },
            {
                "id": "ses_own_1",
                "title": "own 1",
                "cwd": "/tmp/other",
                "updated_at": "2026-12-01T00:00:00.000Z",
                "messages": 1,
            },
            {
                "id": "ses_own_4",
                "title": "cwd-less",
                "updated_at": "2026-11-30T00:00:00.000Z",
                "messages": 0,
            },
        ]
        return {"items": rows[:limit], "has_more": len(rows) > limit, "next_before": None}

    async def adopt_session(
        self, session_id: str, *, title: str | None = None, cwd: str | None = None
    ):
        already = session_id in self.sessions
        if already:
            return self.sessions[session_id], True
        session = Session(id=session_id, title=title or "adopted", cwd=cwd)
        self.sessions[session.id] = session
        self.messages[session.id] = []
        return session, False


async def test_history_extensions_are_optional_and_capability_gated() -> None:
    agent = _HistoryAgent()
    harness = Harness(agent)
    info = await harness.result("initialize", {"protocol": ADAPTER_PROTOCOL})
    assert info["capabilities"]["sessions.remote"] is True
    assert info["capabilities"]["sessions.adopt"] is True

    listed = await harness.result("sessions.remote", {"limit": 2})
    assert [item["id"] for item in listed["items"]] == ["ses_own_3", "ses_own_2"]
    assert listed["has_more"] is True
    assert listed["next_before"] is None
    assert listed["items"][0]["messages"] == 3

    adopted = await harness.result("sessions.adopt", {"id": "ses_own_9", "title": "mine"})
    assert adopted["already"] is False
    assert adopted["session"]["id"] == "ses_own_9"
    assert adopted["session"]["title"] == "mine"
    again = await harness.result("sessions.adopt", {"id": "ses_own_9"})
    assert again["already"] is True
    assert again["session"]["title"] == "mine"


async def test_a_stock_adapter_answers_minus_32601_and_declares_nothing(
    harness: Harness,
) -> None:
    for method in ("sessions.remote", "sessions.adopt"):
        assert (await harness.error(method, {"id": "ses_x"}))["code"] == -32601
    info = await harness.result("initialize", {"protocol": ADAPTER_PROTOCOL})
    assert "sessions.remote" not in info["capabilities"]
    assert "sessions.adopt" not in info["capabilities"]


async def test_history_remote_rejects_a_non_string_cursor() -> None:
    harness = Harness(_HistoryAgent())
    error = await harness.error("sessions.remote", {"before": 7})
    assert error["code"] == -32602


class _CwdHistoryAgent(_HistoryAgent):
    """The same rows, but the hook accepts ``cwd`` and records every call."""

    def __init__(self) -> None:
        super().__init__()
        self.cwd_calls: list[str | None] = []

    async def remote_sessions(
        self, limit: int = 50, *, before: str | None = None, cwd: str | None = None
    ):
        self.cwd_calls.append(cwd)
        return await super().remote_sessions(limit, before=before)


async def test_history_remote_scopes_to_a_cwd_and_drops_rows_without_one() -> None:
    # Legacy hook (no `cwd` kwarg): the base class applies the scope itself.
    harness = Harness(_HistoryAgent())
    scoped = await harness.result("sessions.remote", {"cwd": "/tmp/agent-history"})
    assert [item["id"] for item in scoped["items"]] == ["ses_own_3", "ses_own_2"]
    # /tmp/other and the cwd-less row are not "in the workspace".
    unfiltered = await harness.result("sessions.remote", {})
    assert [item["id"] for item in unfiltered["items"]] == [
        "ses_own_3",
        "ses_own_2",
        "ses_own_1",
        "ses_own_4",
    ]


async def test_history_remote_passes_cwd_to_a_hook_that_accepts_it() -> None:
    agent = _CwdHistoryAgent()
    harness = Harness(agent)
    scoped = await harness.result("sessions.remote", {"cwd": "/tmp/agent-history", "limit": 10})
    assert agent.cwd_calls == ["/tmp/agent-history"]
    # The hook ignored the scope on purpose (it returned every row); the base
    # class still filters, so a sloppy agent cannot leak another project.
    assert [item["id"] for item in scoped["items"]] == ["ses_own_3", "ses_own_2"]

    await harness.result("sessions.remote", {"limit": 10})
    assert agent.cwd_calls == ["/tmp/agent-history", None]


async def test_history_remote_rejects_a_non_string_cwd() -> None:
    harness = Harness(_CwdHistoryAgent())
    assert (await harness.error("sessions.remote", {"cwd": 7}))["code"] == -32602


class _SwitchHistoryAgent(_HistoryAgent):
    """Accepts ``include_subagents`` too, and records what reached the hook."""

    def __init__(self) -> None:
        super().__init__()
        self.subagent_calls: list[bool] = []

    async def remote_sessions(
        self,
        limit: int = 50,
        *,
        before: str | None = None,
        cwd: str | None = None,
        include_subagents: bool = False,
    ):
        self.subagent_calls.append(include_subagents)
        return await super().remote_sessions(limit, before=before)


async def test_history_remote_forwards_include_subagents_only_when_asked() -> None:
    agent = _SwitchHistoryAgent()
    harness = Harness(agent)
    await harness.result("sessions.remote", {"limit": 10})
    await harness.result("sessions.remote", {"limit": 10, "include_subagents": True})
    assert agent.subagent_calls == [False, True]

    # A hook that predates the switch never sees it (and never gets a TypeError).
    legacy = Harness(_HistoryAgent())
    listed = await legacy.result("sessions.remote", {"limit": 10, "include_subagents": True})
    assert [item["id"] for item in listed["items"]][0] == "ses_own_3"

    assert (await harness.error("sessions.remote", {"include_subagents": "yes"}))["code"] == -32602


async def test_history_adopt_requires_an_id() -> None:
    harness = Harness(_HistoryAgent())
    assert (await harness.error("sessions.adopt", {"title": "no id"}))["code"] == -32602


async def test_agent_crash_becomes_adapter_failed_not_a_dead_socket(harness: Harness) -> None:
    harness.agent.fail_with = RuntimeError("boom")
    error = await harness.error("sessions.list")
    assert error["code"] == -32012
    assert "boom" in error["message"]


async def test_seq_survives_a_restart(tmp_path) -> None:
    seq_path = tmp_path / "seq.json"
    first = FakeAgent(seq_path=str(seq_path))
    await first.emit("session.created", "s1", {})
    await first.emit("session.created", "s1", {})
    assert first.seq == 2

    second = FakeAgent(seq_path=str(seq_path))
    assert second.seq == 2  # resumed, not reset
    assert await second.emit("session.created", "s1", {}) == 3
    assert SeqStore(seq_path).current == 3


async def test_run_stdio_is_newline_framed_and_stops_on_eof() -> None:
    agent = FakeAgent()
    stdin = io.BytesIO(
        encode(request(1, "initialize", {"protocol": ADAPTER_PROTOCOL}))
        + encode(request(2, "sessions.list", {}))
        + encode(request(3, "shutdown"))
    )
    stdout = io.BytesIO()
    await agent.run_stdio(stdin=stdin, stdout=stdout)

    lines = [line for line in stdout.getvalue().split(b"\n") if line]
    assert len(lines) == 3
    frames = [json.loads(line) for line in lines]
    assert [frame["id"] for frame in frames] == [1, 2, 3]
    assert frames[0]["result"]["name"] == "fake-agent"
    assert frames[2]["result"] == {"ok": True}


async def test_events_emitted_before_the_transport_are_flushed() -> None:
    agent = FakeAgent()
    await agent.emit("server.hello", None, {"name": "fake"})
    harness = Harness(agent)  # attach flushes the backlog
    assert await agent.emit("server.heartbeat", None, {"uptime_s": 1}) == 2
    for _ in range(3):
        await asyncio.sleep(0)
    events = harness.events()
    assert [event["type"] for event in events] == ["server.hello", "server.heartbeat"]
    assert [event["seq"] for event in events] == [1, 2]


@pytest.mark.asyncio(loop_scope="function")
async def test_adapter_server_is_abstract_for_the_eight_hooks() -> None:
    with pytest.raises(TypeError):
        AdapterServer()  # type: ignore[abstract]


class _ScopeHistoryAgent(_HistoryAgent):
    """Accepts ``scope`` too, and records what reached the hook."""

    def __init__(self) -> None:
        super().__init__()
        self.scope_calls: list[str] = []

    async def remote_sessions(
        self,
        limit: int = 50,
        *,
        before: str | None = None,
        cwd: str | None = None,
        scope: str = "workspace",
    ):
        self.scope_calls.append(scope)
        return await super().remote_sessions(limit, before=before)


async def test_history_remote_forwards_scope_only_when_the_hook_declares_it() -> None:
    agent = _ScopeHistoryAgent()
    harness = Harness(agent)
    await harness.result("sessions.remote", {"limit": 10})
    await harness.result("sessions.remote", {"limit": 10, "scope": "all"})
    # Case/whitespace are forgiven; the default is `workspace`, not an error.
    await harness.result("sessions.remote", {"limit": 10, "scope": " All "})
    assert agent.scope_calls == ["workspace", "all", "all"]

    # A hook that predates `scope` never sees it — and is never re-filtered:
    # a caller asking for "all" must not get the defensive cwd net applied.
    legacy = Harness(_HistoryAgent())
    listed = await legacy.result(
        "sessions.remote", {"limit": 10, "scope": "all", "cwd": "/tmp/agent-history"}
    )
    assert [item["id"] for item in listed["items"]] == [
        "ses_own_3",
        "ses_own_2",
        "ses_own_1",
        "ses_own_4",
    ]

    for bad in ("everything", 7, ["all"]):
        error = await harness.error("sessions.remote", {"scope": bad})
        assert error["code"] == -32602, bad
