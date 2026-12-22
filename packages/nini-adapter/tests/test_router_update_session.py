"""`PATCH /api/sessions/{id}` behind the router: moving a session to a project.

The gap this file pins down: with two agents configured the daemon binds an
`AgentRouter`, which had no ``update_session`` — so ``{"cwd": …}`` answered
``501 cwd_unsupported`` even though the core profile underneath can move a
session perfectly well (``nini_core.runtime.SqliteRuntime.update_session``).
``routes.py`` decides that 501 from ``getattr(runtime, "update_session", None)``,
and a router without the hook looked exactly like an ancient single adapter.

What is asserted here, at the router seam:

* a core session's move is forwarded **verbatim** (the route's ``title=`` /
  ``cwd=`` keywords reach the owning agent unchanged);
* an ACP session (an agent with no hook) is refused with the typed
  ``501 cwd_unsupported``, and core is never asked to serve it;
* an unknown id stays a miss (``KeyError`` → the route's ``404 not_found``), not
  an answer from the default agent;
* the move lands in both durable files: ``agents.json`` keeps the binding and
  ``agent_sessions.json`` carries the new ``cwd``.

The HTTP half (200 / 501 / 404 over a live daemon) lives next to the route in
``apps/nini-service/tests/test_multi_agent_cwd.py``.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.errors import CwdUnsupported
from nini_adapter.registry import AgentRegistry
from nini_adapter.router import AgentRouter, SessionBindings
from nini_protocol import Session

pytestmark = pytest.mark.asyncio


class _CoreDouble:
    """The built-in profile as the router sees it: one session, move in place."""

    agent_id = "nini"
    connected = True
    pid = None
    runtime_error = None
    capabilities: dict[str, Any] = {}

    def __init__(self) -> None:
        self.rows: dict[str, Session] = {
            "ses_core": Session(id="ses_core", title="core", cwd="/tmp/old")
        }
        #: Every ``update_session`` call: (session id, the kwargs, verbatim).
        self.moves: list[tuple[str, dict[str, Any]]] = []

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    def subscribe(self):
        async def _gen():
            if False:  # pragma: no cover - an empty stream, never entered
                yield {}

        return _gen()

    async def get_session(self, session_id: str) -> Session:
        return self.rows[session_id]

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        return {"session": self.rows[session_id], "messages": [], "last_seq": 0}

    async def update_session(self, session_id: str, **fields: Any) -> Session:
        self.moves.append((session_id, dict(fields)))
        row = self.rows[session_id]
        if fields.get("title") is not None:
            row.title = fields["title"]
        if fields.get("cwd") is not None:
            row.cwd = fields["cwd"]
        return row


class _AcpDouble:
    """An ACP bridge: owns its workspace, so it has neither hook (a plain miss)."""

    agent_id = "acp"
    connected = True
    pid = None
    runtime_error = None
    capabilities: dict[str, Any] = {}

    def __init__(self) -> None:
        self.rows: dict[str, Session] = {"ses_acp": Session(id="ses_acp", title="acp")}

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    def subscribe(self):
        async def _gen():
            if False:  # pragma: no cover
                yield {}

        return _gen()

    async def get_session(self, session_id: str) -> Session:
        return self.rows[session_id]


def _settled_router(tmp_path: Path) -> tuple[AgentRouter, list[_CoreDouble], _AcpDouble]:
    cores: list[_CoreDouble] = []
    acp = _AcpDouble()

    def factory(spec: AgentSpec) -> Any:
        if spec.transport == "core":
            created = _CoreDouble()
            cores.append(created)
            return created
        return acp

    registry = AgentRegistry(
        [
            AgentSpec(id="nini", name="Nini", transport="core"),
            AgentSpec(id="acp", command=["true"], default=True, restart=False),
        ],
        factory=factory,
    )
    router = AgentRouter(registry, bindings=SessionBindings(tmp_path / "agents.json"))
    return router, cores, acp


async def test_core_session_move_is_forwarded_verbatim(tmp_path) -> None:
    """Only `cwd` is the agent's; `title` is adapter-local UI metadata (§35)."""
    router, cores, _acp = _settled_router(tmp_path)
    try:
        router.bindings.set("ses_core", "nini")
        moved = await router.update_session("ses_core", title="改", cwd="/tmp/new")
        assert cores, "the core profile must be started for the move"
        # The agent only hears about the move; the rename never leaves the daemon.
        assert cores[0].moves == [("ses_core", {"cwd": "/tmp/new"})]
        assert (moved.id, moved.cwd, moved.title) == ("ses_core", "/tmp/new", "改")
        # The router's own row is refreshed, so the very next list shows the move.
        assert router._sessions["ses_core"].cwd == "/tmp/new"
    finally:
        await router.stop()


async def test_snapshot_carries_the_pin_overlay(tmp_path) -> None:
    """A pinned row must come back pinned: `snapshot` used to skip `_overlay`.

    用户反馈（2026-12-10）：切换会话后顶部会话忽然不见。pin 是 adapter 的本地元数据，
    `list_sessions` / `get_session` 都会 overlay，只有 `snapshot` 漏了，于是客户端
    打开会话时把 `pinned_at` 覆盖成 null，置顶行从块里被过滤掉。
    """
    router, _cores, _acp = _settled_router(tmp_path)
    try:
        router.bindings.set("ses_core", "nini")
        pinned = await router.pin_session("ses_core", True)
        assert pinned.pinned_at is not None
        snap = await router.snapshot("ses_core")
        assert snap["session"].pinned_at is not None
    finally:
        await router.stop()


