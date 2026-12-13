"""T833 — the router can file a session into the echo bucket (the visitor area).

The bug: `AgentRouter.create_session` took ``(title, cwd, model, *, agent)`` and
forwarded only the first three, so `project_marker="echo"` — the filing that
makes a row guest-visible — died at the seam. T828's seeder therefore skipped
every multi-agent install ("this runtime cannot file a row into the echo
bucket"), and T812's guest fallback quietly created a *default agent* session
instead of an echo one. Same root cause, two symptoms.

What this file pins:

* the marker/owner/engine keywords are forwarded to a core profile (the only
  runtime that owns the bucket) and the row is bound to it, so the next prompt
  routes back to the same store;
* an agent that never declared those keywords (the ACP bridge, a stock adapter
  proxy) is *not* sent them — the wire protocol is unchanged;
* a daemon with no ``transport = "core"`` profile refuses ``echo`` loudly
  instead of writing a session that no guest could ever see;
* `echo_supported()` is the router's own answer to "can this daemon host the
  visitor area", and it is what the service asks before seeding or falling back.
"""

from __future__ import annotations

import asyncio
import sys
from collections.abc import AsyncIterator
from typing import Any

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.errors import EchoUnsupported
from nini_adapter.registry import AgentRegistry
from nini_adapter.router import ECHO_ENGINE, AgentRouter, SessionBindings
from nini_protocol import Session

HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Session

LABEL = sys.argv[1]


class Echo(AdapterServer):
    def __init__(self):
        super().__init__(name=LABEL, version="1.0.0")
        self.rows = {}

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_{LABEL}_{len(self.rows)}", title=title or LABEL)
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "m1"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


