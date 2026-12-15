"""`/loop` phase 2: pause, done, audit and the fields a client needs.

What this file proves, in order:

* `PATCH .../loop` really is one resource with three verbs: `pause` stops
  opening rounds **without** dropping the tool grant (design §3.4), `resume`
  continues exactly like `POST .../loop/resume`, `done` finishes the run and
  **does** drop the grant with `last_reason == "user_done"`;
* the refusals are the documented ones: pausing a run that is not running is
  `409 loop_not_running`, an unknown action is `422 bad_request`;
* `GET .../loop/audit` reads the real event log (`loop.auto_approved`), honours
  `?last=` and `?round=`, and never returns argv — only the digest;
* `GET .../loop` carries `rounds` (from the run's own ledger, never invented),
  `spent` and an honest empty `checks`;
* `/api/info.capabilities` advertises `loop` and `loop.audit` but **not**
  `loop.checks` (verification is not implemented — advertising it would lie);
* an opencode/ACP session still answers `501 loop_unsupported` on the new verbs.

Every test drives the **real** `nini_core.api.SqliteRuntime` on a temporary
workspace, through the real ASGI app, so the engine's own state (bypass, event
log) is inspected instead of guessed.
"""

from __future__ import annotations

import asyncio
import json
import time
from contextlib import asynccontextmanager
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
#: "three empty rounds" auto-finish beyond what the test asks for.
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

    async def patch(self, session_id: str, action: str) -> httpx.Response:
        return await self.api.patch(f"/api/sessions/{session_id}/loop", json={"action": action})

    async def stop(self, session_id: str, **body: Any) -> httpx.Response:
        return await self.api.request(
            "DELETE", f"/api/sessions/{session_id}/loop", json=body or None
        )

    async def state(self, session_id: str) -> dict[str, Any] | None:
        response = await self.api.get(f"/api/sessions/{session_id}/loop")
        assert response.status_code == 200, response.text
        return response.json()["loop"]

    async def audit(self, session_id: str, **params: Any) -> list[dict[str, Any]]:
        response = await self.api.get(f"/api/sessions/{session_id}/loop/audit", params=params)
        assert response.status_code == 200, response.text
        return response.json()["items"]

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

    async def wait_idle(self, session_id: str, timeout: float = 10.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.runtime.agent.is_running(session_id) is False:
                return
            await asyncio.sleep(0.02)
        raise AssertionError("turn never finished")

    async def wait_round_settled(self, session_id: str, timeout: float = 10.0) -> dict[str, Any]:
        """T903: wait for the product's own round-end bookkeeping, not a sleep.

        The agent being idle only says the turn stopped; the loop controller's
        turn-end hook (`_finish_scheduled_round`) closes the round record and
        decides the next round asynchronously. Wait until that record has
        `finished_at` and the agent is idle — the visible endpoint of the hook.
        """
        deadline = time.monotonic() + timeout
        state: dict[str, Any] = {}
        while time.monotonic() < deadline:
            state = await self.state(session_id) or {}
            rounds = state.get("rounds") or []
            if (
                rounds
                and rounds[-1].get("finished_at") is not None
                and self.runtime.agent.is_running(session_id) is False
            ):
                return state
            await asyncio.sleep(0.02)
        raise AssertionError(f"round never settled: {state}")

    async def wait_loop_tasks(self) -> None:
        """Await any turn-end loop decision task that is still scheduled."""
        loop = self.runtime.loop
        while True:
            pending = [task for task in list(loop._tasks) if not task.done()]
            if not pending:
                await asyncio.sleep(0)
                pending = [task for task in list(loop._tasks) if not task.done()]
                if not pending:
                    return
            await asyncio.gather(*pending, return_exceptions=True)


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


# ------------------------------------------------------------ 1. pause really
def test_patch_pause_stops_the_next_round_and_keeps_the_grant(
    workspace: Path, tmp_path: Path
) -> None:
    """`pause` → 200 paused; no further round opens, the bypass stays."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            assert (await h.start(sid, budgets=KEEP_RUNNING)).status_code == 201
            # Let a couple of rounds run so "it stopped" is not "it never started".
            deadline = time.monotonic() + 10
            while (await h.state(sid))["round"] < 2 and time.monotonic() < deadline:
                await asyncio.sleep(0.02)

            paused = await h.patch(sid, "pause")
            assert paused.status_code == 200, paused.text
            assert paused.json()["loop"]["status"] == "paused"

            # The round in flight is allowed to finish; what must not happen is a
            # *next* round. T903: wait for the turn-end hook's own endpoint (the
            # closed round record) and for any loop decision task it scheduled —
            # no fixed sleep. A paused run must stay paused after all of them ran.
            settled = await h.wait_round_settled(sid)
            await h.wait_loop_tasks()
            floor = settled["round"]
            # The in-flight round is still accounted for: pause opens no round,
            # it does not erase the one that ran.
            assert settled["rounds"][-1]["finished_at"] is not None
            assert settled["last_reason"] == "completed"
            assert h.runtime.permissions.in_bypass(sid) is True

            after = await h.state(sid)
            assert after["status"] == "paused"
            assert after["round"] == floor, "a paused run opened another round"
            assert h.runtime.agent.is_running(sid) is False
            # Pause is not a stop: the grant survives so resume can continue.
            assert h.runtime.permissions.in_bypass(sid) is True

            await h.stop(sid)

    asyncio.run(scenario())


# ------------------------------------------------------- 2. pause after stop
def test_patch_pause_on_a_stopped_run_is_409_loop_not_running(
    workspace: Path, tmp_path: Path
) -> None:
    """A finished lifecycle cannot be paused: `409 loop_not_running`."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            assert (await h.start(sid, budgets=KEEP_RUNNING)).status_code == 201
            assert (await h.stop(sid)).status_code == 200

            refused = await h.patch(sid, "pause")
            assert refused.status_code == 409, refused.text
            assert refused.json()["code"] == "loop_not_running"
            # The refusal changed nothing.
            assert (await h.state(sid))["status"] == "stopped"

    asyncio.run(scenario())


# --------------------------------------------------- 3. resume keeps the grant
def test_patch_resume_returns_to_running_with_the_bypass_intact(
    workspace: Path, tmp_path: Path
) -> None:
    """`pause` then `resume` → running again, no new acknowledgement asked."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            assert (await h.start(sid, budgets=KEEP_RUNNING)).status_code == 201
            assert (await h.patch(sid, "pause")).status_code == 200
            await h.wait_idle(sid)
            paused_round = (await h.state(sid))["round"]
            assert h.runtime.permissions.in_bypass(sid) is True

            resumed = await h.patch(sid, "resume")
            assert resumed.status_code == 200, resumed.text
            assert resumed.json()["loop"]["status"] == "running"
            assert resumed.json()["loop"]["round"] == paused_round + 1
            assert h.runtime.permissions.in_bypass(sid) is True

            await h.stop(sid)

    asyncio.run(scenario())


# ------------------------------------------------------------ 4. done finishes
def test_patch_done_finishes_the_run_and_drops_the_bypass(workspace: Path, tmp_path: Path) -> None:
    """`done` → status done, last_reason user_done, and bash needs a human again."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            assert (await h.start(sid, budgets=KEEP_RUNNING)).status_code == 201
            assert h.runtime.permissions.needs_approval("bash", sid) is False

            done = await h.patch(sid, "done")
            assert done.status_code == 200, done.text
            state = done.json()["loop"]
            assert state["status"] == "done"
            assert state["last_reason"] == "user_done"
            # Unlike `pause`, `done` is a stop: the grant is gone.
            assert h.runtime.permissions.in_bypass(sid) is False
            assert h.runtime.permissions.needs_approval("bash", sid) is True
            assert h.runtime.permissions.bypass_sessions == set()

            # Idempotent: finishing twice is the same answer, no extra round.
            again = await h.patch(sid, "done")
            assert again.status_code == 200, again.text
            assert again.json()["loop"]["status"] == "done"
            assert again.json()["loop"]["last_reason"] == "user_done"

    asyncio.run(scenario())


# --------------------------------------------------------- 5. unknown action
def test_patch_with_an_unknown_action_is_422_and_changes_nothing(
    workspace: Path, tmp_path: Path
) -> None:
    """Only pause/resume/done are verbs; anything else is `422 bad_request`."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            assert (await h.start(sid, budgets=KEEP_RUNNING)).status_code == 201

            for action in ("restart", "", "PAUSED", "stop"):
                response = await h.patch(sid, action)
                assert response.status_code == 422, (action, response.text)
                assert response.json()["code"] == "bad_request", action

            state = await h.state(sid)
            assert state["status"] == "running"
            assert h.runtime.permissions.in_bypass(sid) is True

            await h.stop(sid)

    asyncio.run(scenario())


# ------------------------------------------------------------------ 6. audit
def test_audit_lists_the_auto_approved_calls_with_their_round(
    workspace: Path, tmp_path: Path
) -> None:
    """Three `loop.auto_approved` rows → three items with tool/digest/round."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            rows = [
                {"tool": "bash", "argv_digest": "cbd58faf921eae91", "round": 1},
                {"tool": "write", "argv_digest": "0123456789abcdef", "round": 2},
                {"tool": "bash", "argv_digest": "fedcba9876543210", "round": 2},
            ]
            for row in rows:
                await h.runtime.bus.publish(
                    "loop.auto_approved",
                    sid,
                    {"message_id": "msg_x", "at": "2026-12-08T00:00:00+00:00", **row},
                )

            items = await h.audit(sid)
            assert len(items) == 3, items
            assert [item["tool"] for item in items] == ["bash", "write", "bash"]
            assert [item["argv_digest"] for item in items] == [
                "cbd58faf921eae91",
                "0123456789abcdef",
                "fedcba9876543210",
            ]
            assert [item["round"] for item in items] == [1, 2, 2]
            assert all(item["at"] == "2026-12-08T00:00:00+00:00" for item in items)
            # The shape carries a digest, never argv (a command may hold secrets).
            assert set(items[0]) == {"tool", "argv_digest", "at", "round"}

    asyncio.run(scenario())