async def test_acp_session_move_is_a_typed_501_and_never_reaches_core(tmp_path) -> None:
    """A bridge owns its workspace: say so with 501 `cwd_unsupported`, not 500/200."""
    router, cores, acp = _settled_router(tmp_path)
    try:
        router.bindings.set("ses_acp", "acp")
        with pytest.raises(CwdUnsupported) as caught:
            await router.update_session("ses_acp", cwd="/tmp/new")
        assert caught.value.code == "cwd_unsupported"
        assert caught.value.http_status == 501
        # Nothing was rewritten, and core was not even started for this id.
        assert acp.rows["ses_acp"].cwd is None
        assert cores == []
    finally:
        await router.stop()


async def test_unknown_session_is_a_miss_not_a_default_agent_move(tmp_path) -> None:
    router, _cores, _acp = _settled_router(tmp_path)
    try:
        with pytest.raises(KeyError):
            await router.update_session("ses_nope", cwd="/tmp/new")
        # A 404 must not leave a routing promise behind.
        assert router.bindings.get("ses_nope") is None
    finally:
        await router.stop()


async def test_a_move_keeps_the_binding_and_writes_only_metadata(tmp_path) -> None:
    """Two files, two facts: `agents.json` routes, `agent_sessions.json` is UI only."""
    router, _cores, _acp = _settled_router(tmp_path)
    path = tmp_path / "agents.json"
    try:
        router.bindings.set("ses_core", "nini")
        await router.update_session("ses_core", cwd="/tmp/new")

        assert json.loads(path.read_text(encoding="utf-8")) == {"ses_core": "nini"}
        cache = json.loads((tmp_path / "agent_sessions.json").read_text(encoding="utf-8"))
        stored = cache["sessions"]["ses_core"]
        # `cwd` belongs to the agent now: a move is not a local row snapshot.
        assert "cwd" not in stored
        assert set(stored) <= {"id", "agent", "pinned_at", "title_override", "model"}
        assert stored["agent"] == "nini"
        # And the in-memory row a list serves agrees with the move.
        assert router._sessions["ses_core"].cwd == "/tmp/new"
    finally:
        await router.stop()


async def test_a_title_only_patch_on_an_agent_without_the_hook_still_renames(tmp_path) -> None:
    """Gaining this hook must not turn §35's plain rename into `cwd_unsupported`."""

    class _RenameAcp(_AcpDouble):
        async def rename_session(self, session_id: str, title: str) -> Session:
            self.rows[session_id].title = title
            return self.rows[session_id]

    acp = _RenameAcp()
    registry = AgentRegistry(
        [AgentSpec(id="acp", command=["true"], default=True, restart=False)],
        factory=lambda spec: acp,
    )
    router = AgentRouter(registry, bindings=SessionBindings())
    try:
        router.bindings.set("ses_acp", "acp")
        renamed = await router.update_session("ses_acp", title="新名字", cwd=None)
        assert renamed.title == "新名字"
        assert acp.rows["ses_acp"].cwd is None  # a rename moves nothing
    finally:
        await router.stop()


async def test_a_move_is_routed_to_an_agent_that_declares_the_hook(tmp_path) -> None:
    """A non-core agent with `update_session` serves the move through the router."""

    class _MovableAcp(_AcpDouble):
        async def update_session(self, session_id: str, **fields: Any) -> Session:
            row = self.rows[session_id]
            if fields.get("cwd") is not None:
                row.cwd = fields["cwd"]
            return row

    acp = _MovableAcp()
    registry = AgentRegistry(
        [AgentSpec(id="acp", command=["true"], default=True, restart=False)],
        factory=lambda spec: acp,
    )
    router = AgentRouter(registry, bindings=SessionBindings())
    try:
        router.bindings.set("ses_acp", "acp")
        moved = await router.update_session("ses_acp", cwd="/tmp/new")
        assert moved.cwd == "/tmp/new"
        assert acp.rows["ses_acp"].cwd == "/tmp/new"
    finally:
        await router.stop()


async def test_a_rename_on_the_core_profile_persists_in_the_agent(tmp_path) -> None:
    """Nini's own rename must not live only in the adapter cache.

    用户反馈（2026-12-09）：改名后标题「有时旧、有时新」。原因是 core 会话的标题只写
    进 `agent_sessions.json` 的 override，agent 自己的库里仍是旧名——任何走 agent 行
    的读取路径（或另一个客户端）都会拿回旧名。core 是 daemon 自己的库，改名就应当
    落进去；外部 agent 仍然只存 override。
    """

    class _CoreDouble(_AcpDouble):
        transport = "core"
        agent_id = "nini"

        def __init__(self) -> None:
            super().__init__()
            self.rows["ses_core"] = Session(id="ses_core", title="旧名字")
            self.renamed: list[tuple[str, str]] = []

        async def rename_session(self, session_id: str, title: str) -> Session:
            self.renamed.append((session_id, title))
            self.rows[session_id].title = title
            return self.rows[session_id]

    core = _CoreDouble()
    spec = AgentSpec(id="nini", command=["true"], default=True, restart=False)
    spec.transport = "core"
    registry = AgentRegistry([spec], factory=lambda _spec: core)
    router = AgentRouter(registry, bindings=SessionBindings())
    try:
        router.bindings.set("ses_core", "nini")
        await registry.acquire("nini")
        renamed = await router.rename_session("ses_core", "  新名字  ")
        assert renamed.title == "新名字"
        assert core.renamed == [("ses_core", "新名字")], "the core row keeps the title"
    finally:
        await router.stop()
