"""A sleeping agent's sessions stay listed — and stay usable — across a restart.

The bug: `AgentRouter._sessions` was memory only, so a daemon restart emptied it
and every session of an agent that was not currently up disappeared from
``GET /api/sessions``. The user's history looked deleted until something woke
the agent (one ``GET /api/agents/<id>/sessions`` was enough to bring it back).

The fix under test is a **row cache on disk** (``<home>/agent_sessions.json``)
with three promises:

* a sleeping agent's rows are listed without cold-starting it;
* a live agent's rows always win over the cache;
* a cached row can still be opened and prompted — ``_use`` warms its agent.

Everything here uses duck-typed runtimes (not child processes) so "was the agent
started?" is an exact number, not an inference from timing.
"""

from __future__ import annotations

import json
import logging
from typing import Any

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.router import AgentRouter, SessionBindings
from nini_adapter.session_cache import LIMIT, SessionRowCache
from nini_protocol import Session


class _SleepyAgent:
    """In-process agent: rows in a dict, and every lifecycle call counted.

    ``started`` / ``starts`` are shared through the factory so the test can say
    "listing this row started the agent zero times" as a number.
    """

    connected = True
    pid = None
    capabilities: dict[str, Any] = {}
    runtime_error = None

    def __init__(self, agent_id: str, rows: dict[str, dict[str, Any]] | None = None) -> None:
        self.agent_id = agent_id
        self.rows: dict[str, Session] = {
            key: Session.model_validate(value) for key, value in (rows or {}).items()
        }
        self.starts = 0
        self.gets: list[str] = []
        self.prompts: list[tuple[str, str]] = []
        self.listed = 0

    async def start(self) -> None:
        self.starts += 1

    async def stop(self) -> None:
        return None

    async def list_sessions(self, limit: int = 50) -> list[Session]:
        self.listed += 1
        return list(self.rows.values())[:limit]

    async def create_session(
        self, *, title: str | None = None, cwd: str | None = None, model: str | None = None
    ) -> Session:
        # A deterministic clock: rows need a stable `updated_at` for the tests
        # that check ordering/eviction.
        row = Session(
            id=f"ses_{self.agent_id}_{len(self.rows)}",
            title=title or f"{self.agent_id} session",
            cwd=cwd,
            model=model,
            updated_at=_stamp(len(self.rows) + 1),
        )
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id: str) -> Session:
        self.gets.append(session_id)
        row = self.rows.get(session_id)
        if row is None:
            raise KeyError(session_id)
        return row

    async def delete_session(self, session_id: str) -> None:
        await self.get_session(session_id)
        self.rows.pop(session_id)

    async def prompt(
        self,
        session_id: str,
        text: str,
        *,
        client_request_id: str | None = None,
        attachments: list[Any] | None = None,
    ) -> str:
        self.prompts.append((session_id, text))
        return f"m_{session_id}"


def _stamp(index: int) -> str:
    """A fixed, increasing ISO-8601 instant (the wire format sorts as a string)."""
    return f"2026-01-{index // 24 + 1:02d}T{index % 24:02d}:00:00.000Z"


class _Harness:
    """One home on disk; each :meth:`router` call is a fresh daemon boot."""

    def __init__(self, home: Any) -> None:
        self.home = home
        self.agents: dict[str, _SleepyAgent] = {}
        self.rows: dict[str, dict[str, dict[str, Any]]] = {}
        self.boots = 0
        self.registries: list[AgentRegistry] = []

    def feed(self, agent_id: str, rows: dict[str, dict[str, Any]]) -> None:
        """What the *agent's own store* holds on the next boot."""
        self.rows[agent_id] = rows

    def make(self, *agent_ids: str) -> tuple[AgentRouter, list[_SleepyAgent]]:
        """Boot a new router over the same ``$NINI_HOME`` (a daemon restart)."""
        self.boots += 1
        created: list[_SleepyAgent] = []

        def factory(spec: AgentSpec) -> _SleepyAgent:
            agent = _SleepyAgent(spec.id, self.rows.get(spec.id))
            self.agents[spec.id] = agent
            created.append(agent)
            return agent

        specs = [
            AgentSpec(id=agent_id, command=["true"], default=index == 0)
            for index, agent_id in enumerate(agent_ids)
        ]
        registry = AgentRegistry(specs, factory=factory)
        self.registries.append(registry)
        router = AgentRouter(registry, bindings=SessionBindings(self.home / "agents.json"))
        return router, created

    def cache_file(self) -> Any:
        return self.home / "agent_sessions.json"

    def cache(self) -> Any:
        return json.loads(self.cache_file().read_text(encoding="utf-8"))


@pytest.fixture
def harness(tmp_path: Any) -> _Harness:
    return _Harness(tmp_path)