# ------------------------------------------------------- 7. audit last / round
def test_audit_honours_last_and_round(workspace: Path, tmp_path: Path) -> None:
    """`?last=2` is the newest two; `?round=2` is that round only."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            for index, round_number in enumerate((1, 1, 2, 2, 2)):
                await h.runtime.bus.publish(
                    "loop.auto_approved",
                    sid,
                    {"tool": "bash", "argv_digest": f"{index:016x}", "round": round_number},
                )

            latest_two = await h.audit(sid, last=2)
            assert [item["argv_digest"] for item in latest_two] == [
                "0000000000000003",
                "0000000000000004",
            ]

            round_two = await h.audit(sid, round=2)
            assert [item["round"] for item in round_two] == [2, 2, 2]
            assert [item["argv_digest"] for item in round_two] == [
                "0000000000000002",
                "0000000000000003",
                "0000000000000004",
            ]

            # `last` is clamped, not an error: 0 → 1, 9999 → 200 (all 5 here).
            assert len(await h.audit(sid, last=0)) == 1
            assert len(await h.audit(sid, last=9999)) == 5
            # No loop, no rows, no error.
            other = await h.session(title="never looped")
            assert await h.audit(other) == []

    asyncio.run(scenario())


# ------------------------------------------------- 8. rounds / spent / checks
def test_get_reports_rounds_spent_and_an_empty_checks_list(workspace: Path, tmp_path: Path) -> None:
    """`rounds` comes from the run's ledger; `checks` stays honest and empty."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            sid = await h.session(title="loop")
            response = await h.start(sid, budgets={"max_rounds": 2, "no_progress_rounds": 0})
            assert response.status_code == 201, response.text
            await h.wait_status(sid, "done", "stopped")
            state = await h.state(sid)

            assert set(state["spent"]) == {"rounds", "no_progress", "elapsed_ms"}
            assert state["spent"]["rounds"] == state["round"]
            assert state["checks"] == []
            assert state["rounds"], "the round ledger is empty though rounds ran"
            for row in state["rounds"]:
                assert set(row) == {
                    "round",
                    "phase",
                    "reason",
                    "steps",
                    "started_at",
                    "finished_at",
                }
                assert row["phase"] in {"explore", "converge"}
            assert [row["round"] for row in state["rounds"]] == list(
                range(1, len(state["rounds"]) + 1)
            )
            # The ledger survives a read-back from disk (metadata, not memory).
            row = await h.runtime.store.get_session(sid)
            stored = json.loads(row["metadata"])["loop"]
            assert stored["rounds"][0]["round"] == 1

    asyncio.run(scenario())


