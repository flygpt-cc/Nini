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
from nini_adapter.errors import PinUnsupported
from nini_adapter.registry import AgentRegistry
from nini_adapter.remote import RemoteRuntime
from nini_adapter.router import AgentRouter, SessionBindings
from nini_protocol import Session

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


class _FakePinCore:
    """Duck-typed core: owns `pinned_at` and remembers pin calls.

    The core wrapper's own delegation is covered in nini-service's tests; here
    the router only needs a runtime that *has* the two contract-§32 hooks.
    """

    agent_id = "nini"
    connected = True
    pid = None
    capabilities: dict = {"sessions.pin": True}
    runtime_error = None

    def __init__(self, pinned: list[dict]) -> None:
        self.pinned = pinned
        self.pin_calls: list[tuple[str, bool]] = []

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def list_pinned_sessions(self, limit: int = 50) -> list[dict]:
        return self.pinned[:limit]

    async def pin_session(self, session_id: str, pinned: bool = True) -> dict:
        self.pin_calls.append((session_id, pinned))
        return {
            "id": session_id,
            "title": session_id,
            "status": "idle",
            "pinned_at": "2026-05-03T09:30:00.000Z" if pinned else None,
            "created_at": "2026-05-01T08:00:00.000Z",
            "updated_at": "2026-05-01T08:00:00.000Z",
        }


def core_pin_router(pinned: list[dict]) -> tuple[AgentRouter, list[_FakePinCore]]:
    spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    cores: list[_FakePinCore] = []

    def factory(_spec: AgentSpec) -> _FakePinCore:
        core = _FakePinCore(pinned)
        cores.append(core)
        return core

    return AgentRouter(AgentRegistry([spec], factory=factory), bindings=SessionBindings()), cores


def mixed_pin_router() -> tuple[AgentRouter, list[_FakePinCore]]:
    """Core profile (pin-capable) plus one external agent (not pin-capable)."""
    core_spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    cores: list[_FakePinCore] = []

    def factory(chosen: AgentSpec) -> _FakePinCore | RemoteRuntime:
        if chosen.transport == "core":
            core = _FakePinCore([])
            cores.append(core)
            return core
        return RemoteRuntime(chosen)

    registry = AgentRegistry([core_spec, spec("alpha")], factory=factory)
    return AgentRouter(registry, bindings=SessionBindings()), cores


def row(session_id: str, pinned_at: str) -> dict:
    return {
        "id": session_id,
        "title": session_id,
        "status": "idle",
        "pinned_at": pinned_at,
        "created_at": "2026-05-01T08:00:00.000Z",
        "updated_at": "2026-05-01T08:00:00.000Z",
    }


@pytest.mark.asyncio
async def test_pinned_block_comes_from_the_core_profile() -> None:
    """The regression: a router with no pin store of its own must not drop pins."""
    router, cores = core_pin_router(
        [
            row("ses_new", "2026-05-03T09:00:00.000Z"),
            row("ses_old", "2026-05-03T08:00:00.000Z"),
        ]
    )
    try:
        await router.start()
        pinned = await router.list_pinned_sessions()
        # Merged from the core profile, newest pin first (core's own order).
        assert [session.id for session in pinned] == ["ses_new", "ses_old"]
        assert all(session.pinned_at is not None for session in pinned)
        assert cores and len(cores) == 1
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_pin_session_routes_to_the_owner_and_returns_pinned_at() -> None:
    router, cores = core_pin_router([])
    try:
        pinned = await router.pin_session("ses_from_before", pinned=True)
        assert pinned.id == "ses_from_before"
        assert pinned.pinned_at is not None
        # An unbound (pre-switch) session was adopted by the core profile.
        assert cores[-1].pin_calls == [("ses_from_before", True)]
        assert router.bindings.get("ses_from_before") == "nini"

        unpinned = await router.pin_session("ses_from_before", pinned=False)
        assert unpinned.pinned_at is None
        assert cores[-1].pin_calls[-1] == ("ses_from_before", False)
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_pin_on_an_agent_without_pin_support_is_refused() -> None:
    """An external agent that never declared `sessions.pin` answers a typed 501."""
    router, _ = mixed_pin_router()
    try:
        session = await router.create_session(agent="alpha")
        with pytest.raises(PinUnsupported) as excinfo:
            await router.pin_session(session.id)
        assert excinfo.value.code == "pin_unsupported"
        assert excinfo.value.http_status == 501
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_info_advertises_pin_when_a_core_profile_exists() -> None:
    router, _ = core_pin_router([])
    try:
        assert "sessions.pin" in router.info()["capabilities"]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_pin_capability_stays_off_without_a_core_profile() -> None:
    router = router_for("alpha")
    try:
        # No core profile means no pin store: the route must see no writer at
        # all (→ 501 at the callable check), not a method that always refuses.
        assert "sessions.pin" not in router.info()["capabilities"]
        assert getattr(router, "pin_session", None) is None
    finally:
        await router.stop()


# ---------------------------------------------------------------------------
# Agent history: browse one agent's own sessions, import one (optional §25 pair)
# ---------------------------------------------------------------------------


