"""HTTP surface for `/loop` — supervised loop mode (core only).

What this file proves, in order:

* the four endpoints exist and answer the documented status codes (201 / 200 /
  200 / 200, with 409 / 422 / 501 for the refusals);
* an unacknowledged start is refused **before** any state or tool bypass exists;
* the bypass is real while a run is live and gone the moment it is stopped —
  this is the whole risk of the feature, so it is asserted against the engine's
  own ``permissions`` (``needs_approval("bash")``), not a mock;
* a *paused* run (a restart restores it as paused) resumes only on request, and
  resuming a running run is a 409 rather than a second round;
* multi-agent: an opencode/ACP session answers ``501 loop_unsupported`` because
  its agent cannot grant the bypass, while the nini (core) session starts — a
  global "some agent supports loop" bit must never authorise another agent's
  session;
* ``/api/info`` carries the ``loop`` bit only when a connected agent can serve it.

Every test drives the **real** `nini_core.api.SqliteRuntime` on a temporary
workspace, through the real ASGI app (same loop, so the engine's own state can
be inspected instead of guessed).
"""

from __future__ import annotations

import asyncio
import time
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.router import AgentRouter, SessionBindings
from nini_protocol import Session as WireSession
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.core_agent import CoreAgentRuntime

#: A run that stays live while the test pokes at it: many rounds, and no
#: "three empty rounds" auto-finish (the echo provider never calls a tool).
KEEP_RUNNING = {"max_rounds": 1000, "no_progress_rounds": 0}


@pytest.fixture(autouse=True)
def offline_provider(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Pin the runtime to the offline echo provider (never the dev's ~/.nini)."""
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))


class Harness:
    def __init__(self, app: Any, runtime: Any, api: httpx.AsyncClient) -> None:
        self.app = app
        self.runtime = runtime
        self.api = api

    async def session(self, **body: Any) -> str:
        response = await self.api.post("/api/sessions", json=body)
        assert response.status_code == 201, response.text
        return response.json()["id"]

    async def start(self, session_id: str, **body: Any) -> httpx.Response:
        payload: dict[str, Any] = {"goal": "iterate until green", "acknowledged": True, **body}
        return await self.api.post(f"/api/sessions/{session_id}/loop", json=payload)

    async def stop(self, session_id: str, **body: Any) -> httpx.Response:
        # `AsyncClient.delete` has no `json=` kwarg in this httpx version.
        return await self.api.request(
            "DELETE", f"/api/sessions/{session_id}/loop", json=body or None
        )

    async def state(self, session_id: str) -> dict[str, Any] | None:
        response = await self.api.get(f"/api/sessions/{session_id}/loop")
        assert response.status_code == 200, response.text
        return response.json()["loop"]

    async def wait_status(self, session_id: str, *wanted: str, timeout: float = 10.0) -> str:
        deadline = time.monotonic() + timeout
        seen = None
        while time.monotonic() < deadline:
            state = await self.state(session_id)
            seen = (state or {}).get("status")
            if seen in wanted:
                return seen
            await asyncio.sleep(0.02)
        raise AssertionError(f"loop never reached {wanted} (saw {seen!r})")


@asynccontextmanager
async def loop_harness(workspace: Path, home: Path):
    core_api = pytest.importorskip("nini_core.api")
    runtime = core_api.SqliteRuntime(db_path=home / "core.db", workspace=workspace)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=runtime)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://nini.test",
            headers={"Authorization": f"Bearer {app.state.token}"},
        ) as api:
            yield Harness(app, runtime, api)


