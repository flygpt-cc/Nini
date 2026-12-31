"""Session → agent routing over a registry (ADR-0006).

The invariant under test is small and absolute: **a session id belongs to one
agent, and that binding is what decides who answers a prompt.** Everything else
here (listing, tagging, permissions) is downstream of it.
"""

from __future__ import annotations

import asyncio
import json
import sys
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.errors import DeliveryUnsupported, ModelSwitchUnsupported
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
async def test_listing_spans_only_the_agents_that_are_up() -> None:
    """Agent mode v2: a reaped agent's rows leave the list instead of lingering."""
    router = router_for("alpha", "beta")
    try:
        alpha = await router.create_session()
        beta = await router.create_session(agent="beta")
        rows = await router.list_sessions()
        assert {row.id: row.agent for row in rows} == {alpha.id: "alpha", beta.id: "beta"}

        # Reap everything: no agent is up, so the list is honestly empty (the
        # client shows "agent not connected", not a stale snapshot).
        far = asyncio.get_running_loop().time() + router.registry.idle_timeout + 1
        await router.registry.reap(now=far)
        assert router.registry.running() == []
        assert await router.list_sessions() == []

        # Waking an agent is an explicit act (a prompt), never a side effect of
        # listing; the fresh agent then reports its own (empty) store.
        await router.prompt(alpha.id, "after-nap")
        assert router.registry.running() == ["alpha"]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_an_explicit_agent_read_wakes_that_agent() -> None:
    """`?agent=alpha` means "alpha's sessions", so the read wakes alpha.

    Listing on its own still never starts an agent (see the test above); this is
    the explicit door the service knocks on when a filter names one agent.
    """
    router = router_for("alpha", "beta")
    try:
        assert router.registry.running() == []
        await router.ensure_agent("alpha")
        assert router.registry.running() == ["alpha"]
        # Warmed, not held: the registry ref-count is back to zero.
        assert router.registry._refs.get("alpha", 0) == 0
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

    def __init__(self, sessions: dict[str, dict] | None = None) -> None:
        self.prompts: list[tuple[str, str]] = []
        # The core store: id → row. `None` means "core holds nothing".
        self.sessions: dict[str, dict] | None = sessions

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def get_session(self, session_id: str) -> dict:
        if self.sessions is None or session_id not in self.sessions:
            raise KeyError(session_id)
        return self.sessions[session_id]

    async def prompt(self, session_id, text, *, attachments=None, client_request_id=None):
        self.prompts.append((session_id, text))
        return "m_1"


@pytest.mark.asyncio
async def test_unbound_session_is_adopted_by_the_core_profile(tmp_path) -> None:
    """History from before the switch belongs to core: bind it, do not 404 it."""
    spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    cores: list[_FakeCore] = []

    def factory(_spec: AgentSpec) -> _FakeCore:
        core = _FakeCore({"ses_from_before": {"id": "ses_from_before"}})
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
async def test_unbound_session_core_does_not_hold_is_a_miss(tmp_path) -> None:
    """The guard: never adopt an id core cannot produce a row for.

    Without it, an id that belongs to another agent (an ACP session whose binding
    was lost, a typo, a deleted row) was bound to core *before* core said "no such
    session" — and any caller holding that binding for a moment could be routed
    into a transcript that is not its own.
    """
    spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    cores: list[_FakeCore] = []

    def factory(_spec: AgentSpec) -> _FakeCore:
        core = _FakeCore()  # holds nothing
        cores.append(core)
        return core

    path = tmp_path / "agents.json"
    router = AgentRouter(AgentRegistry([spec], factory=factory), bindings=SessionBindings(path))
    try:
        with pytest.raises(KeyError):
            await router.prompt("oc_ses_elsewhere", "hi")
        assert cores[-1].prompts == []  # no turn, no message
        assert router.bindings.get("oc_ses_elsewhere") is None
        # Nothing was persisted either: a 404 must not leave a routing promise.
        assert not path.exists() or json.loads(path.read_text(encoding="utf-8")) == {}
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_an_imported_mirror_row_is_not_adopted_by_core(tmp_path) -> None:
    """A core row with `source` is someone else's conversation, copied.

    `owns_session` is what the core wrapper answers for such a row (`source` /
    `source_id` set by the OpenCode importer); the router must treat it like any
    other id core does not own.
    """

    class _MirrorCore(_FakeCore):
        async def owns_sessions(self, session_ids):
            return set()  # every row is an imported copy, none is core's own

    spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    cores: list[_FakeCore] = []

    def factory(_spec: AgentSpec) -> _FakeCore:
        core = _MirrorCore({"oc_ses_imported": {"id": "oc_ses_imported"}})
        cores.append(core)
        return core

    router = AgentRouter(
        AgentRegistry([spec], factory=factory), bindings=SessionBindings(tmp_path / "a.json")
    )
    try:
        with pytest.raises(KeyError):
            await router.prompt("oc_ses_imported", "hi")
        assert cores[-1].prompts == []
        assert router.bindings.get("oc_ses_imported") is None
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_listing_does_not_claim_a_row_core_only_mirrors() -> None:
    """Listing is the other way a mirror row used to become a core binding."""

    class _MirrorCore(_FakeCore):
        def __init__(self) -> None:
            super().__init__(
                {
                    "ses_own": {
                        "id": "ses_own",
                        "title": "own",
                        "status": "idle",
                        "created_at": "2026-05-01T00:00:00Z",
                        "updated_at": "2026-05-01T00:00:00Z",
                    },
                    "oc_ses_imported": {
                        "id": "oc_ses_imported",
                        "title": "imported",
                        "status": "idle",
                        "created_at": "2026-05-01T00:00:00Z",
                        "updated_at": "2026-05-01T00:00:00Z",
                    },
                }
            )

        async def list_sessions(self, limit: int = 50) -> list[Session]:
            return [Session(**row) for row in list(self.sessions.values())[:limit]]

        async def owns_sessions(self, session_ids):
            return {sid for sid in session_ids if sid == "ses_own"}

    spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    router = AgentRouter(AgentRegistry([spec], factory=lambda s: _MirrorCore()))
    try:
        await router.start()
        rows = await router.list_sessions()
        assert [session.id for session in rows] == ["ses_own"]
        assert router.bindings.get("oc_ses_imported") is None
        assert router.bindings.get("ses_own") == "nini"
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
    """Duck-typed core: its own row list; the *router* owns the pin metadata.

    Contract §32 in agent mode is adapter-local, so this fake's only job is to
    answer `sessions.list` / `sessions.get` like an agent. `pin_calls` staying
    empty is the assertion that a pin never reaches the agent.
    """

    agent_id = "nini"
    connected = True
    pid = None
    capabilities: dict = {}
    runtime_error = None

    def __init__(self, sessions: list[dict]) -> None:
        self.sessions = [Session.model_validate(item) for item in sessions]
        self.pin_calls: list[tuple[str, bool]] = []

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def list_sessions(self, limit: int = 50) -> list[Session]:
        return self.sessions[:limit]

    async def get_session(self, session_id: str) -> Session:
        for item in self.sessions:
            if item.id == session_id:
                return item
        # Pre-switch history: this core holds every id it is asked about.
        return Session.model_validate(row(session_id, None))

    async def pin_session(self, session_id: str, pinned: bool = True) -> dict:
        self.pin_calls.append((session_id, pinned))
        return row(session_id, "2026-05-03T09:30:00.000Z" if pinned else None)