asyncio.run(Echo().run_stdio())
"""


def external(label: str, *, default: bool = False) -> AgentSpec:
    return AgentSpec(
        command=[sys.executable, "-c", HANDLER, label],
        id=label,
        name=label.upper(),
        default=default,
        restart=False,
    )


def core(label: str = "nini", *, default: bool = False) -> AgentSpec:
    return AgentSpec(id=label, name=label.title(), transport="core", default=default)


class FakeCore:
    """The daemon's own store, cut down to what the create path touches.

    It deliberately mirrors `nini_service.core_agent.CoreAgentRuntime`, **not**
    `SqliteRuntime`: the point under test is the router forwarding the keyword
    names, and this double records exactly what reached the store.
    """

    kind = "core"

    def __init__(self, spec: AgentSpec) -> None:
        self.spec = spec
        self.kwargs: list[dict[str, Any]] = []
        self.rows: dict[str, Session] = {}
        self.started = 0

    @property
    def agent_id(self) -> str:
        return self.spec.id

    @property
    def connected(self) -> bool:
        """The in-process store cannot lose a handshake (same as CoreAgentRuntime)."""
        return True

    async def start(self) -> None:
        self.started += 1

    async def stop(self) -> None:
        return None

    async def subscribe(self) -> AsyncIterator[dict[str, Any]]:
        while True:
            await asyncio.sleep(3600)
            yield {}  # pragma: no cover - the pump is cancelled by `stop()`

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
        *,
        agent: str | None = None,
        project_marker: str | None = None,
        owner_code_id: str | None = None,
    ) -> Session:
        self.kwargs.append(
            {
                "title": title,
                "cwd": cwd,
                "model": model,
                "agent": agent,
                "project_marker": project_marker,
                "owner_code_id": owner_code_id,
            }
        )
        echo = agent == ECHO_ENGINE
        session = Session(
            id=f"ses_core_{len(self.rows)}",
            title=title or "New session",
            agent=None if echo else agent,
            engine=ECHO_ENGINE if echo else "nini",
        )
        self.rows[session.id] = session
        return session

    async def get_session(self, session_id: str) -> Session:
        return self.rows[session_id]

    async def list_sessions(self, limit: int = 50) -> list[Session]:
        return list(self.rows.values())[:limit]


def router_for(*specs: AgentSpec, core_holder: list[FakeCore] | None = None) -> AgentRouter:
    holder = core_holder if core_holder is not None else []

    def factory(spec: AgentSpec) -> Any:
        if spec.transport == "core":
            fake = FakeCore(spec)
            holder.append(fake)
            return fake
        from nini_adapter.remote import RemoteRuntime

        return RemoteRuntime(spec, workspace=None)

    registry = AgentRegistry(specs, factory=factory)
    return AgentRouter(registry, bindings=SessionBindings(None))


@pytest.mark.asyncio
async def test_echo_marker_reaches_the_core_store_and_binds_there() -> None:
    """`project_marker` used to be dropped: T828's seed became a plain session."""
    store: list[FakeCore] = []
    router = router_for(core(default=True), external("alpha"), core_holder=store)
    try:
        session = await router.create_session(
            title="访客区",
            cwd=None,
            model=None,
            agent=ECHO_ENGINE,
            project_marker=ECHO_ENGINE,
            owner_code_id=None,
        )
        fake = store[0]
        assert fake.kwargs == [
            {
                "title": "访客区",
                "cwd": None,
                "model": None,
                "agent": "echo",
                "project_marker": "echo",
                "owner_code_id": None,
            }
        ], "both halves of the filing must survive the router"
        assert session.engine == ECHO_ENGINE
        # Bound to the core profile: the next prompt must route back to the
        # store the row actually lives in, not to the default agent.
        assert router.bindings.get(session.id) == "nini"
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_the_visitor_area_is_always_created_on_core() -> None:
    """`project_marker="echo"` names a *store*, so the router overrides the agent."""
    store: list[FakeCore] = []
    router = router_for(external("alpha", default=True), core(), core_holder=store)
    try:
        session = await router.create_session(
            title="shared", project_marker=ECHO_ENGINE, agent="alpha"
        )
        assert store and store[0].kwargs[0]["project_marker"] == "echo"
        assert router.bindings.get(session.id) == "nini"
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_owner_code_id_is_forwarded_for_a_guest_session() -> None:
    store: list[FakeCore] = []
    router = router_for(core(default=True), external("alpha"), core_holder=store)
    try:
        await router.create_session(
            title="guest work", agent="nini", project_marker=ECHO_ENGINE, owner_code_id="code-A"
        )
        assert store[0].kwargs[0]["owner_code_id"] == "code-A"
        assert store[0].kwargs[0]["agent"] is None, "only the echo engine marker is forwarded"
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_an_external_agent_never_receives_the_new_keywords() -> None:
    """The ACP protocol is unchanged: an agent is only sent what it declares."""
    router = router_for(external("alpha", default=True), core())
    try:
        session = await router.create_session(title="plain", agent="alpha")
        assert (session.agent, session.engine) == ("alpha", None)
        # Its `sessions.create` has no notion of projects; the row is the
        # agent's own and the marker is dropped with a warning instead of a 500.
        other = await router.create_session(title="filed", agent="alpha", project_marker="proj-1")
        assert other.agent == "alpha"
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_echo_without_a_core_profile_is_refused_not_misfiled() -> None:
    """No core profile ⇒ no store ⇒ nowhere to put a guest-visible row."""
    router = router_for(external("alpha", default=True), external("beta"))
    try:
        assert router.echo_supported() is False
        with pytest.raises(EchoUnsupported) as caught:
            await router.create_session(title="访客区", agent=ECHO_ENGINE, project_marker="echo")
        assert caught.value.code == "echo_unsupported"
        assert caught.value.http_status == 501
        assert await router.list_sessions() == [], "nothing was written"
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_echo_supported_follows_the_core_profile() -> None:
    two = router_for(core(default=True), external("alpha"))
    only = router_for(external("alpha", default=True), external("beta"))
    try:
        assert two.echo_supported() is True
        assert only.echo_supported() is False
    finally:
        await two.stop()
        await only.stop()


@pytest.mark.asyncio
async def test_a_pre_t833_call_shape_still_works() -> None:
    """Backward compatibility: no marker, no keyword, byte-identical behaviour."""
    router = router_for(external("alpha", default=True), core())
    try:
        session = await router.create_session("plain title", None, None)
        assert session.agent == "alpha"
        again = await router.create_session(title="t", cwd=None, model=None, agent="alpha")
        assert again.agent == "alpha"
    finally:
        await router.stop()