# --------------------------------------------------------------- the endpoints
def test_post_without_acknowledgement_is_409_and_grants_no_bypass(
    workspace: Path, tmp_path: Path
) -> None:
    """Refused **before** anything changes: no state, no bypass, no round."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            response = await h.start(sid, acknowledged=False)

            assert response.status_code == 409, response.text
            assert response.json()["code"] == "loop_not_acknowledged"
            # The only thing between the user and `rm -rf ~`: nothing was granted.
            assert h.runtime.permissions.in_bypass(sid) is False
            assert h.runtime.permissions.bypass_sessions == set()
            assert h.runtime.permissions.needs_approval("bash", sid) is True
            assert await h.state(sid) is None

            # Omitting the field entirely is the same refusal (`True` only).
            missing = await h.api.post(
                f"/api/sessions/{sid}/loop", json={"goal": "iterate until green"}
            )
            assert missing.status_code == 409, missing.text
            assert missing.json()["code"] == "loop_not_acknowledged"

    asyncio.run(scenario())


def test_post_with_acknowledgement_starts_a_running_loop(workspace: Path, tmp_path: Path) -> None:
    """→ 201 `{"loop": state}`, status running, the goal echoed verbatim."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            goal = "make `pytest -q` green without touching nini-core"
            response = await h.api.post(
                f"/api/sessions/{sid}/loop",
                json={"goal": goal, "budgets": KEEP_RUNNING, "acknowledged": True},
            )

            assert response.status_code == 201, response.text
            state = response.json()["loop"]
            assert state["session"] == sid
            assert state["goal"] == goal
            assert state["status"] == "running"
            assert state["phase"] in {"explore", "converge"}
            assert state["round"] >= 1
            assert state["budgets"]["max_rounds"] == 1000
            assert state["budgets"]["max_wall_s"] == 4 * 60 * 60  # default kept
            assert set(state["spent"]) == {"rounds", "no_progress", "elapsed_ms"}
            assert h.runtime.permissions.in_bypass(sid) is True

            await h.stop(sid)

    asyncio.run(scenario())


def test_second_post_is_409_loop_already_running(workspace: Path, tmp_path: Path) -> None:
    """A loop registered as running refuses a second start with its own code.

    In production the window is "between two rounds" (no turn is live but the
    state is still running); the test constructs exactly that state so the
    branch is reached deterministically instead of racing the scheduler.
    """

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            first = await h.start(sid, budgets={"max_rounds": 1, "no_progress_rounds": 0})
            assert first.status_code == 201, first.text
            # Round 1 is the whole budget ⇒ the run finishes, no turn is live.
            await h.wait_status(sid, "done", "stopped")
            assert h.runtime.agent.is_running(sid) is False
            h.runtime.loop._states[sid]["status"] = "running"

            again = await h.start(sid, acknowledged=True)

            assert again.status_code == 409, again.text
            assert again.json()["code"] == "loop_already_running"
            # The refusal did not touch the live run.
            assert (await h.state(sid))["status"] == "running"

            # A paused run owns the session just as much: its bypass grant is
            # still live for `resume`, so a new goal is refused too and only an
            # explicit stop (then start) may replace it.
            h.runtime.loop._states[sid]["status"] = "paused"
            blocked = await h.start(sid, acknowledged=True)
            assert blocked.status_code == 409, blocked.text
            assert blocked.json()["code"] == "loop_already_running"
            assert (await h.state(sid))["status"] == "paused"

            stopped = await h.stop(sid)
            assert stopped.status_code == 200, stopped.text
            assert (await h.state(sid))["status"] == "stopped"
            replaced = await h.start(sid, acknowledged=True)
            assert replaced.status_code == 201, replaced.text
            await h.stop(sid)

    asyncio.run(scenario())


def test_empty_goal_is_422(workspace: Path, tmp_path: Path) -> None:
    """A blank goal never reaches the engine, and nothing is created."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            for body in (
                {"goal": "", "acknowledged": True},
                {"goal": "   ", "acknowledged": True},
                {"acknowledged": True},
            ):
                response = await h.api.post(f"/api/sessions/{sid}/loop", json=body)
                assert response.status_code == 422, response.text
                assert response.json()["code"] == "bad_request"
            assert await h.state(sid) is None

    asyncio.run(scenario())


def test_unknown_budget_key_is_422(workspace: Path, tmp_path: Path) -> None:
    """Unknown knobs, non-numeric values and non-objects are rejected loudly."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            payloads = [
                {"goal": "g", "acknowledged": True, "budgets": {"max_round": 5}},
                {"goal": "g", "acknowledged": True, "budgets": {"max_rounds": "5"}},
                {"goal": "g", "acknowledged": True, "budgets": {"max_rounds": True}},
                {"goal": "g", "acknowledged": True, "budgets": [["max_rounds", 5]]},
            ]
            for body in payloads:
                response = await h.api.post(f"/api/sessions/{sid}/loop", json=body)
                assert response.status_code == 422, (body, response.text)
                assert response.json()["code"] == "bad_request", body
            assert h.runtime.permissions.bypass_sessions == set()
            assert await h.state(sid) is None

    asyncio.run(scenario())