def core_pin_router(sessions: list[dict]) -> tuple[AgentRouter, list[_FakePinCore]]:
    spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    cores: list[_FakePinCore] = []

    def factory(_spec: AgentSpec) -> _FakePinCore:
        core = _FakePinCore(sessions)
        cores.append(core)
        return core

    return AgentRouter(AgentRegistry([spec], factory=factory), bindings=SessionBindings()), cores


def mixed_pin_router() -> tuple[AgentRouter, list[_FakePinCore]]:
    """Core profile plus one external agent, both on the same router."""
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


def row(session_id: str, pinned_at: str | None) -> dict:
    return {
        "id": session_id,
        "title": session_id,
        "status": "idle",
        "pinned_at": pinned_at,
        "created_at": "2026-05-01T08:00:00.000Z",
        "updated_at": "2026-05-01T08:00:00.000Z",
    }


@pytest.mark.asyncio
async def test_the_pinned_block_comes_from_local_metadata_not_the_agent() -> None:
    """A pin is UI metadata: the router serves it and never asks the agent to pin."""
    router, cores = core_pin_router(
        [
            row("ses_new", None),
            row("ses_old", None),
        ]
    )
    try:
        await router.start()
        assert await router.list_pinned_sessions() == []

        pinned = await router.pin_session("ses_new", pinned=True)
        assert pinned.pinned_at is not None
        block = await router.list_pinned_sessions()
        assert [session.id for session in block] == ["ses_new"]
        # The agent's own pin hook was never called.
        assert cores[0].pin_calls == []
        # The block is a separate array: the pinned row is not in `items`.
        assert [session.id for session in await router.list_sessions()] == ["ses_old"]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_unpinning_clears_the_local_metadata() -> None:
    router, _cores = core_pin_router([row("ses_one", None)])
    try:
        await router.start()
        await router.pin_session("ses_one", pinned=True)
        unpinned = await router.pin_session("ses_one", pinned=False)
        assert unpinned.pinned_at is None
        assert await router.list_pinned_sessions() == []
        assert [session.id for session in await router.list_sessions()] == ["ses_one"]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_pin_works_even_when_no_agent_declares_pin() -> None:
    """The pin is adapter-local, so an ACP agent that cannot pin still works."""
    router, cores = mixed_pin_router()
    try:
        session = await router.create_session(agent="alpha")
        pinned = await router.pin_session(session.id)
        assert pinned.id == session.id
        assert pinned.pinned_at is not None
        assert all(core.pin_calls == [] for core in cores)
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_pin_and_rename_are_always_advertised() -> None:
    router = router_for("alpha")
    try:
        capabilities = router.info()["capabilities"]
        assert "sessions.pin" in capabilities
        assert "sessions.rename" in capabilities
        assert callable(getattr(router, "pin_session", None))
        assert callable(getattr(router, "rename_session", None))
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
        # No local copy exists any more, so there is no "first import": the call
        # only binds and opens, and the agent's list is the index.
        assert already is True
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
async def test_adoption_binds_to_the_agent_that_adopted_even_with_core_configured(
    tmp_path,
) -> None:
    """The chain ``adopt_session → _claim → _remember → bindings.set`` keeps the
    *source* agent's id; a configured core profile is not a fallback for it.

    This is the regression the user data showed: ``oc_ses_*`` ids (opencode's own
    sessions) sitting in ``agents.json`` bound to the core profile.
    """
    core_spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    agents = {"opencode": _FakeHistoryAgent("opencode")}
    registry = AgentRegistry(
        [core_spec, AgentSpec(id="opencode", command=["true"], restart=False)],
        factory=lambda chosen: agents[chosen.id] if chosen.id in agents else _FakeCore(),
    )
    path = tmp_path / "agents.json"
    router = AgentRouter(registry, bindings=SessionBindings(path))
    try:
        session, already = await router.adopt_session("opencode", "ses_own_1", title="mine")
        assert already is True
        assert session.agent == "opencode"
        assert router.bindings.get(session.id) == "opencode"
        assert json.loads(path.read_text(encoding="utf-8")) == {"ses_own_1": "opencode"}
        # And routing follows it: reads go to opencode, never to core.
        await router.list_messages(session.id, 10)
        assert agents["opencode"].message_calls == ["ses_own_1"]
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


# ---------------------------------------------------------------------------
# Mid-turn delivery (contract §36): route the bit to the agent that serves it
# ---------------------------------------------------------------------------

#: Sentinel default: "the caller did not pass this kwarg" (vs "passed None").
_UNSET: Any = object()


class _PlainAgent:
    """Adapter-protocol-v1 agent: `prompt` takes neither `delivery` nor `queue`."""

    pid = None
    runtime_error = None
    connected = True
    capabilities: dict[str, Any] = {}

    def __init__(self, agent_id: str) -> None:
        self.agent_id = agent_id
        self.calls: list[dict[str, Any]] = []
        self.rows: dict[str, Session] = {}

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

    async def create_session(
        self, *, title: str | None = None, cwd: str | None = None, model: str | None = None
    ) -> Session:
        row = Session(id=f"ses_{self.agent_id}_{len(self.rows)}", title=title or self.agent_id)
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id: str) -> Session:
        return self.rows[session_id]

    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict] | None = None,
        *,
        client_request_id: str | None = None,
    ) -> Any:
        # Exactly the positional shape `AgentRouter.prompt` used before §36: the
        # byte-identical test asserts this dict has no extra keys.
        self.calls.append(
            {
                "session": session_id,
                "text": text,
                "attachments": attachments,
                "client_request_id": client_request_id,
            }
        )
        return {"message_id": "m_plain"}


