"""Several agents in one daemon: lazy start, isolation, idle reaping (ADR-0006)."""

from __future__ import annotations

import sys

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.errors import AdapterConfigError
from nini_adapter.registry import AgentRegistry, UnknownAgent, registry_from_config

# One tiny agent, parameterised by name from argv: enough of §25 to prove two of
# them are genuinely two processes with two separate session sets.
HANDLER = r"""
import sys

from nini_adapter import AdapterServer
from nini_protocol import Message, Session

LABEL = sys.argv[1]


class Tiny(AdapterServer):
    def __init__(self):
        super().__init__(name=LABEL, version="1.0.0")
        self.rows = {f"ses_{LABEL}": Session(id=f"ses_{LABEL}", title=LABEL, status="idle")}

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        raise NotImplementedError

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return [Message(id=f"m_{LABEL}", session=session_id, role="user", content=LABEL)]

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        raise NotImplementedError

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return None


import asyncio

asyncio.run(Tiny().run_stdio())
"""


def spec(label: str, *, default: bool = False) -> AgentSpec:
    return AgentSpec(
        command=[sys.executable, "-c", HANDLER, label],
        id=label,
        name=label.upper(),
        default=default,
        restart=False,
    )


@pytest.mark.asyncio
async def test_acquire_starts_only_the_agent_that_was_asked_for() -> None:
    registry = AgentRegistry([spec("alpha", default=True), spec("beta")])
    assert registry.running() == []

    runtime = await registry.acquire("beta")
    try:
        # Name proves which process answered, not which profile we hoped for.
        assert runtime.name == "beta"
        assert registry.running() == ["beta"]
        assert registry.describe()["default"] == "alpha"
    finally:
        registry.release("beta")
        await registry.aclose()


@pytest.mark.asyncio
async def test_two_agents_coexist_with_separate_sessions() -> None:
    """The whole point of ADR-0006: two processes, two session sets, one daemon."""
    registry = AgentRegistry([spec("alpha", default=True), spec("beta")])
    try:
        one = await registry.acquire("alpha")
        two = await registry.acquire("beta")
        assert one.pid != two.pid

        alpha_sessions = await one.list_sessions()
        beta_sessions = await two.list_sessions()
        assert [row.id for row in alpha_sessions] == ["ses_alpha"]
        assert [row.id for row in beta_sessions] == ["ses_beta"]

        items = {item["id"]: item for item in registry.describe()["items"]}
        assert items["alpha"]["running"] and items["beta"]["running"]
        assert items["alpha"]["name"] == "ALPHA"
        assert items["alpha"]["default"] is True
    finally:
        await registry.aclose()


@pytest.mark.asyncio
async def test_reap_stops_only_idle_released_agents() -> None:
    tick = [1000.0]
    registry = AgentRegistry(
        [spec("alpha", default=True), spec("beta")],
        idle_timeout=60.0,
        clock=lambda: tick[0],
    )
    try:
        await registry.acquire("alpha")
        await registry.acquire("beta")
        registry.release("alpha")
        # `beta` is still held: a reap after the timeout must not kill a turn.
        tick[0] += 300.0
        assert await registry.reap() == ["alpha"]
        assert registry.running() == ["beta"]

        # `release` bumps `last_used`, so idleness has to elapse again.
        registry.release("beta")
        tick[0] += 300.0
        assert await registry.reap() == ["beta"]
        assert registry.running() == []
    finally:
        await registry.aclose()


@pytest.mark.asyncio
async def test_reap_keeps_an_agent_used_recently() -> None:
    tick = [1000.0]
    registry = AgentRegistry(
        [spec("alpha", default=True)], idle_timeout=60.0, clock=lambda: tick[0]
    )
    try:
        await registry.acquire("alpha")
        registry.release("alpha")
        tick[0] += 30.0
        assert await registry.reap() == []
        assert registry.running() == ["alpha"]
    finally:
        await registry.aclose()


def test_unknown_agent_names_the_configured_ones() -> None:
    registry = AgentRegistry([spec("alpha", default=True), spec("beta")])
    with pytest.raises(UnknownAgent) as excinfo:
        registry.spec("gamma")
    assert "alpha, beta" in str(excinfo.value)


def test_empty_profile_list_is_a_config_error() -> None:
    with pytest.raises(AdapterConfigError):
        AgentRegistry([])


def test_none_means_the_default_agent() -> None:
    registry = AgentRegistry([spec("alpha"), spec("beta", default=True)])
    assert registry.spec(None).id == "beta"
    assert registry.describe()["default"] == "beta"


def test_registry_from_config_reads_the_profiles(tmp_path, monkeypatch) -> None:
    """`[[runtime.agents]]` → a registry; outside adapter mode → `None`."""
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.toml").write_text(
        '[runtime]\nkind = "adapter"\ndefault = "beta"\n\n'
        '[[runtime.agents]]\nid = "alpha"\ncommand = ["echo-a"]\n\n'
        '[[runtime.agents]]\nid = "beta"\nname = "Beta"\ncommand = ["echo-b"]\n',
        encoding="utf-8",
    )
    registry = registry_from_config(home=home, environ={})
    assert registry is not None
    assert [spec.id for spec in registry.specs] == ["alpha", "beta"]
    assert registry.default_spec().id == "beta"
    assert registry.default_spec().label == "Beta"
    # Nothing was started: profiles are cheap, processes are not.
    assert registry.running() == []

    (home / "config.toml").write_text('[runtime]\nkind = "core"\n', encoding="utf-8")
    assert registry_from_config(home=home, environ={}) is None


def test_describe_renders_pending_auth_for_an_external_agent_only() -> None:
    """`/api/agents` carries the login block, and `null` for everyone else."""
    registry = AgentRegistry([spec("alpha"), spec("beta")])
    pending = {
        "required": True,
        "url": "https://www.workbuddy.cn/login?state=abc",
        "method": "internal",
        "provider": "external",
        "at": "2026-12-07T10:00:00.000Z",
    }
    registry.auth_lookup = lambda agent_id: pending if agent_id == "alpha" else None
    rows = {item["id"]: item for item in registry.describe()["items"]}
    assert rows["alpha"]["auth"] == {
        "required": True,
        "url": "https://www.workbuddy.cn/login?state=abc",
        "method": "internal",
        "provider": "external",
    }
    assert rows["beta"]["auth"] is None


def test_describe_core_row_is_always_null_even_with_a_lookup() -> None:
    """The built-in runtime never needs a browser login, so its row stays `null`."""
    registry = AgentRegistry([AgentSpec(id="nini", name="Nini", transport="core", default=True)])
    registry.auth_lookup = lambda _agent_id: {
        "required": True,
        "url": "https://example.invalid/login",
    }
    item = registry.describe()["items"][0]
    assert item["auth"] is None