def _row(session_id: str, *, title: str, agent: str | None = None, stamp: int = 1) -> dict:
    row = {
        "id": session_id,
        "title": title,
        "status": "idle",
        "updated_at": _stamp(stamp),
    }
    if agent is not None:
        row["agent"] = agent
    return row


# ---------------------------------------------------------------------------
# 1. survive a restart without waking the agent
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_sleeping_agents_sessions_survive_a_router_restart(harness: _Harness) -> None:
    first, agents = harness.make("opencode")
    try:
        await first.start()
        one = await first.create_session(title="first", agent="opencode")
        two = await first.create_session(title="second", agent="opencode")
    finally:
        await first.stop()

    assert harness.cache_file().exists()

    # A fresh daemon over the same home: nothing is running yet.
    second, created = harness.make("opencode")
    try:
        assert second.registry.running() == []
        rows = await second.list_sessions()
        assert {row.id for row in rows} == {one.id, two.id}
        assert {row.title for row in rows} == {"first", "second"}
        # The whole point: listing did not cold-start the agent to do it.
        assert created == []  # the factory was never even asked for a runtime
        assert second.registry.running() == []
    finally:
        await second.stop()


# ---------------------------------------------------------------------------
# 2. the live agent is the source of truth
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_live_agents_rows_override_the_cache(harness: _Harness) -> None:
    first, _agents = harness.make("opencode")
    try:
        await first.start()
        await first.create_session(title="stale title", agent="opencode")
        session_id = next(iter(first._sessions))
    finally:
        await first.stop()

    # On the next boot the agent reports the same id with a newer title (a rename
    # made while the daemon was down, say).
    harness.feed("opencode", {session_id: _row(session_id, title="fresh title", stamp=9)})
    second, created = harness.make("opencode")
    try:
        await second.registry.acquire("opencode")  # the agent is up again
        second.registry.release("opencode")
        rows = await second.list_sessions()
        assert [(row.id, row.title) for row in rows] == [(session_id, "fresh title")]
        # And the cache converged on the live row for the next restart.
        assert harness.cache()["sessions"][session_id]["title"] == "fresh title"
        assert created and created[0].listed == 1
    finally:
        await second.stop()


# ---------------------------------------------------------------------------
# 3. deletion is durable
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_deleting_a_session_drops_its_cached_row(harness: _Harness) -> None:
    first, _agents = harness.make("opencode")
    try:
        await first.start()
        keep = await first.create_session(title="keep", agent="opencode")
        gone = await first.create_session(title="gone", agent="opencode")
        await first.delete_session(gone.id)

        cached = harness.cache()["sessions"]
        assert gone.id not in cached
        assert keep.id in cached
        assert first.bindings.get(gone.id) is None
    finally:
        await first.stop()

    second, _created = harness.make("opencode")
    try:
        assert [row.id for row in await second.list_sessions()] == [keep.id]
        assert gone.id not in harness.cache()["sessions"]
    finally:
        await second.stop()


# ---------------------------------------------------------------------------
# 4. the cap
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_the_cache_is_capped_at_500_by_updated_at(tmp_path: Any) -> None:
    cache = SessionRowCache(tmp_path / "agent_sessions.json")
    total = LIMIT + 20
    for index in range(total):
        cache.put(Session(id=f"ses_{index:04d}", title=f"t{index}", updated_at=_stamp(index)))

    assert len(cache) == LIMIT
    kept = json.loads((tmp_path / "agent_sessions.json").read_text(encoding="utf-8"))["sessions"]
    assert len(kept) == LIMIT
    # The 20 oldest instants were evicted, the newest row survived.
    assert f"ses_{total - 1:04d}" in kept
    assert f"ses_{total - LIMIT - 1:04d}" not in kept
    assert f"ses_{total - LIMIT:04d}" in kept

    # A reboot keeps the same window instead of resurrecting the evicted rows.
    again = SessionRowCache(tmp_path / "agent_sessions.json")
    assert len(again) == LIMIT
    assert f"ses_{total - LIMIT - 1:04d}" not in again


# ---------------------------------------------------------------------------
# 5. a corrupt file is not a boot failure
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_corrupt_cache_file_is_ignored_with_a_warning(
    harness: _Harness, caplog: pytest.LogCaptureFixture
) -> None:
    harness.home.mkdir(parents=True, exist_ok=True)
    harness.cache_file().write_text("{not json at all", encoding="utf-8")

    with caplog.at_level(logging.WARNING, logger="nini_adapter.session_cache"):
        router, created = harness.make("opencode")
        try:
            assert await router.list_sessions() == []
            assert router._sessions == {}  # nothing half-loaded
            assert created == []
        finally:
            await router.stop()

    assert any("ignoring unreadable session cache" in record.message for record in caplog.records)

    # A structurally wrong file is ignored the same way.
    harness.cache_file().write_text(json.dumps({"sessions": ["nope"]}), encoding="utf-8")
    router, _created = harness.make("opencode")
    try:
        assert await router.list_sessions() == []
    finally:
        await router.stop()

    # ... and the daemon keeps working: a new session is remembered again.
    router, _created = harness.make("opencode")
    try:
        await router.start()
        fresh = await router.create_session(title="after corruption", agent="opencode")
        assert [row.id for row in await router.list_sessions()] == [fresh.id]
        assert fresh.id in harness.cache()["sessions"]
    finally:
        await router.stop()