class _SteerableAgent(_PlainAgent):
    """The core profile: `prompt` names `delivery`/`queue`/`priority` (§36/§28).

    Only the kwargs that were *actually passed* are recorded (`_UNSET` is the
    sentinel default), so exact-dict assertions can prove that a plain prompt
    carries no extra key at all.
    """

    async def prompt(  # type: ignore[override]
        self,
        session_id: str,
        text: str,
        attachments: list[dict] | None = None,
        *,
        client_request_id: str | None = None,
        delivery: Any = _UNSET,
        queue: Any = _UNSET,
        priority: Any = _UNSET,
    ) -> Any:
        call: dict[str, Any] = {
            "session": session_id,
            "text": text,
            "attachments": attachments,
            "client_request_id": client_request_id,
        }
        if delivery is not _UNSET:
            call["delivery"] = delivery
        if queue is not _UNSET:
            call["queue"] = queue
        if priority is not _UNSET:
            call["priority"] = priority
        self.calls.append(call)
        return {
            "message_id": "m_steer",
            "delivered": delivery if delivery is not _UNSET else "turn",
        }


class _SteerOffAgent(_SteerableAgent):
    """Accepts the kwarg but its own kill switch is off (`NINI_STEER=off`)."""

    steer_enabled = False


def delivery_router(
    profiles: list[tuple[str, str, type]],
) -> tuple[AgentRouter, dict[str, Any]]:
    """``(id, transport, fake class)`` → router whose factory hands out the fake."""
    agents = {agent_id: cls(agent_id) for agent_id, _transport, cls in profiles}
    specs = [
        AgentSpec(
            id=agent_id,
            transport=transport,
            name=agent_id.upper(),
            command=None if transport == "core" else ["true"],
            default=index == 0,
            restart=False,
        )
        for index, (agent_id, transport, _cls) in enumerate(profiles)
    ]
    registry = AgentRegistry(specs, factory=lambda spec: agents[spec.id])
    return AgentRouter(registry, bindings=SessionBindings()), agents


@pytest.mark.asyncio
async def test_delivery_is_forwarded_verbatim_to_the_agent_that_owns_the_session() -> None:
    """A steer on a core session reaches core as `delivery="steer"`, unchanged."""
    router, agents = delivery_router(
        [("nini", "core", _SteerableAgent), ("acp", "stdio", _PlainAgent)]
    )
    try:
        session = await router.create_session(agent="nini", title="steerable")
        assert router.delivery_supported() is True

        result = await router.prompt(session.id, "actually, use the other plan", delivery="steer")

        assert result == {"message_id": "m_steer", "delivered": "steer"}
        call = agents["nini"].calls[-1]
        assert call["delivery"] == "steer"
        # A steer request never carries the §28 flags alongside it.
        assert "queue" not in call and "priority" not in call
        # …and it never leaked to the other agent.
        assert agents["acp"].calls == []
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_a_steer_on_an_agent_without_delivery_is_refused_not_queued() -> None:
    """No silent downgrade: the user is told, and nothing was delivered."""
    router, agents = delivery_router(
        [("nini", "core", _SteerableAgent), ("acp", "stdio", _PlainAgent)]
    )
    try:
        session = await router.create_session(agent="acp", title="not steerable")

        with pytest.raises(DeliveryUnsupported) as excinfo:
            await router.prompt(session.id, "stop, do this instead", delivery="steer")

        assert excinfo.value.code == "delivery_unsupported"
        assert excinfo.value.http_status == 409
        # The whole point: no prompt reached the agent (not even as a queue).
        assert agents["acp"].calls == []
        # `break` is refused the same way — both need §36, not a queue.
        with pytest.raises(DeliveryUnsupported):
            await router.prompt(session.id, "take over", delivery="break")
        assert agents["acp"].calls == []
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_a_queue_delivery_on_a_plain_agent_uses_the_old_spelling() -> None:
    """`delivery:"queue"` is §28 verbatim — but this double speaks neither."""
    router, agents = delivery_router([("acp", "stdio", _PlainAgent)])
    try:
        session = await router.create_session()
        # A plain adapter v1 agent accepts neither `delivery` nor `queue`, so the
        # honest answer is still a refusal, never a fabricated queue receipt.
        with pytest.raises(DeliveryUnsupported):
            await router.prompt(session.id, "afterwards", delivery="queue")
        assert agents["acp"].calls == []
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_a_queue_delivery_maps_to_queue_true_on_a_section28_only_agent() -> None:
    """A runtime that names `queue` but not `delivery` gets the old spelling."""

    class _Section28Agent(_PlainAgent):
        async def prompt(  # type: ignore[override]
            self,
            session_id: str,
            text: str,
            attachments: list[dict] | None = None,
            *,
            client_request_id: str | None = None,
            queue: bool = False,
        ) -> Any:
            self.calls.append({"session": session_id, "text": text, "queue": queue})
            return {"queued": queue, "queue_id": "q_1", "position": 1, "message_id": None}

    router, agents = delivery_router([("acp", "stdio", _Section28Agent)])
    try:
        session = await router.create_session()
        await router.prompt(session.id, "afterwards", delivery="queue")
        assert agents["acp"].calls[-1] == {
            "session": session.id,
            "text": "afterwards",
            "queue": True,
        }
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_prompt_without_delivery_is_byte_identical_to_the_old_call() -> None:
    """`delivery=None, queue=False` ⇒ the exact same kwargs as before §36."""
    router, agents = delivery_router([("nini", "core", _SteerableAgent)])
    try:
        session = await router.create_session()
        await router.prompt(session.id, "hello")
        # Exact dict equality: an extra `delivery=None` / `queue=False` key
        # would fail here, which is what "byte-identical" means for the seam.
        assert agents["nini"].calls[-1] == {
            "session": session.id,
            "text": "hello",
            "attachments": None,
            "client_request_id": None,
        }
        # Attachments and the idempotency key still travel by keyword, as before.
        blob = [{"type": "image", "name": "a.png"}]
        await router.prompt(session.id, "with file", blob, client_request_id="req-1")
        assert agents["nini"].calls[-1] == {
            "session": session.id,
            "text": "with file",
            "attachments": blob,
            "client_request_id": "req-1",
        }
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_queue_and_priority_are_forwarded_only_when_the_target_names_them() -> None:
    """The plain adapter v1 agent has no §28 kwargs: they are not invented."""
    router, agents = delivery_router([("acp", "stdio", _PlainAgent)])
    try:
        session = await router.create_session()
        await router.prompt(session.id, "busy later", queue=True, priority=True)
        # No `queue`/`priority` keys at all: the call is what it was before §28.
        assert agents["acp"].calls[-1] == {
            "session": session.id,
            "text": "busy later",
            "attachments": None,
            "client_request_id": None,
        }
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_delivery_supported_answers_from_the_agents_that_are_up() -> None:
    """Three answers, and no cold-start guess (the `history_supported` trap)."""

    # a) core is up and steers: the daemon's default multi-agent configuration.
    router, _ = delivery_router([("nini", "core", _SteerableAgent), ("acp", "stdio", _PlainAgent)])
    try:
        await router.create_session(agent="nini")
        assert router.delivery_supported() is True
    finally:
        await router.stop()

    # b) only an ACP agent that cannot steer: a connected "no" is final.
    router, _ = delivery_router([("acp", "stdio", _PlainAgent)])
    try:
        await router.create_session()
        assert router.delivery_supported() is False
    finally:
        await router.stop()

    # c) only an ACP agent that declares §36 (accepts the kwarg): its own yes.
    router, _ = delivery_router([("acp", "stdio", _SteerableAgent)])
    try:
        await router.create_session()
        assert router.delivery_supported() is True
    finally:
        await router.stop()

    # d) nothing up yet: no guess — an unprobed agent is not advertised.
    router, _ = delivery_router([("acp", "stdio", _SteerableAgent)])
    try:
        assert router.delivery_supported() is False
    finally:
        await router.stop()

    # e) a core with its kill switch off must not advertise the bit either.
    router, _ = delivery_router([("nini", "core", _SteerOffAgent)])
    try:
        await router.create_session()
        assert router.delivery_supported() is False
    finally:
        await router.stop()

    # f) `start()` warms a configured core even when the default agent is the
    #    external one — otherwise a daemon whose default is ACP would answer
    #    "no steer" before anyone touched a core session.
    router, _ = delivery_router([("acp", "stdio", _PlainAgent), ("nini", "core", _SteerableAgent)])
    try:
        assert router.registry.default_spec().id == "acp"
        await router.start()
        assert "nini" in router.registry.running()
        assert router.delivery_supported() is True
    finally:
        await router.stop()