def test_get_without_loop_is_null_and_with_loop_returns_state(
    workspace: Path, tmp_path: Path
) -> None:
    """`{"loop": null}` is 200 (no run is not an error); otherwise the state."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            first = await h.api.get(f"/api/sessions/{sid}/loop")
            assert first.status_code == 200, first.text
            assert first.json() == {"loop": None}

            started = (await h.start(sid, budgets=KEEP_RUNNING)).json()["loop"]
            state = await h.state(sid)
            assert state is not None
            assert state["session"] == started["session"]
            assert state["goal"] == started["goal"]
            assert state["status"] == "running"
            assert state["round"] >= started["round"]

            await h.stop(sid)

    asyncio.run(scenario())


def test_delete_stops_and_is_idempotent(workspace: Path, tmp_path: Path) -> None:
    """Stopping twice (and stopping a session that never looped) is always 200."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            quiet = await h.session(title="never looped")
            nothing = await h.stop(quiet)
            assert nothing.status_code == 200, nothing.text
            assert nothing.json() == {"loop": None}

            sid = await h.session(title="loop")
            assert (await h.start(sid, budgets=KEEP_RUNNING)).status_code == 201

            stopped = await h.stop(sid, reason="user")
            assert stopped.status_code == 200, stopped.text
            assert stopped.json()["loop"]["status"] == "stopped"
            assert stopped.json()["loop"]["last_reason"] == "user"

            again = await h.stop(sid)
            assert again.status_code == 200, again.text
            assert again.json()["loop"]["status"] == "stopped"

    asyncio.run(scenario())


def test_delete_restores_the_bash_approval(workspace: Path, tmp_path: Path) -> None:
    """The bypass is memory-only and dropped by the stop, not by a later event."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            assert h.runtime.permissions.needs_approval("bash", sid) is True
            assert (await h.start(sid, budgets=KEEP_RUNNING)).status_code == 201
            # While the run is live every tool call is auto-approved …
            assert h.runtime.permissions.needs_approval("bash", sid) is False
            assert h.runtime.permissions.in_bypass(sid) is True

            assert (await h.stop(sid)).status_code == 200

            # … and `bash` needs a human again the moment it is stopped.
            assert h.runtime.permissions.in_bypass(sid) is False
            assert h.runtime.permissions.needs_approval("bash", sid) is True
            assert h.runtime.permissions.bypass_sessions == set()

    asyncio.run(scenario())


def test_resume_from_paused_runs_and_running_is_409(workspace: Path, tmp_path: Path) -> None:
    """Disk state comes back as `paused`; resume runs, resuming twice is 409."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            # A row written by a previous process: `running` on disk is a lie
            # (the bypass is memory-only), so the read-back must be `paused`.
            await h.runtime.store.update_session(
                sid,
                metadata={
                    "loop": {
                        "goal": "survive a restart",
                        "phase": "explore",
                        "round": 3,
                        "started_at": datetime.now(UTC).isoformat(),
                        "status": "running",
                        "budgets": {
                            "max_rounds": 1000,
                            "max_wall_s": 3600,
                            "no_progress_rounds": 0,
                            "explore_rounds": 2,
                            "force_converge_round": 12,
                        },
                        "spent": {"rounds": 3, "no_progress": 0, "elapsed_ms": 0},
                        "last_reason": None,
                        "last_summary": "",
                    }
                },
            )
            restored = await h.state(sid)
            assert restored["status"] == "paused"
            assert restored["goal"] == "survive a restart"
            assert h.runtime.permissions.in_bypass(sid) is False

            resumed = await h.api.post(f"/api/sessions/{sid}/loop/resume")
            assert resumed.status_code == 200, resumed.text
            assert resumed.json()["loop"]["status"] == "running"
            assert h.runtime.permissions.in_bypass(sid) is True

            twice = await h.api.post(f"/api/sessions/{sid}/loop/resume")
            assert twice.status_code == 409, twice.text
            assert twice.json()["code"] == "loop_not_paused"

            assert (await h.stop(sid)).status_code == 200

    asyncio.run(scenario())


