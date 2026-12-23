"""T1376 — optional ``sessions.jobs`` adapter capability.

An agent that owns background jobs (opencode's ``job`` table) exposes them
through one optional RPC pair and one handshake bit:

* stock adapters keep ``sessions.jobs`` off their handshake and answer both
  RPCs with ``-32601``;
* an adapter that overrides ``list_session_jobs`` **and** ``cancel_session_job``
  declares the bit;
* ``RemoteRuntime`` binds both public hooks only when the bit was declared and
  refuses forced private calls with the typed 501 ``session_jobs_unsupported``;
* ``AgentRouter`` recognises a connected agent that declared the bit, routes
  the session read to the owning agent and remembers each job's owner so the
  argument-less cancel reaches the same agent; a parent's §33 children are bound
  to the same agent so ``/abort`` and ``/snapshot`` on a child resolve.
"""

from __future__ import annotations

from typing import Any

import pytest
from helpers import FakeAgent, Harness
from nini_adapter import ADAPTER_PROTOCOL, protocol
from nini_adapter.config import AgentSpec
from nini_adapter.errors import SessionJobsUnsupported
from nini_adapter.registry import AgentRegistry
from nini_adapter.remote import RemoteRuntime
from nini_adapter.router import AgentRouter, SessionBindings

pytestmark = pytest.mark.asyncio


def _rows() -> list[dict[str, Any]]:
    return [
        {
            "job_id": "job_shell",
            "id": "job_shell",
            "session": "ses_1",
            "command": "pnpm test --watch",
            "status": "running",
            "started_at": "2026-12-23T10:00:00.000Z",
            "exit_code": None,
        }
    ]


class _JobsAgent(FakeAgent):
    def __init__(self) -> None:
        super().__init__()
        self.list_calls: list[str] = []
        self.cancel_calls: list[str] = []

    async def list_session_jobs(self, session_id: str) -> list[dict[str, Any]]:
        self.list_calls.append(session_id)
        return _rows()

    async def cancel_session_job(self, job_id: str) -> dict[str, Any]:
        self.cancel_calls.append(job_id)
        return {"ok": True, "job_id": job_id, "status": "cancelled"}


async def test_stock_adapter_keeps_sessions_jobs_off() -> None:
    harness = Harness(FakeAgent())
    info = await harness.result("initialize", {"protocol": ADAPTER_PROTOCOL})
    assert "sessions.jobs" not in info["capabilities"]
    assert (await harness.error("sessions.jobs.list", {"session": "ses_1"}))["code"] == -32601
    assert (await harness.error("sessions.jobs.cancel", {"id": "job_1"}))["code"] == -32601
    assert len(protocol.METHODS) == 9
    assert "sessions.jobs.list" in protocol.OPTIONAL_METHODS
    assert "sessions.jobs.cancel" in protocol.OPTIONAL_METHODS


async def test_jobs_rpc_declares_and_round_trips() -> None:
    agent = _JobsAgent()
    harness = Harness(agent)
    info = await harness.result("initialize", {"protocol": ADAPTER_PROTOCOL})
    assert info["capabilities"]["sessions.jobs"] is True

    page = await harness.result("sessions.jobs.list", {"session": "ses_1"})
    assert agent.list_calls == ["ses_1"]
    assert [row["job_id"] for row in page["items"]] == ["job_shell"]

    cancelled = await harness.result("sessions.jobs.cancel", {"id": "job_shell"})
    assert agent.cancel_calls == ["job_shell"]
    assert cancelled == {"ok": True, "job_id": "job_shell", "status": "cancelled"}


@pytest.mark.parametrize(
    "params",
    [
        {},
        {"session": ""},
        {"session": 7},
    ],
)
async def test_jobs_list_rejects_bad_params(params: dict[str, Any]) -> None:
    error = await Harness(_JobsAgent()).error("sessions.jobs.list", params)
    assert error["code"] == -32602


@pytest.mark.parametrize("params", [{}, {"id": ""}, {"id": 3}])
async def test_jobs_cancel_rejects_bad_params(params: dict[str, Any]) -> None:
    error = await Harness(_JobsAgent()).error("sessions.jobs.cancel", params)
    assert error["code"] == -32602


def _runtime(
    capabilities: dict[str, Any] | None = None,
) -> tuple[RemoteRuntime, list[tuple[str, Any]]]:
    spec = AgentSpec(command=["unused"], id="fake", restart=False)
    runtime = RemoteRuntime(spec, capabilities=capabilities or {})
    calls: list[tuple[str, Any]] = []

    async def fake_rpc(method: str, params: dict | None = None) -> Any:
        calls.append((method, dict(params or {})))
        if method == "sessions.jobs.list":
            return {"items": _rows()}
        if method == "sessions.jobs.cancel":
            return {"ok": True, "job_id": (params or {}).get("id"), "status": "cancelled"}
        raise AssertionError(f"unexpected RPC {method}")

    runtime._rpc = fake_rpc  # type: ignore[method-assign]
    return runtime, calls