# ---------------------------------------------------------------------------
# Session model switch (contract §35.5): route it to the agent that owns the row
# ---------------------------------------------------------------------------


class _ModelAgent(_PlainAgent):
    """A runtime that can rewrite ``sessions.model`` (like the core profile)."""

    def __init__(self, agent_id: str) -> None:
        super().__init__(agent_id)
        self.model_calls: list[tuple[str, str]] = []

    async def create_session(
        self, *, title: str | None = None, cwd: str | None = None, model: str | None = None
    ) -> Session:
        row = Session(
            id=f"ses_{self.agent_id}_{len(self.rows)}",
            title=title or self.agent_id,
            model=model,
        )
        self.rows[row.id] = row
        return row

    async def set_session_model(self, session_id: str, ref: str) -> Session:
        self.model_calls.append((session_id, ref))
        switched = self.rows[session_id].model_copy(update={"model": ref})
        self.rows[session_id] = switched
        return switched


class _ModelCore(_FakeCore):
    """Duck-typed core that owns rows *and* can rewrite `sessions.model`."""

    def __init__(self, sessions: dict[str, dict] | None = None) -> None:
        super().__init__(sessions)
        self.model_calls: list[tuple[str, str]] = []

    async def set_session_model(self, session_id: str, ref: str) -> Session:
        self.model_calls.append((session_id, ref))
        return Session(id=session_id, model=ref)


def model_router(
    profiles: list[tuple[str, str, Any]],
) -> tuple[AgentRouter, dict[str, Any]]:
    """``(id, transport, instance)`` → router whose factory hands out the fakes."""
    agents = {agent_id: instance for agent_id, _transport, instance in profiles}
    specs = [
        AgentSpec(
            id=agent_id,
            transport=transport,
            name=agent_id.upper(),
            command=None if transport == "core" else ["true"],
            default=index == 0,
            restart=False,
        )
        for index, (agent_id, transport, _instance) in enumerate(profiles)
    ]
    registry = AgentRegistry(specs, factory=lambda spec: agents[spec.id])
    return AgentRouter(registry, bindings=SessionBindings()), agents


@pytest.mark.asyncio
async def test_set_session_model_routes_to_the_owning_agent_only() -> None:
    """The switch follows the binding: beta's row, never alpha's."""
    router, agents = model_router(
        [("alpha", "stdio", _ModelAgent("alpha")), ("beta", "stdio", _ModelAgent("beta"))]
    )
    try:
        session = await router.create_session(agent="beta", title="switch me")
        assert router.model_supported() is True

        switched = await router.set_session_model(session.id, "beta/beta-large")
        assert switched.model == "beta/beta-large"
        assert switched.agent == "beta"
        # Exactly one call, on the owner; the other agent never heard of it.
        assert agents["beta"].model_calls == [(session.id, "beta/beta-large")]
        assert agents["alpha"].model_calls == []
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_set_session_model_on_an_agent_without_the_hook_is_a_501() -> None:
    """No silent rewrite of the default model: the owner cannot switch, so 501."""
    router, agents = model_router([("acp", "stdio", _PlainAgent("acp"))])
    try:
        session = await router.create_session(title="plain")
        with pytest.raises(ModelSwitchUnsupported) as excinfo:
            await router.set_session_model(session.id, "a/b")
        assert excinfo.value.code == "model_switch_unsupported"
        assert excinfo.value.http_status == 501
        # Nothing was written, and the agent was not even asked to lie about it.
        assert agents["acp"].rows[session.id].model != "a/b"
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_set_session_model_unbound_and_not_owned_by_core_is_a_miss(tmp_path) -> None:
    """The adoption guard still applies: an id core cannot produce stays a 404."""
    core = _ModelCore()  # holds nothing
    spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    registry = AgentRegistry([spec], factory=lambda _spec: core)
    router = AgentRouter(registry, bindings=SessionBindings(tmp_path / "agents.json"))
    try:
        with pytest.raises(KeyError):
            await router.set_session_model("ses_elsewhere", "a/b")
        assert core.model_calls == []
        assert router.bindings.get("ses_elsewhere") is None
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_set_session_model_on_an_owned_core_session_forwards_to_core(tmp_path) -> None:
    """Pre-switch history is core's: adopt it and forward, binding included."""
    core = _ModelCore({"ses_from_before": {"id": "ses_from_before"}})
    spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    registry = AgentRegistry([spec], factory=lambda _spec: core)
    router = AgentRouter(registry, bindings=SessionBindings(tmp_path / "agents.json"))
    try:
        switched = await router.set_session_model("ses_from_before", "a/a-large")
        assert switched.model == "a/a-large"
        assert core.model_calls == [("ses_from_before", "a/a-large")]
        assert router.bindings.get("ses_from_before") == "nini"
    finally:
        await router.stop()