def test_unknown_session_is_404(workspace: Path, tmp_path: Path) -> None:
    """All four endpoints answer the plain 404 for a session that does not exist."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            missing = "ses_does_not_exist"
            calls = [
                h.api.post(
                    f"/api/sessions/{missing}/loop",
                    json={"goal": "g", "acknowledged": True},
                ),
                h.api.get(f"/api/sessions/{missing}/loop"),
                h.api.delete(f"/api/sessions/{missing}/loop"),
                h.api.post(f"/api/sessions/{missing}/loop/resume"),
            ]
            for response in await asyncio.gather(*calls):
                assert response.status_code == 404, response.text
                assert response.json()["code"] == "not_found"

    asyncio.run(scenario())


# ------------------------------------------------------------- multi-agent
class _FakeAgent:
    """An external (ACP-like) agent: it has no loop hook, by design."""

    kind = "adapter"
    capabilities: dict[str, Any] = {}

    def __init__(self, agent_id: str = "opencode") -> None:
        self.agent_id = agent_id
        self.rows: dict[str, WireSession] = {}

    @property
    def connected(self) -> bool:
        return True

    @property
    def pid(self) -> None:
        return None

    async def start(self) -> None:
        pass

    async def stop(self) -> None:
        pass

    async def subscribe(self):
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        while True:
            yield await queue.get()

    async def list_sessions(self, limit: int = 50) -> list[WireSession]:
        return list(self.rows.values())[:limit]

    async def create_session(
        self, title: str | None = None, cwd: str | None = None, model: str | None = None
    ) -> WireSession:
        row = WireSession(id=f"oc_ses_{len(self.rows)}", title=title or "oc")
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id: str) -> WireSession:
        return self.rows[session_id]

    async def delete_session(self, session_id: str) -> None:
        self.rows.pop(session_id, None)


class _FakeRegistry:
    """Only the surface `AgentRouter` touches (see `test_sessions_pinned_degrade`).

    Like `AgentRegistry`, an agent only enters ``_runtimes`` once it has been
    acquired: that is what makes ``running()`` mean "started", so the router's
    ``_warm_core`` really starts a configured core instead of trusting a cold
    wrapper that always claims ``connected``.
    """

    def __init__(
        self,
        runtimes: dict[str, Any],
        *,
        default: str,
        core: AgentSpec | None,
        lazy: dict[str, Any] | None = None,
    ) -> None:
        self.workspace = "."
        self._runtimes = runtimes
        self._default = default
        self._core = core
        self._lazy = dict(lazy or {})

    def running(self) -> list[str]:
        return [agent_id for agent_id, rt in self._runtimes.items() if rt.connected]

    def runtime(self, agent_id: str) -> Any:
        return self._runtimes[agent_id]

    async def acquire(self, agent_id: str | None = None) -> Any:
        agent_id = agent_id or self._default
        if agent_id not in self._runtimes and agent_id in self._lazy:
            self._runtimes[agent_id] = self._lazy.pop(agent_id)()
        runtime = self._runtimes[agent_id]
        await runtime.start()
        return runtime

    def release(self, agent_id: str | None = None) -> None:
        pass

    def spec(self, agent_id: str | None = None) -> AgentSpec:
        agent_id = agent_id or self._default
        if agent_id not in self._runtimes and agent_id not in self._lazy:
            raise KeyError(agent_id)
        if self._core is not None and agent_id == self._core.id:
            return self._core
        return AgentSpec(
            id=agent_id,
            name=agent_id,
            command=["/bin/true"],  # required by AgentSpec; never launched
            default=agent_id == self._default,
        )

    def default_spec(self) -> AgentSpec:
        return self.spec(self._default)

    def core_spec(self) -> AgentSpec | None:
        return self._core

    def describe(self) -> dict[str, Any]:
        return {
            "default": self._default,
            "items": [
                {
                    "id": agent_id,
                    "name": agent_id,
                    "transport": "adapter",
                    "default": agent_id == self._default,
                    "running": rt.connected,
                    "pid": None,
                    "capabilities": dict(getattr(rt, "capabilities", {})),
                }
                for agent_id, rt in self._runtimes.items()
            ],
        }


@asynccontextmanager
async def router_harness(workspace: Path, home: Path, *, with_core: bool):
    core_api = pytest.importorskip("nini_core.api")
    core_spec = AgentSpec(id="nini", name="Nini", transport="core") if with_core else None
    runtimes: dict[str, Any] = {"opencode": _FakeAgent()}
    lazy: dict[str, Any] = {}
    core_runtime = None
    if with_core:
        core_runtime = core_api.SqliteRuntime(db_path=home / "core.db", workspace=workspace)
        lazy["nini"] = lambda: CoreAgentRuntime(core_runtime, core_spec)
    registry = _FakeRegistry(runtimes, default="opencode", core=core_spec, lazy=lazy)
    router = AgentRouter(registry, bindings=SessionBindings())
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=router)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://nini.test",
            headers={"Authorization": f"Bearer {app.state.token}"},
        ) as api:
            yield Harness(app, core_runtime, api)


def test_opencode_session_cannot_start_a_loop(workspace: Path, tmp_path: Path) -> None:
    """The bypass is per session: an ACP agent never inherits core's ability."""

    async def scenario() -> None:
        async with router_harness(workspace, tmp_path / "home", with_core=True) as h:
            oc = (await h.api.post("/api/sessions", json={"agent": "opencode"})).json()
            nini = (await h.api.post("/api/sessions", json={"agent": "nini"})).json()
            assert oc["id"].startswith("oc_ses_")
            assert nini["id"].startswith("ses_")

            refused = await h.api.post(
                f"/api/sessions/{oc['id']}/loop",
                json={"goal": "g", "acknowledged": True},
            )
            assert refused.status_code == 501, refused.text
            assert refused.json()["code"] == "loop_unsupported"

            # Same daemon, same request, a core-owned session: it starts.
            started = await h.api.post(
                f"/api/sessions/{nini['id']}/loop",
                json={"goal": "g", "budgets": KEEP_RUNNING, "acknowledged": True},
            )
            assert started.status_code == 201, started.text
            assert started.json()["loop"]["status"] == "running"
            assert h.runtime.permissions.in_bypass(nini["id"]) is True

            # GET / DELETE / resume refuse on the ACP session for the same reason.
            for method, path in (
                ("GET", f"/api/sessions/{oc['id']}/loop"),
                ("DELETE", f"/api/sessions/{oc['id']}/loop"),
                ("POST", f"/api/sessions/{oc['id']}/loop/resume"),
            ):
                response = await h.api.request(method, path)
                assert response.status_code == 501, (method, response.text)
                assert response.json()["code"] == "loop_unsupported"

            await h.stop(nini["id"])

    asyncio.run(scenario())