# ---------------------------------------------------------------------------
# 6. a cached row can be opened (the agent is warmed for it)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_get_session_on_a_cached_row_warms_its_agent_and_forwards(
    harness: _Harness,
) -> None:
    first, _agents = harness.make("opencode")
    try:
        await first.start()
        row = await first.create_session(title="reopen me", agent="opencode")
    finally:
        await first.stop()

    harness.feed("opencode", {row.id: _row(row.id, title="reopen me", stamp=1)})
    second, created = harness.make("opencode")
    try:
        assert await second.list_sessions()  # listed from the cache, agent asleep
        assert created == []

        fresh = await second.get_session(row.id)  # now it must warm the agent
        assert fresh.id == row.id and fresh.agent == "opencode"
        assert len(created) == 1
        assert created[0].starts == 1  # exactly one cold start for the route
        assert created[0].gets == [row.id]  # and the read was forwarded to it
    finally:
        await second.stop()


# ---------------------------------------------------------------------------
# 7. a cached row can be prompted
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_prompt_on_a_cached_row_is_routed_to_the_owning_agent(
    harness: _Harness,
) -> None:
    first, _agents = harness.make("opencode", "other")
    try:
        await first.start()
        row = await first.create_session(title="continue me", agent="opencode")
    finally:
        await first.stop()

    harness.feed("opencode", {row.id: _row(row.id, title="continue me", stamp=1)})
    second, created = harness.make("opencode", "other")
    try:
        await second.list_sessions()
        await second.prompt(row.id, "still here")
        assert [(agent.agent_id, agent.prompts) for agent in created] == [
            ("opencode", [(row.id, "still here")])
        ]
        # The default agent was not started just because it is the default.
        assert second.registry.running() == ["opencode"]
    finally:
        await second.stop()


# ---------------------------------------------------------------------------
# 8. the index carries no conversation
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_the_cache_never_stores_message_bodies(harness: _Harness) -> None:
    router, agents = harness.make("opencode")
    try:
        await router.start()
        row = await router.create_session(title="secret chat", agent="opencode")
        await router.prompt(row.id, "the api key is hunter2")
        await router.get_session(row.id)
        assert agents[0].prompts == [(row.id, "the api key is hunter2")]
        assert agents[0].gets == [row.id]
    finally:
        await router.stop()

    raw = harness.cache_file().read_text(encoding="utf-8")
    assert "hunter2" not in raw
    for forbidden in ("content", "parts", "attachments", "messages", "text"):
        assert f'"{forbidden}"' not in raw
    # Exactly the list fields, nothing else.
    stored = json.loads(raw)["sessions"][row.id]
    assert set(stored) <= {
        "id",
        "title",
        "status",
        "updated_at",
        "agent",
        "cwd",
        "project_id",
        "path",
        "pinned_at",
    }
    assert stored["agent"] == "opencode"


# ---------------------------------------------------------------------------
# 9. cache and bindings disagree (extra guard, the question the bug left open)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_cached_row_without_a_binding_still_routes_to_its_cached_agent(
    harness: _Harness,
) -> None:
    """Belt and braces: ``agents.json`` lost the key, the row cache still knows.

    The row's ``agent`` was stamped by the router when that agent claimed it, so
    routing by it is a fact recovery — never "whichever profile is default now".
    """
    first, _agents = harness.make("opencode", "other")
    try:
        await first.start()
        row = await first.create_session(title="orphan", agent="opencode")
    finally:
        await first.stop()

    # Simulate a truncated/lost routing map: the row survives, the binding does not.
    (harness.home / "agents.json").write_text("{}", encoding="utf-8")
    harness.feed("opencode", {row.id: _row(row.id, title="orphan", stamp=1)})

    second, created = harness.make("opencode", "other")
    try:
        assert [item.id for item in await second.list_sessions()] == [row.id]
        assert second.bindings.get(row.id) is None  # listing binds nothing

        await second.prompt(row.id, "reconnected")
        assert [(agent.agent_id, agent.prompts) for agent in created] == [
            ("opencode", [(row.id, "reconnected")])
        ]
        assert second.bindings.get(row.id) == "opencode"  # the route re-materialised it
        assert json.loads((harness.home / "agents.json").read_text()) == {row.id: "opencode"}
    finally:
        await second.stop()