# ---------------------------------------------------------------------------
# Projects (Phase B): a project belongs to the core profile, never to an ACP one
# ---------------------------------------------------------------------------


class _ProjectCore(_PlainAgent):
    """Duck-typed core that really answers the three project reads.

    Each call is recorded so a test can prove the router asked *this* profile
    and forwarded the keyword arguments untouched.
    """

    def __init__(
        self, projects: list[dict] | None = None, page: list[Session] | None = None
    ) -> None:
        super().__init__("nini")
        self.projects = (
            projects
            if projects is not None
            else [
                {
                    "id": "p1",
                    "path": "/tmp/p1",
                    "name": "p1",
                    "remote": None,
                    "last_used": "2026-05-01T00:00:00.000Z",
                    "sessions": 1,
                }
            ]
        )
        self.page = page or []
        self.project_list_calls = 0
        self.page_calls: list[dict[str, Any]] = []

    async def list_projects(self) -> list[dict]:
        self.project_list_calls += 1
        return list(self.projects)

    async def page_sessions(
        self,
        limit: int = 50,
        before: Any = None,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
        project_id: str | None = None,
    ) -> tuple[list[Session], bool, Any]:
        self.page_calls.append(
            {
                "limit": limit,
                "before": before,
                "include_all": include_all,
                "parent_id": parent_id,
                "project_id": project_id,
            }
        )
        if project_id is None:
            rows = await self.list_sessions(limit)
            return rows, len(rows) > limit, None
        return list(self.page)[:limit], False, None

    async def get_project(self, identifier: str) -> dict | None:
        return next(
            (row for row in self.projects if identifier in (row["id"], row["path"])),
            None,
        )


class _NoProjectAgent(_PlainAgent):
    """An ACP-shaped agent: a project is not its concept, so it is never asked."""

    def __init__(self, agent_id: str) -> None:
        super().__init__(agent_id)
        self.page_calls: list[dict[str, Any]] = []

    async def list_projects(self) -> list[dict]:
        raise AssertionError("an ACP agent must never be asked for projects")

    async def page_sessions(
        self,
        limit: int = 50,
        before: Any = None,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
        project_id: str | None = None,
    ) -> Any:
        self.page_calls.append({"limit": limit, "before": before, "project_id": project_id})
        if project_id is not None:
            raise AssertionError("an ACP agent must never page a project")
        rows = await self.list_sessions(limit)
        return rows, False, None

    async def get_project(self, identifier: str) -> dict | None:
        raise AssertionError("an ACP agent must never resolve a project")


def project_router(
    *, with_core: bool = True, page: list[Session] | None = None
) -> tuple[AgentRouter, dict[str, Any]]:
    """The user's shape: a core profile plus one ACP agent (core is default)."""
    agents: dict[str, Any] = {"acp": _NoProjectAgent("acp")}
    specs = [AgentSpec(id="acp", command=["true"], default=not with_core, restart=False)]
    if with_core:
        agents["nini"] = _ProjectCore(page=page)
        specs.insert(
            0,
            AgentSpec(id="nini", name="Nini", transport="core", default=True, restart=False),
        )
    registry = AgentRegistry(specs, factory=lambda chosen: agents[chosen.id])
    return AgentRouter(registry, bindings=SessionBindings()), agents


@pytest.mark.asyncio
async def test_list_projects_asks_the_core_profile_only() -> None:
    """Delegation is a block: ACP is never started, so it cannot be asked."""
    router, agents = project_router()
    try:
        await router.start()
        assert router.projects_supported() is True
        items = await router.list_projects()
        assert items == agents["nini"].projects
        assert agents["nini"].project_list_calls == 1
        # ACP would raise if asked (see `_NoProjectAgent`); it was not even started.
        assert router.registry.running() == ["nini"]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_page_sessions_by_project_asks_only_core_and_forwards_kwargs() -> None:
    """`project_id` narrows the pager to core, kwargs verbatim; ACP stays out."""
    page = [Session(id="ses_core_1", title="core one")]
    router, agents = project_router(page=page)
    try:
        await router.start()
        rows, has_more, cursor = await router.page_sessions(
            25, None, include_all=True, parent_id=None, project_id="p1"
        )
        assert [row.id for row in rows] == ["ses_core_1"]
        assert rows[0].agent == "nini"
        assert (has_more, cursor) == (False, None)
        assert agents["nini"].page_calls == [
            {
                "limit": 25,
                "before": None,
                "include_all": True,
                "parent_id": None,
                "project_id": "p1",
            }
        ]
        assert router.registry.running() == ["nini"]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_page_sessions_without_a_project_is_the_union_it_always_was() -> None:
    """No `project_id` → the union across both agents, limited, no cursor."""
    router, agents = project_router(page=[Session(id="ses_should_not_appear", title="x")])
    try:
        core_session = await router.create_session(agent="nini", title="core")
        acp_session = await router.create_session(agent="acp", title="acp")

        union = await router.list_sessions(50)
        rows, has_more, cursor = await router.page_sessions(50)

        assert [row.id for row in rows] == [row.id for row in union]
        assert {row.id: row.agent for row in rows} == {
            core_session.id: "nini",
            acp_session.id: "acp",
        }
        assert (has_more, cursor) == (False, None)
        # Both agents were asked for their own page (no project id forwarded).
        assert agents["nini"].page_calls[-1]["project_id"] is None
        assert agents["acp"].page_calls[-1]["project_id"] is None
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_without_a_core_profile_projects_are_empty_not_an_error() -> None:
    """No core → no project store: `[]` and a false bit, never a 501."""
    router, _agents = project_router(with_core=False)
    try:
        assert await router.list_projects() == []
        assert router.projects_supported() is False
        assert await router.get_project("p1") is None
        # Nothing was cold-started just to answer "no projects".
        assert router.registry.running() == []
    finally:
        await router.stop()


