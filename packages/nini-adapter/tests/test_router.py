"""Session → agent routing over a registry (ADR-0006).

The invariant under test is small and absolute: **a session id belongs to one
agent, and that binding is what decides who answers a prompt.** Everything else
here (listing, tagging, permissions) is downstream of it.
"""

from __future__ import annotations

import asyncio
import json
import sys

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.router import AgentRouter, SessionBindings

# Two tiny agents that echo their own label, so "who answered" is visible in the
# data instead of inferred from which object we happened to call.
HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Message, Part, Session

LABEL = sys.argv[1]


class Echo(AdapterServer):
    def __init__(self):
        super().__init__(name=LABEL, version="1.0.0")
        self.rows = {}
        self.seen = []

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_{LABEL}_{len(self.rows)}", title=title or LABEL)
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return [
            Message(
                id=f"m_{LABEL}_{text}",
                session=session_id,
                role="assistant",
                parts=[
                    Part(
                        id="p1",
                        message_id=f"m_{LABEL}_{text}",
                        type="text",
                        text=f"{LABEL}:{text}",
                    )
                ],
            )
            for text in self.seen
        ]

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        self.seen.append(text)
        message_id = f"m_{LABEL}_{text}"
        await self.emit("message.created", session_id, {"message": {
            "id": message_id, "session": session_id, "role": "assistant"}})
        return {"message_id": message_id}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


asyncio.run(Echo().run_stdio())
"""


def spec(label: str, *, default: bool = False) -> AgentSpec:
    return AgentSpec(
        command=[sys.executable, "-c", HANDLER, label],
        id=label,
        name=label.upper(),
        default=default,
        restart=False,
    )


def router_for(*labels: str, path=None) -> AgentRouter:
    registry = AgentRegistry([spec(label, default=label == labels[0]) for label in labels])
    return AgentRouter(registry, bindings=SessionBindings(path))


@pytest.mark.asyncio
async def test_new_session_sticks_to_the_agent_that_created_it() -> None:
    router = router_for("alpha", "beta")
    try:
        # Warm-up at start only reaches the default agent.
        alpha = await router.create_session()
        beta = await router.create_session(agent="beta")
        assert (alpha.agent, beta.agent) == ("alpha", "beta")

        # The prompt now follows the binding, not the default.
        await router.prompt(beta.id, "hello")
        messages = await router.list_messages(beta.id)
        assert [part.text for msg in messages for part in msg.parts or ()] == ["beta:hello"]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_unknown_session_is_a_miss_not_a_default_agent() -> None:
    """Silently answering from `default` would corrupt another agent's history."""
    router = router_for("alpha", "beta")
    try:
        with pytest.raises(KeyError):
            await router.prompt("ses_not_bound", "hi")
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_events_carry_the_agent_that_emitted_them() -> None:
    router = router_for("alpha", "beta")
    try:
        alpha = await router.create_session()
        beta = await router.create_session(agent="beta")
        collected: list[dict] = []

        async def drain() -> None:
            async for event in router.subscribe():
                collected.append(event)

        task = asyncio.create_task(drain())
        try:
            await router.prompt(alpha.id, "a")
            await router.prompt(beta.id, "b")
            for _ in range(200):
                if {"alpha", "beta"} <= {event.get("agent") for event in collected}:
                    break
                await asyncio.sleep(0.05)
        finally:
            task.cancel()

        owners = {event["agent"] for event in collected if event["type"] == "message.created"}
        assert owners == {"alpha", "beta"}
        # One merged stream: seqs are unique across agents (ADR-0005 keeps the
        # agents' own seqs apart; the router re-numbers).
        seqs = [event["seq"] for event in collected]
        assert seqs == sorted(set(seqs))
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_listing_spans_agents_and_survives_a_reaped_one() -> None:
    router = router_for("alpha", "beta")
    try:
        alpha = await router.create_session()
        beta = await router.create_session(agent="beta")
        rows = await router.list_sessions()
        assert {row.id: row.agent for row in rows} == {alpha.id: "alpha", beta.id: "beta"}

        # Reap everything, then list again: the rows are still there (from cache)
        # and the first call that needs an agent cold-starts exactly that one.
        far = asyncio.get_running_loop().time() + router.registry.idle_timeout + 1
        await router.registry.reap(now=far)
        assert router.registry.running() == []
        assert {row.id for row in await router.list_sessions()} == {alpha.id, beta.id}

        await router.prompt(alpha.id, "after-nap")
        assert router.registry.running() == ["alpha"]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_session_id_collision_between_agents_keeps_the_first_binding() -> None:
    router = router_for("alpha", "beta")
    try:
        alpha = await router.create_session()
        # Pretend `beta` also reports `alpha`'s id (a fixture, a resumed snapshot).
        router.bindings.set(alpha.id, "alpha")
        beta_runtime = await router.registry.acquire("beta")
        try:
            stolen = router._claim(
                {
                    "id": alpha.id,
                    "title": "hijack",
                    "status": "idle",
                    "created_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-01T00:00:00Z",
                },
                agent_id="beta",
            )
        finally:
            router.registry.release("beta")
            await beta_runtime.stop()
        assert stolen is None
        assert router.bindings.get(alpha.id) == "alpha"
        assert (await router.get_session(alpha.id)).title != "hijack"
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_bindings_are_persisted_so_a_restart_reattaches(tmp_path) -> None:
    path = tmp_path / "agents.json"
    router = router_for("alpha", "beta", path=path)
    try:
        beta = await router.create_session(agent="beta")
    finally:
        await router.stop()

    assert json.loads(path.read_text()) == {beta.id: "beta"}

    # A fresh router over the same file routes the old session to `beta` again.
    again = router_for("alpha", "beta", path=path)
    try:
        await again.prompt(beta.id, "reconnected")
        messages = await again.list_messages(beta.id)
        assert [part.text for msg in messages for part in msg.parts or ()] == ["beta:reconnected"]
        assert again.registry.running() == ["beta"]
    finally:
        await again.stop()


