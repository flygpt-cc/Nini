"""T1049: `PATCH /api/sessions/{id} {"agent": …}` answers with the create path's verdict.

T1034 closed three doors — the `/api/agents` directory, the `?agent=` filter and
**create-time binding** (`422 agent_not_available`) — and left the fourth one
open: rebinding an existing session. Two ways it leaked:

* a runtime with **no** `bind_session_agent` answered ``501
  agent_switch_unsupported`` — honest, but the wrong answer: the daemon *does*
  understand "bind a session to an agent", the agent the client named simply is
  not available here. A client treats 501 ("this daemon cannot do that") and 422
  ("your choice is unavailable") differently;
* a runtime that **has** a binder but **no core profile** (router-shaped: the
  directory lists ``nini``, nothing behind the daemon can serve it) answered
  ``200`` and wrote the row onto the built-in engine — the exact silent
  absorption T1034 removed from create, reached through a different verb.

`agent` therefore goes through the **same** `_require_bindable_agent` the create
path uses, before any capability probe, so the two entry points cannot answer
differently about the same id.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime

#: A plain adapter-protocol-v1 agent. ``argv[2] == "multi"`` also answers
#: ``agents.list`` (the hook that declares ``agents.multi``).
HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Session

LABEL = sys.argv[1]
MULTI = len(sys.argv) > 2 and sys.argv[2] == "multi"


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

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": f"m_{LABEL}"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}

    async def agents_list(self):
        return {
            "default": LABEL,
            "items": [{"id": LABEL, "name": LABEL.title(), "transport": "stdio", "default": True}],
        }


if not MULTI:
    del Echo.agents_list


asyncio.run(Echo().run_stdio())
"""


def _command(label: str, *, multi: bool = False) -> list[str]:
    argv = [sys.executable, "-c", HANDLER, label]
    return [*argv, "multi"] if multi else argv


def _home(tmp_path: Path, config: str) -> Path:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(config, encoding="utf-8")
    return home


def _settings(tmp_path: Path, home: Path) -> Settings:
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    return Settings(home=home, workspace=workspace, watch_files=False, e2e="off")


def _authed(app: Any) -> Iterator[TestClient]:
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield client


# ------------------------------------------- shapes without a rebind hook (501→422)


def _app_bare(tmp_path: Path):
    """A: stock single adapter, no ``[[runtime.agents]]`` — its id is `default`."""
    config = '[runtime]\nkind = "adapter"\ncommand = ' + json.dumps(_command("ext")) + "\n"
    return create_app(settings=_settings(tmp_path, _home(tmp_path, config)))


def _app_named(tmp_path: Path):
    """B: one ``[[runtime.agents]]`` block — the adapter's id is ``ext``."""
    config = (
        '[runtime]\nkind = "adapter"\n'
        "[[runtime.agents]]\n"
        'id = "ext"\n'
        f"command = {json.dumps(_command('ext'))}\n"
    )
    return create_app(settings=_settings(tmp_path, _home(tmp_path, config)))


def _app_multi_declaring(tmp_path: Path):
    """C: a single adapter declaring ``agents.multi`` — its directory has 2 ids."""
    config = (
        '[runtime]\nkind = "adapter"\n'
        "[[runtime.agents]]\n"
        'id = "ext"\n'
        f"command = {json.dumps(_command('ext', multi=True))}\n"
    )
    return create_app(settings=_settings(tmp_path, _home(tmp_path, config)))


SINGLE_ADAPTER = {
    "bare": (_app_bare, "default"),
    "named": (_app_named, "ext"),
    "multi-declaring": (_app_multi_declaring, "ext"),
}