# ------------------------------------------------------------ 9. capability bits
def test_info_advertises_loop_and_loop_audit_but_not_loop_checks(
    workspace: Path, tmp_path: Path
) -> None:
    """A bit that answers 501 on click is a lie; `loop.checks` is not shipped."""

    async def scenario() -> None:
        async with loop_harness(workspace, tmp_path / "home") as h:
            info = (await h.api.get("/api/info")).json()
            assert "loop" in info["capabilities"]
            assert "loop.audit" in info["capabilities"]
            assert "loop.checks" not in info["capabilities"]

    asyncio.run(scenario())


# ------------------------------------------------------------- 10. ACP refusal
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
    """Only the surface `AgentRouter` touches (see `test_loop_api`)."""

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
            command=["/bin/true"],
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


def test_acp_session_refuses_the_new_verbs_with_501(workspace: Path, tmp_path: Path) -> None:
    """The bypass is per session: an ACP agent never inherits core's ability."""

    async def scenario() -> None:
        async with router_harness(workspace, tmp_path / "home", with_core=True) as h:
            oc = (await h.api.post("/api/sessions", json={"agent": "opencode"})).json()
            nini = (await h.api.post("/api/sessions", json={"agent": "nini"})).json()

            for action in ("pause", "resume", "done"):
                response = await h.api.patch(
                    f"/api/sessions/{oc['id']}/loop", json={"action": action}
                )
                assert response.status_code == 501, (action, response.text)
                assert response.json()["code"] == "loop_unsupported"

            audit = await h.api.get(f"/api/sessions/{oc['id']}/loop/audit")
            assert audit.status_code == 501, audit.text
            assert audit.json()["code"] == "loop_unsupported"

            # Same daemon, same request, a core-owned session: it answers.
            started = await h.api.post(
                f"/api/sessions/{nini['id']}/loop",
                json={"goal": "g", "budgets": KEEP_RUNNING, "acknowledged": True},
            )
            assert started.status_code == 201, started.text
            paused = await h.api.patch(f"/api/sessions/{nini['id']}/loop", json={"action": "pause"})
            assert paused.status_code == 200, paused.text
            assert paused.json()["loop"]["status"] == "paused"
            assert (await h.api.get(f"/api/sessions/{nini['id']}/loop/audit")).json() == {
                "items": []
            }

            await h.stop(nini["id"])

    asyncio.run(scenario())