# ---------------------------------------------------------------------------
# Runtime feature bits (§29 turn events, §34 checkpoints, §33 subagents):
# a router must forward what the agents it has **up** declare — its own `info()`
# is core's, so before this the multi-agent daemon advertised none of them.
# ---------------------------------------------------------------------------


class _CapableAgent(_PlainAgent):
    """A core-like runtime: declares §29/§34 and answers the read-only §33 reads."""

    capabilities = {
        "turn.events": True,
        "turn.checkpoint": True,
        "sessions.subagents": True,
    }

    async def subagent_summaries(self, parent_ids):  # type: ignore[override]
        return {
            str(parent_id): {
                "total": 1,
                "running": 0,
                "descendants": 1,
                "children": [{"id": f"{parent_id}_child", "status": "idle"}],
            }
            for parent_id in parent_ids
        }

    async def subagent_summary(self, parent_id):
        return {
            "total": 1,
            "running": 0,
            "descendants": 1,
            "children": [{"id": f"{parent_id}_child", "status": "idle"}],
        }


@pytest.mark.asyncio
async def test_runtime_feature_bits_follow_the_connected_core_profile() -> None:
    """a) core + acp: all three bits are on, even with the ACP agent as default."""
    router, _ = delivery_router([("acp", "stdio", _PlainAgent), ("nini", "core", _CapableAgent)])
    try:
        # No cold-start guess: nothing is advertised before anything is up.
        assert router.turn_events_supported() is False
        assert router.turn_checkpoint_supported() is False
        assert router.subagents_supported() is False
        # `start()` warms the default ACP agent *and* the configured core
        # (`_warm_core`), which is where the bits come from.
        await router.start()
        assert "nini" in router.registry.running()
        assert router.turn_events_supported() is True
        assert router.turn_checkpoint_supported() is True
        assert router.subagents_supported() is True
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_runtime_feature_bits_are_absent_without_a_core_profile() -> None:
    """b) a plain ACP agent only: all three bits are off (no guess, no lie)."""
    router, _ = delivery_router([("acp", "stdio", _PlainAgent)])
    try:
        await router.start()
        assert router.registry.running() == ["acp"]
        assert router.turn_events_supported() is False
        assert router.turn_checkpoint_supported() is False
        assert router.subagents_supported() is False
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_runtime_feature_bits_can_come_from_an_acp_agent() -> None:
    """c) only an ACP agent that declared them: its own "yes" is the answer."""
    router, _ = delivery_router([("acp", "stdio", _CapableAgent)])
    try:
        await router.start()
        assert router.turn_events_supported() is True
        assert router.turn_checkpoint_supported() is True
        assert router.subagents_supported() is True
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_subagent_summaries_route_to_the_agent_that_owns_the_parent() -> None:
    """The bit is only honest if the delegate actually reaches the owner."""
    router, _ = delivery_router([("acp", "stdio", _PlainAgent), ("nini", "core", _CapableAgent)])
    try:
        await router.start()
        core_session = await router.create_session(agent="nini", title="parent")
        acp_session = await router.create_session(agent="acp", title="plain")

        found = await router.subagent_summaries([core_session.id, acp_session.id, "ses_unbound"])
        assert set(found) == {core_session.id}
        assert found[core_session.id]["total"] == 1

        one = await router.subagent_summary(core_session.id)
        assert one["children"][0]["id"] == f"{core_session.id}_child"
    finally:
        await router.stop()


class _ScopeHistoryAgent(_FakeHistoryAgent):
    """Same rows, but the hook accepts ``scope`` and records it."""

    def __init__(self, agent_id: str) -> None:
        super().__init__(agent_id)
        self.scope_calls: list[str] = []

    async def remote_sessions(
        self,
        limit: int = 50,
        before: str | None = None,
        cwd: str | None = None,
        scope: str = "workspace",
    ) -> dict:
        self.scope_calls.append(scope)
        return await super().remote_sessions(limit, before=before, cwd=cwd)


@pytest.mark.asyncio
async def test_history_scope_is_routed_to_an_agent_that_accepts_it() -> None:
    agent = _ScopeHistoryAgent("alpha")
    specs = [AgentSpec(id="alpha", command=["true"], default=True, restart=False)]
    registry = AgentRegistry(specs, factory=lambda spec: agent)
    router = AgentRouter(registry, bindings=SessionBindings())
    try:
        await router.remote_sessions("alpha")
        await router.remote_sessions("alpha", scope="all")
        assert agent.scope_calls == ["workspace", "all"]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_history_scope_is_not_smuggled_into_a_hook_without_it() -> None:
    router, agents = history_router()
    try:
        await router.remote_sessions("alpha", scope="all")
        # The duck-typed hook has no `scope`: it is called the old way, not with
        # an unexpected kwarg (which would be a TypeError, not a 501).
        assert agents["alpha"].remote_calls == [None]
    finally:
        await router.stop()


# ---------------------------------------------------------------------------
# /api/info turn budgets: the router reports the core profile's configured §34
# numbers, and stays silent when no core profile is configured.
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_router_info_reports_core_turn_budgets(tmp_path) -> None:
    router = router_for("alpha", "beta")
    router.core_runtime = type(
        "_Core",
        (),
        {
            "info": lambda self: {
                "max_iterations": 12,
                "max_auto_continues": 2,
                "max_turn_steps": 42,
                "fallback_model": "fb/alt",
                "turn_budget_seconds": 900.0,
                "turn_budget_tokens": 250_000,
                "auto_continue_on_budget": False,
            }
        },
    )()
    try:
        info = router.info()
        assert info["max_iterations"] == 12
        assert info["max_auto_continues"] == 2
        assert info["max_turn_steps"] == 42
        assert info["fallback_model"] == "fb/alt"
        assert info["turn_budget_seconds"] == 900.0
        assert info["turn_budget_tokens"] == 250_000
        assert info["auto_continue_on_budget"] is False
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_router_info_without_a_core_profile_reports_no_budgets() -> None:
    router = router_for("alpha", "beta")
    try:
        await router.start()
        info = router.info()
        for key in (
            "max_iterations",
            "max_auto_continues",
            "max_turn_steps",
            "fallback_model",
            "turn_budget_seconds",
            "turn_budget_tokens",
            "auto_continue_on_budget",
        ):
            assert key not in info, f"no core profile must not invent {key}"
    finally:
        await router.stop()


