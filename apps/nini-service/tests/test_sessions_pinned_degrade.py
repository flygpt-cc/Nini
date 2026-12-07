"""A failed pin lookup must look *unknown*, never like "this account has no pins".

Symptom this guards: the session list's pinned block silently turns into an empty
block (or, worse, the client clears it) because a transient failure is reported
with the same shape as a genuinely empty pin list.

Two layers are covered here:

* the service route — ``_pinned_block`` failure ⇒ ``GET /api/sessions`` still
  answers 200 with ``items`` intact and **no** ``pinned`` key at all (§32 is
  additive and optional, so a missing key is the documented "I don't know");
* the adapter router — one agent that vanishes mid-iteration (``registry.runtime()``
  raising ``AdapterFailed`` after a ``reap()``/``restart()``, or a hook that
  dies) costs only its own pins, not the whole block.

No real daemon/subprocess is needed: the route tests drive the in-memory stub
runtime and the router tests drive a fake registry.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_adapter.config import AgentSpec
from nini_adapter.errors import AdapterFailed
from nini_adapter.router import AgentRouter, SessionBindings
from nini_protocol import Session as WireSession
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime

BASE = datetime(2026, 5, 1, 12, 0, 0, tzinfo=UTC)


def stamp(seconds: float) -> str:
    """Stored-timestamp shape the core/stub writes (microsecond ISO with `+00:00`)."""
    return (BASE + timedelta(seconds=seconds)).isoformat()


# --------------------------------------------------------------- route (service)
def client_with(workspace: Path, tmp_path: Path, runtime: Any) -> TestClient:
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, e2e="off"),
        runtime=runtime,
    )
    client = TestClient(app)
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


def test_a_failed_pin_lookup_omits_the_key_and_keeps_items(
    workspace: Path, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Runtime raises ⇒ 200, `items` normal, `pinned` absent (not null, not [])."""
    runtime = MemoryRuntime(workspace=workspace, db_path=tmp_path / "stub.db")

    async def boom(limit: int = 50) -> list[Any]:
        raise RuntimeError("pin store is locked")

    runtime.list_pinned_sessions = boom  # type: ignore[method-assign]

    with client_with(workspace, tmp_path, runtime) as client:
        session = client.post("/api/sessions", json={"title": "still listed"}).json()
        response = client.get("/api/sessions")

    assert response.status_code == 200, response.text
    body = response.json()
    # The whole point: "unknown" must not be spelled "[]" or "null".
    assert "pinned" not in body
    assert [item["id"] for item in body["items"]] == [session["id"]]
    # The paging envelope is untouched by the degradation.
    assert body["has_more"] is False
    assert body["next_before"] is None
    assert "runtime.list_pinned_sessions failed" in caplog.text


def test_a_healthy_runtime_still_serves_the_pinned_block(workspace: Path, tmp_path: Path) -> None:
    """Regression guard: the key must not be dropped permanently."""
    runtime = MemoryRuntime(workspace=workspace, db_path=tmp_path / "stub.db")
    with client_with(workspace, tmp_path, runtime) as client:
        session = client.post("/api/sessions", json={"title": "pin me"}).json()
        client.post(f"/api/sessions/{session['id']}/pin")
        body = client.get("/api/sessions").json()

    assert isinstance(body["pinned"], list)
    assert [item["id"] for item in body["pinned"]] == [session["id"]]
    assert body["items"] == []


# ----------------------------------------------------------------- router (adapter)
class FakeRegistry:
    """Only the surface `AgentRouter.list_pinned_sessions` touches.

    A value in ``runtimes`` may be a runtime object or the exception that
    ``runtime()`` should raise — that is exactly the reap/restart race.
    """

    def __init__(self, runtimes: dict[str, Any]) -> None:
        self.workspace = "."
        self._runtimes = runtimes
        self.released: list[str] = []

    def running(self) -> list[str]:
        return list(self._runtimes)

    def core_spec(self) -> None:
        return None

    def runtime(self, agent_id: str) -> Any:
        value = self._runtimes[agent_id]
        if isinstance(value, Exception):
            raise value
        return value

    async def acquire(self, agent_id: str) -> Any:  # pragma: no cover - no core here
        raise AssertionError("this registry has no core profile")

    def release(self, agent_id: str) -> None:
        self.released.append(agent_id)


class CoreFakeRegistry(FakeRegistry):
    """A registry whose core profile is configured but not yet running.

    `list_pinned_sessions` cold-starts it via `acquire` and must `release` it in
    a `finally` — even when every agent in the loop blows up.
    """

    def __init__(self, runtimes: dict[str, Any], *, core_runtime: Any) -> None:
        super().__init__(runtimes)
        self.core = AgentSpec(id="nini", name="Nini", transport="core")
        self._core_runtime = core_runtime

    def core_spec(self) -> AgentSpec:
        return self.core

    async def acquire(self, agent_id: str) -> Any:
        self._runtimes[agent_id] = self._core_runtime
        return self._core_runtime


class Pins:
    def __init__(self, rows: list[WireSession] | None = None, *, exc: Exception | None = None):
        self.rows = rows or []
        self.exc = exc

    async def list_pinned_sessions(self, limit: int = 50) -> list[WireSession]:
        if self.exc is not None:
            raise self.exc
        return self.rows[:limit]


def pinned_row(session_id: str, seconds: float) -> WireSession:
    return WireSession(id=session_id, title=session_id, pinned_at=BASE + timedelta(seconds=seconds))


@pytest.mark.asyncio
async def test_router_survives_an_agent_that_vanished_mid_iteration(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """`registry.runtime()` raising `AdapterFailed` skips one agent, not the block."""
    registry = FakeRegistry(
        {
            "alpha": AdapterFailed("agent 'alpha' is not running; acquire it first"),
            "beta": Pins([pinned_row("ses_beta_pin", 10)]),
        }
    )
    router = AgentRouter(registry, bindings=SessionBindings())

    rows = await router.list_pinned_sessions()

    assert [row.id for row in rows] == ["ses_beta_pin"]
    assert registry.released == []  # no core profile ⇒ nothing to release
    assert "agent alpha did not list pinned sessions" in caplog.text


@pytest.mark.asyncio
async def test_router_survives_a_hook_that_raises(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A failing `hook(size)` skips one agent; the others' pins survive."""
    registry = FakeRegistry(
        {
            "alpha": Pins(exc=RuntimeError("adapter died mid-call")),
            "beta": Pins([pinned_row("ses_beta_pin", 10)]),
        }
    )
    router = AgentRouter(registry, bindings=SessionBindings())

    rows = await router.list_pinned_sessions()

    assert [row.id for row in rows] == ["ses_beta_pin"]
    assert "agent alpha did not list pinned sessions" in caplog.text


@pytest.mark.asyncio
async def test_the_temporary_core_is_released_even_when_every_agent_fails(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The `finally` must still `release` the cold-started core profile."""
    registry = CoreFakeRegistry(
        {"alpha": Pins(exc=RuntimeError("alpha died"))},
        core_runtime=Pins(exc=RuntimeError("core died too")),
    )
    router = AgentRouter(registry, bindings=SessionBindings())

    rows = await router.list_pinned_sessions()

    assert rows == []
    assert registry.released == ["nini"]
    assert "agent nini did not list pinned sessions" in caplog.text