@pytest.mark.parametrize("shape", sorted(SINGLE_ADAPTER))
def test_patch_to_a_listed_but_absent_agent_is_422_not_501(tmp_path: Path, shape: str) -> None:
    """`PATCH agent=nini` on a daemon with no core store is `422`, and writes nothing.

    T1049's first half: this used to be ``501 agent_switch_unsupported`` because
    the capability probe ran *before* the question "can this daemon serve the id
    you named?". The answer to that question is 422, and the row must keep the
    agent/engine it had.
    """
    build, servo_id = SINGLE_ADAPTER[shape]
    app = build(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        listed = [row["id"] for row in client.get("/api/agents").json()["items"]]
        assert "nini" in listed, listed

        created = client.post("/api/sessions", json={"title": "on the adapter"})
        assert created.status_code == 201, created.text
        row = created.json()
        assert (row["agent"], row["engine"]) == (servo_id, servo_id)

        refused = client.patch(f"/api/sessions/{row['id']}", json={"agent": "nini"})
        assert refused.status_code == 422, refused.text
        body = refused.json()
        assert body["code"] == "agent_not_available", body
        assert "nini" in body["message"] and "listed" in body["message"], body

        # Nothing was written, and the row still belongs to the adapter.
        after = client.get(f"/api/sessions/{row['id']}").json()
        assert (after["agent"], after["engine"]) == (servo_id, servo_id), after
        assert [item["id"] for item in client.get("/api/sessions").json()["items"]] == [row["id"]]


@pytest.mark.parametrize("shape", sorted(SINGLE_ADAPTER))
def test_patch_and_create_refuse_with_the_identical_json(tmp_path: Path, shape: str) -> None:
    """The rebind refusal is the create refusal, byte for byte (one code, not two).

    A client that already handles `POST`'s `agent_not_available` must not need a
    second branch for the `PATCH` entry point.
    """
    build, _servo_id = SINGLE_ADAPTER[shape]
    app = build(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        row = client.post("/api/sessions", json={"title": "on the adapter"}).json()

        from_create = client.post("/api/sessions", json={"agent": "nini"})
        from_patch = client.patch(f"/api/sessions/{row['id']}", json={"agent": "nini"})

        assert from_create.status_code == from_patch.status_code == 422
        assert from_patch.json() == from_create.json(), (from_create.json(), from_patch.json())
        # ...and the message really is the create path's wording, not a copy.
        assert from_patch.json()["code"] == "agent_not_available"


@pytest.mark.parametrize("shape", sorted(SINGLE_ADAPTER))
def test_patch_keeps_501_for_a_servable_id_it_cannot_rebind(tmp_path: Path, shape: str) -> None:
    """501 keeps its own meaning: this daemon has **no** rebind hook at all."""
    build, servo_id = SINGLE_ADAPTER[shape]
    app = build(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        row = client.post("/api/sessions", json={"title": "on the adapter"}).json()

        response = client.patch(f"/api/sessions/{row['id']}", json={"agent": servo_id})
        assert response.status_code == 501, response.text
        assert response.json()["code"] == "agent_switch_unsupported", response.json()


@pytest.mark.parametrize("shape", sorted(SINGLE_ADAPTER))
def test_patch_to_an_unknown_id_is_still_422_unknown_agent(tmp_path: Path, shape: str) -> None:
    """An id neither listed nor servable keeps the pre-existing code."""
    build, _servo_id = SINGLE_ADAPTER[shape]
    app = build(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        row = client.post("/api/sessions", json={"title": "on the adapter"}).json()

        response = client.patch(f"/api/sessions/{row['id']}", json={"agent": "nope"})
        assert response.status_code == 422, response.text
        assert response.json()["code"] == "unknown_agent", response.json()


# ------------------------- router-shaped: a binder, and no `transport="core"` profile


class _NoCoreRegistry:
    """The `AgentRouter` surface the service touches, minus the core profile."""

    workspace = "."

    def __init__(self, ids: tuple[str, ...] = ("acp",)) -> None:
        self._ids = ids

    def describe(self) -> dict[str, Any]:
        return {
            "default": self._ids[0],
            "items": [
                {
                    "id": agent_id,
                    "name": agent_id.upper(),
                    "transport": "stdio",
                    "default": index == 0,
                }
                for index, agent_id in enumerate(self._ids)
            ],
        }

    def core_spec(self) -> None:
        return None

    def default_spec(self) -> Any:
        return SimpleNamespace(id=self._ids[0])

    def spec(self, agent_id: str) -> Any:
        raise KeyError(agent_id)

    def running(self) -> list[str]:
        return list(self._ids)

    def runtime(self, agent_id: str) -> Any:
        raise KeyError(agent_id)

    def release(self, agent_id: str) -> None:
        return None


class _RouterWithBinder(MemoryRuntime):
    """Router-shaped *and* it exposes a binder — the shape that used to absorb `nini`."""

    def __init__(self, workspace: Path) -> None:
        super().__init__(workspace=workspace)
        self.registry = _NoCoreRegistry()
        self.bound: list[tuple[str, str | None]] = []

    async def bind_session_agent(
        self, session_id: str, agent: str | None, model: str | None = None
    ) -> Any:
        self.bound.append((session_id, agent))
        return await super().bind_session_agent(session_id, agent, model)


def _router_app(tmp_path: Path) -> tuple[Any, _RouterWithBinder]:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    runtime = _RouterWithBinder(workspace)
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off"),
        runtime=runtime,
    )
    return app, runtime


def test_router_without_a_core_profile_does_not_absorb_nini(tmp_path: Path) -> None:
    """T1049's second half: the binder must never be reached for an id it cannot serve.

    Before the fix the row came back `200` with ``engine="nini"`` — a session the
    daemon had just written onto an engine that has no store here.

    T1090 — `# defensive`: the real `AgentRouter` has **no** `bind_session_agent`;
    only core / the stub / this test double do. Routing shape + binder + no core
    profile is therefore not reachable from a shipped configuration today; the
    check is an ordering defence, kept so a future router that proxies core keeps
    the same verdict. (See contract §51.2.)
    """
    # defensive (T1090)
    app, runtime = _router_app(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        listed = [row["id"] for row in client.get("/api/agents").json()["items"]]
        assert listed == ["nini", "acp"], listed

        row = client.post("/api/sessions", json={"title": "guest row"}).json()
        assert row["engine"] == "echo", row
        runtime.bound.clear()

        refused = client.patch(f"/api/sessions/{row['id']}", json={"agent": "nini"})
        assert refused.status_code == 422, refused.text
        assert refused.json()["code"] == "agent_not_available", refused.json()
        assert runtime.bound == [], "a refused rebind must never reach the binder"

        after = client.get(f"/api/sessions/{row['id']}").json()
        assert (after.get("agent"), after["engine"]) == (None, "echo"), after


def test_router_without_a_core_profile_still_rebinds_to_a_servable_id(tmp_path: Path) -> None:
    """The anti-proof: a servable id is still `200` **and the row really changes**."""
    app, runtime = _router_app(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        row = client.post("/api/sessions", json={"title": "guest row"}).json()
        assert (row.get("agent"), row["engine"]) == (None, "echo"), row

        bound = client.patch(f"/api/sessions/{row['id']}", json={"agent": "acp"})
        assert bound.status_code == 200, bound.text
        fresh = bound.json()["session"]
        assert (fresh["agent"], fresh["engine"]) == ("acp", "acp"), fresh

        # The write is real: a re-read agrees, and the binder saw the target.
        again = client.get(f"/api/sessions/{row['id']}").json()
        assert (again["agent"], again["engine"]) == ("acp", "acp"), again
        assert runtime.bound == [(row["id"], "acp")], runtime.bound


# ---------------------------------- the built-in engine stays servable where it exists


def test_a_core_store_still_rebinds_to_nini(tmp_path: Path) -> None:
    """The fix must not over-refuse: on a daemon that *has* the store, nini is 200."""
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    runtime = MemoryRuntime(workspace=workspace)
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off"),
        runtime=runtime,
    )
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        row = client.post("/api/sessions", json={"title": "mine"}).json()
        assert (row.get("agent"), row["engine"]) == (None, "nini"), row

        bound = client.patch(f"/api/sessions/{row['id']}", json={"agent": "nini"})
        assert bound.status_code == 200, bound.text
        assert bound.json()["session"]["engine"] == "nini", bound.json()