@pytest.mark.asyncio
async def test_info_reports_one_daemon_with_several_agents() -> None:
    router = router_for("alpha", "beta")
    try:
        await router.start()
        info = router.info()
        # Same shape as RemoteRuntime.info(): a list the service tests with `in`.
        assert "agents.multi" in info["capabilities"]
        assert info["model"] is None  # who answers is per session now
        agents = {item["id"]: item for item in router.agents()["items"]}
        assert set(agents) == {"alpha", "beta"}
        assert agents["alpha"]["default"] is True
    finally:
        await router.stop()


class _FakeCore:
    """Duck-typed in-process runtime: just enough for the adoption rule."""

    agent_id = "nini"
    connected = True
    pid = None
    capabilities: dict = {}
    runtime_error = None

    def __init__(self) -> None:
        self.prompts: list[tuple[str, str]] = []

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def prompt(self, session_id, text, *, attachments=None, client_request_id=None):
        self.prompts.append((session_id, text))
        return "m_1"


@pytest.mark.asyncio
async def test_unbound_session_is_adopted_by_the_core_profile(tmp_path) -> None:
    """History from before the switch belongs to core: bind it, do not 404 it."""
    spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    cores: list[_FakeCore] = []

    def factory(_spec: AgentSpec) -> _FakeCore:
        core = _FakeCore()
        cores.append(core)
        return core

    registry = AgentRegistry([spec], factory=factory)
    path = tmp_path / "agents.json"
    router = AgentRouter(registry, bindings=SessionBindings(path))
    try:
        await router.prompt("ses_from_before", "still here")
        assert cores and cores[-1].prompts == [("ses_from_before", "still here")]
        assert router.bindings.get("ses_from_before") == "nini"
        assert json.loads(path.read_text(encoding="utf-8")) == {"ses_from_before": "nini"}
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_without_a_core_profile_an_unbound_session_is_still_a_miss() -> None:
    router = router_for("alpha", "beta")
    try:
        with pytest.raises(KeyError):
            await router.prompt("ses_from_before", "hi")
        assert router.bindings.get("ses_from_before") is None
    finally:
        await router.stop()