def test_info_advertises_loop_only_when_core_can_serve_it(workspace: Path, tmp_path: Path) -> None:
    """The bit follows the live agents: core in ⇒ `loop`, pure ACP ⇒ absent."""

    async def scenario() -> None:
        # 1. Single-core daemon (the default configuration).
        async with loop_harness(workspace, tmp_path / "home" / "core-only") as h:
            info = (await h.api.get("/api/info")).json()
            assert "loop" in info["capabilities"]

        # 2. Router with a core profile: still advertised …
        async with router_harness(workspace, tmp_path / "home" / "mixed", with_core=True) as h:
            info = (await h.api.get("/api/info")).json()
            assert "loop" in info["capabilities"]

        # 3. Pure ACP (no core profile at all): never advertised.
        async with router_harness(workspace, tmp_path / "home" / "acp", with_core=False) as h:
            info = (await h.api.get("/api/info")).json()
            assert "loop" not in info["capabilities"]

    asyncio.run(scenario())


def test_loop_event_sequence(workspace: Path, tmp_path: Path) -> None:
    """`loop.started → loop.round → … → loop.finished` from the real engine bus."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            latest = int(h.runtime.latest_seq)
            _, subscription = await h.runtime.bus.open_stream(latest)
            collected: list[dict[str, Any]] = []

            async def pump() -> None:
                async for event in subscription:
                    data = event.model_dump(mode="json") if hasattr(event, "model_dump") else event
                    collected.append(data)

            task = asyncio.create_task(pump())
            try:
                response = await h.start(sid, budgets={"max_rounds": 1, "no_progress_rounds": 0})
                assert response.status_code == 201, response.text
                await h.wait_status(sid, "done", "stopped")
                await asyncio.sleep(0.05)
            finally:
                task.cancel()

            types = [event["type"] for event in collected if event.get("session") == sid]
            assert "loop.started" in types, types
            assert "loop.round" in types, types
            assert "loop.finished" in types, types
            assert types.index("loop.started") < types.index("loop.round")
            assert types.index("loop.round") < types.index("loop.finished")

            started = next(e for e in collected if e["type"] == "loop.started")
            round_one = next(e for e in collected if e["type"] == "loop.round")
            finished = next(e for e in collected if e["type"] == "loop.finished")
            assert started["data"]["goal"] == "iterate until green"
            assert round_one["data"]["round"] == 1
            assert finished["data"]["reason"] == "budget_rounds"

    asyncio.run(scenario())