async def test_remote_runtime_session_jobs_forward_and_hide() -> None:
    hidden, _ = _runtime({})
    assert getattr(hidden, "list_session_jobs", None) is None
    assert getattr(hidden, "cancel_session_job", None) is None
    with pytest.raises(SessionJobsUnsupported) as failure:
        await hidden._list_session_jobs("ses_1")  # noqa: SLF001 - typed refusal
    assert getattr(failure.value, "http_status", None) == 501
    assert failure.value.code == "session_jobs_unsupported"

    shown, calls = _runtime({"sessions.jobs": True})
    assert callable(shown.list_session_jobs)
    rows = await shown.list_session_jobs("ses_1")
    assert calls == [("sessions.jobs.list", {"session": "ses_1"})]
    assert rows[0]["job_id"] == "job_shell"

    cancelled = await shown.cancel_session_job("job_shell")
    assert calls[-1] == ("sessions.jobs.cancel", {"id": "job_shell"})
    assert cancelled == {"ok": True, "job_id": "job_shell", "status": "cancelled"}


class _JobsRouterAgent:
    """Minimal agent with session jobs + a §33 child, no other optional bits."""

    agent_id = "opencode"
    connected = True
    pid = None
    runtime_error = None
    capabilities: dict = {"sessions.jobs": True, "sessions.subagents": True}

    def __init__(self) -> None:
        from nini_protocol import Session

        self.rows = {
            "ses_oc": Session(id="ses_oc", title="parent"),
            "ses_child": Session(
                id="ses_child",
                title="child",
                parent_id="ses_oc",
                kind="subagent",
                label="explore",
            ),
        }
        self.list_calls: list[str] = []
        self.cancel_calls: list[str] = []

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def subscribe(self):
        return
        yield  # pragma: no cover - async generator that never emits

    async def list_sessions(self, limit: int = 50, *, include_all: bool = False, parent_id=None):
        rows = [row for row in self.rows.values() if not row.parent_id]
        return rows[:limit]

    async def get_session(self, session_id: str):
        return self.rows[session_id]

    async def list_session_jobs(self, session_id: str) -> list[dict[str, Any]]:
        self.list_calls.append(session_id)
        return _rows()

    async def cancel_session_job(self, job_id: str) -> dict[str, Any]:
        self.cancel_calls.append(job_id)
        return {"ok": True, "job_id": job_id, "status": "cancelled"}

    async def subagent_summary(self, parent_id: str) -> dict[str, Any]:
        if parent_id != "ses_oc":
            return {"total": 0, "running": 0, "descendants": 0, "children": []}
        return {
            "total": 1,
            "running": 1,
            "descendants": 1,
            "children": [{"id": "ses_child", "label": "explore", "status": "running"}],
        }

    async def subagent_summaries(self, parent_ids):
        return {parent: await self.subagent_summary(parent) for parent in parent_ids}


async def test_router_routes_jobs_and_binds_children() -> None:
    spec = AgentSpec(id="opencode", name="OpenCode", default=True, command=["unused"])
    agent = _JobsRouterAgent()
    router = AgentRouter(
        AgentRegistry([spec], factory=lambda _spec: agent), bindings=SessionBindings()
    )
    try:
        await router.start()
        router.bindings.set("ses_oc", "opencode")
        assert router.session_jobs_supported() is True

        rows = await router.list_session_jobs("ses_oc")
        assert agent.list_calls == ["ses_oc"]
        assert rows[0]["job_id"] == "job_shell"

        # The cancel has no session argument: the owner learned from the listing
        # routes it back to the same agent.
        cancelled = await router.cancel_session_job("job_shell")
        assert agent.cancel_calls == ["job_shell"]
        assert cancelled["ok"] is True

        # A parent's §33 children are bound to the same agent, so a child read
        # (snapshot / abort's 404 check) resolves instead of 404ing in `_use`.
        summary = await router.subagent_summary("ses_oc")
        assert summary["total"] == 1
        assert router.bindings.get("ses_child") == "opencode"
        child = await router.get_session("ses_child")
        assert child.id == "ses_child"
    finally:
        await router.stop()


async def test_router_session_jobs_unsupported_without_a_hook() -> None:
    class _Plain:
        agent_id = "plain"
        connected = True
        pid = None
        runtime_error = None
        capabilities: dict = {}

        async def start(self) -> None:
            return None

        async def stop(self) -> None:
            return None

        async def subscribe(self):
            return
            yield  # pragma: no cover

        async def list_sessions(self, limit: int = 50):
            return []

        async def get_session(self, session_id: str):
            raise KeyError(session_id)

    spec = AgentSpec(id="plain", name="Plain", default=True, command=["unused"])
    router = AgentRouter(
        AgentRegistry([spec], factory=lambda _spec: _Plain()), bindings=SessionBindings()
    )
    try:
        await router.start()
        router.bindings.set("ses_plain", "plain")
        assert router.session_jobs_supported() is False
        with pytest.raises(SessionJobsUnsupported):
            await router.list_session_jobs("ses_plain")
        with pytest.raises(SessionJobsUnsupported):
            await router.cancel_session_job("job_x")
    finally:
        await router.stop()