class _FakeHistoryAgent:
    """Duck-typed runtime: only the history hooks the router actually calls."""

    pid = None
    runtime_error = None
    connected = True

    def __init__(self, agent_id: str, *, supports: bool = True) -> None:
        self.agent_id = agent_id
        self.capabilities = {"sessions.remote": True, "sessions.adopt": True} if supports else {}
        self.own = {
            "ses_own_2": "second chat",
            "ses_own_1": "first chat",
        }
        self.rows: dict[str, Session] = {}
        self.message_calls: list[str] = []
        self.remote_calls: list[str | None] = []
        if not supports:
            # Mirror `RemoteRuntime._apply_capabilities`: a stock agent does not
            # even have these methods, so the router sees a plain miss.
            self.remote_sessions = None  # type: ignore[assignment]
            self.adopt_session = None  # type: ignore[assignment]

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    def subscribe(self):
        queue: asyncio.Queue = asyncio.Queue()

        async def _gen():
            while True:
                yield await queue.get()

        return _gen()

    async def list_sessions(self, limit: int = 50, **_: object) -> list[Session]:
        return list(self.rows.values())[:limit]

    async def list_messages(self, session_id: str, limit: int = 200) -> list[dict]:
        self.message_calls.append(session_id)
        return [{"id": f"m_{session_id}", "session": session_id, "role": "assistant"}]

    async def remote_sessions(
        self, limit: int = 50, before: str | None = None, cwd: str | None = None
    ) -> dict:
        self.remote_calls.append(cwd)
        rows = [
            {
                "id": session_id,
                "title": title,
                "cwd": "/tmp/own",
                "updated_at": f"2026-12-0{index + 1}T00:00:00.000Z",
            }
            for index, (session_id, title) in enumerate(self.own.items())
        ]
        return {"items": rows[:limit], "has_more": len(rows) > limit, "next_before": None}

    async def adopt_session(
        self, session_id: str, *, title: str | None = None, cwd: str | None = None
    ) -> tuple[Session, bool]:
        if session_id in self.rows:
            return self.rows[session_id], True
        row = Session(id=session_id, title=title or self.own.get(session_id, "adopted"), cwd=cwd)
        self.rows[row.id] = row
        return row, False


def history_router(*, beta_supports: bool = False) -> tuple[AgentRouter, dict]:
    agents = {
        "alpha": _FakeHistoryAgent("alpha"),
        "beta": _FakeHistoryAgent("beta", supports=beta_supports),
    }
    specs = [
        AgentSpec(id="alpha", command=["true"], default=True, restart=False),
        AgentSpec(id="beta", command=["true"], default=False, restart=False),
    ]
    registry = AgentRegistry(specs, factory=lambda spec: agents[spec.id])
    return AgentRouter(registry, bindings=SessionBindings()), agents


@pytest.mark.asyncio
async def test_history_listing_and_adoption_bind_the_session_to_its_agent() -> None:
    router, agents = history_router()
    try:
        # The capability is advertised for any cold external profile: the UI
        # needs the entry before the first call, and an adapter that cannot
        # serve history answers 501 instead of hiding the feature.
        assert router.history_supported() is True

        page = await router.remote_sessions("alpha", limit=1, cwd="/tmp/own")
        assert [item["id"] for item in page["items"]] == ["ses_own_2"]
        assert page["has_more"] is True
        assert agents["alpha"].remote_calls == ["/tmp/own"]
        assert router.history_supported() is True

        session, already = await router.adopt_session("alpha", "ses_own_2", title="imported")
        assert already is False
        assert session.id == "ses_own_2"
        assert session.agent == "alpha"
        # The binding is the promise that the imported id routes back here.
        assert router.bindings.get("ses_own_2") == "alpha"

        await router.list_messages("ses_own_2", 10)
        assert agents["alpha"].message_calls == ["ses_own_2"]

        again, already_again = await router.adopt_session("alpha", "ses_own_2")
        assert already_again is True
        assert again.title == "imported"
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_history_never_falls_back_to_the_default_agent() -> None:
    router, _agents = history_router()
    try:
        # An id nobody configured is a miss (404), not "alpha answered instead".
        with pytest.raises(KeyError):
            await router.remote_sessions("gamma")
        with pytest.raises(KeyError):
            await router.adopt_session("gamma", "ses_own_1")
        # A configured agent that never declared the bits refuses loudly (501).
        with pytest.raises(NotImplementedError):
            await router.remote_sessions("beta")
        with pytest.raises(NotImplementedError):
            await router.adopt_session("beta", "ses_own_1")
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_a_core_only_router_never_advertises_agent_history() -> None:
    spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    registry = AgentRegistry([spec], factory=lambda s: _FakeCore())
    router = AgentRouter(registry, bindings=SessionBindings())
    assert router.history_supported() is False


@pytest.mark.asyncio
async def test_a_running_core_does_not_veto_a_cold_external_profile() -> None:
    """ADR-0006 `7a376c6`: the in-process core's "no" says nothing about an adapter.

    Core cannot serve `sessions.remote` by construction, so a warmed core must not
    hide the history entry of an external agent that has simply not been used yet.
    Only a *connected external* agent that answers "no" is a known negative.
    """
    core = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    external = AgentSpec(id="ext", command=["true"], restart=False)
    registry = AgentRegistry([core, external], factory=lambda s: _FakeCore())
    router = AgentRouter(registry, bindings=SessionBindings())
    await registry.acquire("nini")  # core is up, `ext` stays cold
    try:
        assert registry.running() == ["nini"]
        assert router.history_supported() is True
    finally:
        registry.release("nini")