# ---------------------------------------------------------------------------
# Paged reads: single-agent direct path + union limit/cursor
# ---------------------------------------------------------------------------

_PAGE_BASE = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)


def _page_row(session_id: str, seconds: float) -> Session:
    at = _PAGE_BASE + timedelta(seconds=seconds)
    return Session(id=session_id, title=session_id, created_at=at, updated_at=at)


def _page_key(row: Session) -> tuple[datetime, str]:
    return row.updated_at.astimezone(UTC), row.id


def _page_filter(rows: list[Session], before: Any) -> list[Session]:
    ordered = sorted(rows, key=_page_key, reverse=True)
    if before is None:
        return ordered
    if isinstance(before, datetime):
        return [row for row in ordered if row.updated_at < before]
    stamp, session_id = before
    moment = datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    boundary = (moment.astimezone(UTC), str(session_id))
    return [row for row in ordered if _page_key(row) < boundary]


class _PagedAgent:
    """Duck-typed runtime with its own keyset ``page_sessions``."""

    connected = True
    pid = None
    runtime_error = None
    capabilities: dict[str, Any] = {}

    def __init__(self, agent_id: str, rows: list[Session] | None = None) -> None:
        self.agent_id = agent_id
        self.rows = list(rows or [])
        self.page_calls: list[dict[str, Any]] = []
        self.list_calls: list[int] = []

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def list_sessions(self, limit: int = 50) -> list[Session]:
        self.list_calls.append(limit)
        return sorted(self.rows, key=_page_key, reverse=True)[:limit]

    async def page_sessions(
        self,
        limit: int = 50,
        before: Any = None,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
        project_id: str | None = None,
    ) -> tuple[list[Session], bool, Any]:
        self.page_calls.append(
            {
                "limit": limit,
                "before": before,
                "include_all": include_all,
                "parent_id": parent_id,
                "project_id": project_id,
            }
        )
        ordered = _page_filter(self.rows, before)
        window = ordered[: limit + 1]
        page = window[:limit]
        cursor = (page[-1].updated_at.astimezone(UTC).isoformat(), page[-1].id) if page else None
        return page, len(window) > limit, cursor

    async def get_session(self, session_id: str) -> Session:
        for row in self.rows:
            if row.id == session_id:
                return row
        raise KeyError(session_id)


class _ListOnlyAgent:
    """Duck-typed runtime with only ``list_sessions`` (no keyset cursor)."""

    connected = True
    pid = None
    runtime_error = None
    capabilities: dict[str, Any] = {}

    def __init__(
        self, agent_id: str, rows: list[Session] | None = None, *, ignore_limit: bool = False
    ) -> None:
        self.agent_id = agent_id
        self.rows = list(rows or [])
        self.ignore_limit = ignore_limit
        self.list_calls: list[tuple[int, Any]] = []

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def list_sessions(self, limit: int = 50, **_: Any) -> list[Session]:
        self.list_calls.append((limit, _.get("include_all")))
        ordered = sorted(self.rows, key=_page_key, reverse=True)
        return ordered if self.ignore_limit else ordered[:limit]

    async def get_session(self, session_id: str) -> Session:
        for row in self.rows:
            if row.id == session_id:
                return row
        raise KeyError(session_id)


def _agent_router(agents: dict[str, Any], *, default: str) -> AgentRouter:
    specs = [
        AgentSpec(
            id=agent_id,
            command=["true"],
            default=agent_id == default,
            restart=False,
        )
        for agent_id in agents
    ]
    registry = AgentRegistry(specs, factory=lambda spec: agents[spec.id])
    return AgentRouter(registry, bindings=SessionBindings())


async def _wake(router: AgentRouter, *agent_ids: str) -> None:
    await router.start()
    for agent_id in agent_ids:
        await router.ensure_agent(agent_id)


@pytest.mark.asyncio
async def test_paging_one_agent_asks_only_that_agent_and_forwards_limit_before() -> None:
    """`?agent=` direct: target runtime only, limit/before passed verbatim."""
    alpha = _PagedAgent(
        "alpha", [_page_row("ses_a3", 3), _page_row("ses_a2", 2), _page_row("ses_a1", 1)]
    )
    beta = _ListOnlyAgent("beta", [_page_row("ses_b1", 9)])

    async def forbidden(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("the other agent must never be listed for ?agent=alpha")

    beta.list_sessions = forbidden  # type: ignore[method-assign]
    router = _agent_router({"alpha": alpha, "beta": beta}, default="alpha")
    try:
        await _wake(router, "beta")

        rows, has_more, cursor = await router.page_sessions(2, agent_id="alpha")
        assert [row.id for row in rows] == ["ses_a3", "ses_a2"]
        assert has_more is True
        assert cursor == (_page_row("ses_a2", 2).updated_at.astimezone(UTC).isoformat(), "ses_a2")
        assert alpha.page_calls == [
            {
                "limit": 2,
                "before": None,
                "include_all": False,
                "parent_id": None,
                "project_id": None,
            }
        ]
        assert alpha.list_calls == []

        rows2, has_more2, cursor2 = await router.page_sessions(2, cursor, agent_id="alpha")
        assert [row.id for row in rows2] == ["ses_a1"]
        assert has_more2 is False and cursor2 is None
        assert alpha.page_calls[-1] == {
            "limit": 2,
            "before": cursor,
            "include_all": False,
            "parent_id": None,
            "project_id": None,
        }
        assert beta.list_calls == []
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_paging_one_list_only_agent_truncates_and_returns_a_real_cursor() -> None:
    alpha = _ListOnlyAgent(
        "alpha",
        [_page_row(f"ses_l{i}", i) for i in range(5)],
        ignore_limit=False,
    )
    router = _agent_router({"alpha": alpha}, default="alpha")
    try:
        await router.start()
        seen: list[str] = []
        before: Any = None
        pages: list[tuple[int, bool]] = []
        for _ in range(20):
            rows, has_more, cursor = await router.page_sessions(2, before, agent_id="alpha")
            seen += [row.id for row in rows]
            pages.append((len(rows), has_more))
            if not has_more:
                assert cursor is None
                break
            assert isinstance(cursor, tuple) and len(cursor) == 2
            before = cursor
        assert seen == [f"ses_l{i}" for i in reversed(range(5))]
        assert len(set(seen)) == 5
        assert pages == [(2, True), (2, True), (1, False)]
        assert alpha.list_calls[0][0] >= 3  # asked for limit+1 (target)
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_union_page_obeys_limit_and_pages_without_gaps_or_duplicates() -> None:
    """Union across a keyset agent and a list-only agent: limit+cursor exact."""
    shared = _PAGE_BASE + timedelta(seconds=2)
    alpha_rows = [
        _page_row("ses_a5", 5),
        Session(id="ses_a4", title="a4", updated_at=shared, created_at=shared),
        _page_row("ses_a2", 2),
        _page_row("ses_a0", 0),
    ]
    beta_rows = [
        _page_row("ses_b6", 6),
        Session(id="ses_b4", title="b4", updated_at=shared, created_at=shared),
        _page_row("ses_b3", 3),
        _page_row("ses_b1", 1),
    ]
    alpha = _PagedAgent("alpha", alpha_rows)
    beta = _ListOnlyAgent("beta", beta_rows)
    router = _agent_router({"alpha": alpha, "beta": beta}, default="alpha")
    try:
        await _wake(router, "beta")

        expected = [row.id for row in sorted(alpha_rows + beta_rows, key=_page_key, reverse=True)]
        # Same timestamp tie-break is id DESC: ses_b4 before ses_a4.
        assert expected.index("ses_b4") < expected.index("ses_a4")

        rows, has_more, cursor = await router.page_sessions(3)
        assert [row.id for row in rows] == expected[:3]
        assert has_more is True
        assert cursor == (rows[-1].updated_at.astimezone(UTC).isoformat(), rows[-1].id)
        # First page asked each agent at least limit+1 (not the whole list).
        assert alpha.page_calls[0]["limit"] == 4
        assert beta.list_calls[0][0] == 4

        seen = [row.id for row in rows]
        before: Any = cursor
        while has_more:
            rows, has_more, cursor = await router.page_sessions(3, before)
            seen += [row.id for row in rows]
            before = cursor
        assert seen == expected
        assert len(set(seen)) == len(expected)
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_union_page_handles_legacy_datetime_before_and_limit_clamp() -> None:
    alpha = _PagedAgent("alpha", [_page_row(f"ses_a{i}", i) for i in range(4)])
    router = _agent_router({"alpha": alpha}, default="alpha")
    try:
        await router.start()
        legacy = _PAGE_BASE + timedelta(seconds=2)
        rows, has_more, cursor = await router.page_sessions(10, legacy)
        assert [row.id for row in rows] == ["ses_a1", "ses_a0"]
        assert has_more is False and cursor is None
        # limit is clamped by the service (200); the router honours big pages too.
        assert len(await router.list_sessions(2)) == 2
        rows, has_more, _ = await router.page_sessions(200)
        assert len(rows) == 4 and has_more is False
    finally:
        await router.stop()


class _RawClockPagedAgent:
    """Keyset agent that keeps sub-millisecond raw timestamps (like core).

    The wire `Session` truncates `updated_at` to milliseconds, but the store
    compares its raw ISO text. A union cursor built from the wire form must not
    skip rows in the same millisecond.
    """

    connected = True
    pid = None
    runtime_error = None
    capabilities: dict[str, Any] = {}

    def __init__(self, agent_id: str, raw: list[tuple[str, str]]) -> None:
        self.agent_id = agent_id
        self.raw = dict(raw)
        self.page_calls: list[dict[str, Any]] = []

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def list_sessions(self, limit: int = 50) -> list[Session]:
        return [self._session(session_id) for session_id, _ in self._ordered()][:limit]

    def _session(self, session_id: str) -> Session:
        moment = datetime.fromisoformat(self.raw[session_id])
        return Session(
            id=session_id,
            title=session_id,
            created_at=moment,
            updated_at=moment,
        )

    def _ordered(self) -> list[tuple[str, str]]:
        return sorted(self.raw.items(), key=lambda item: (item[1], item[0]), reverse=True)

    async def page_sessions(
        self,
        limit: int = 50,
        before: Any = None,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
        project_id: str | None = None,
    ) -> tuple[list[Session], bool, Any]:
        self.page_calls.append({"limit": limit, "before": before})
        ordered = self._ordered()
        if isinstance(before, datetime):
            ordered = [item for item in ordered if item[1] < before.isoformat()]
        elif isinstance(before, tuple):
            stamp, session_id = before
            ordered = [
                item
                for item in ordered
                if item[1] < stamp or (item[1] == stamp and item[0] < session_id)
            ]
        window = ordered[: limit + 1]
        page = window[:limit]
        cursor = (page[-1][1], page[-1][0]) if page else None
        return [self._session(session_id) for session_id, _ in page], len(window) > limit, cursor

    async def get_session(self, session_id: str) -> Session:
        return self._session(session_id)


@pytest.mark.asyncio
async def test_union_paging_does_not_skip_rows_in_the_cursors_millisecond() -> None:
    """A core row with a later sub-ms raw instant must still appear on page 2."""
    stamp = _PAGE_BASE + timedelta(seconds=5)
    ms = stamp.replace(microsecond=123000)
    core = _RawClockPagedAgent(
        "core",
        {
            "ses_a": (ms + timedelta(microseconds=900)).isoformat(),
            "ses_b": (ms + timedelta(microseconds=100)).isoformat(),
        },
    )
    other = _ListOnlyAgent(
        "acp", [Session(id="ses_m", title="ses_m", updated_at=ms, created_at=ms)]
    )
    router = _agent_router({"core": core, "acp": other}, default="core")
    try:
        await _wake(router, "acp")
        seen: list[str] = []
        before: Any = None
        for _ in range(10):
            rows, has_more, cursor = await router.page_sessions(1, before)
            seen += [row.id for row in rows]
            if not has_more:
                break
            before = cursor
        assert seen == ["ses_m", "ses_b", "ses_a"]
        assert len(set(seen)) == 3
    finally:
        await router.stop()
