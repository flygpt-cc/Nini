"""T1040 — a recycled agent session id must not be handed to the previous guest.

The chain T1007 left unverified: the agent owns the id, and the guest's access
fact (``owner_code_id``) is keyed by it. If the agent deletes a session on its
own (never through ``POST /api/sessions/{id}/delete``) and then reuses the id for
a new session, the stale fact would apply to a session that is not the guest's:
they would list it, read it and prompt into it.

This file drives the **real service routes** (a real adapter subprocess whose
allocator recycles ids and whose store the test plays the agent's side of) and
pins the user-visible answer:

* before the guard, the host's new session on the recycled id was stamped with
  the previous guest's digest → the guest got **200** for it;
* after (T1040), the guest gets the same **404** an unknown id gets, the host is
  unaffected, and the adapter says why (one warning, see
  ``test_remote_owner_id_reuse`` for the runtime-level detail);
* the normal case is untouched: a guest still reads back the session it created.
"""

from __future__ import annotations

import contextlib
import json
import sys
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.guest_policy import ALLOW, default_states, policy_path
from nini_service.rpc import handle_rpc

GUEST_A = {"kind": "guest", "code_id": "code-A", "channel": "ch-a"}
GUEST_B = {"kind": "guest", "code_id": "code-B", "channel": "ch-b"}
HOST: dict[str, Any] | None = None

#: A counter allocator (the recycling shape) whose store is the file: it reloads
#: on every RPC, so writing ``rows.json`` *is* the agent's own cleanup.
HANDLER = r"""
import asyncio, json, sys
from pathlib import Path

from nini_adapter import AdapterServer
from nini_protocol import Session


class Counter(AdapterServer):
    def __init__(self, state):
        super().__init__(name="alpha", version="1.0.0")
        self._path = Path(state) / "rows.json"

    def _rows(self):
        try:
            return {row["id"]: Session(**row) for row in json.loads(self._path.read_text())}
        except FileNotFoundError:
            return {}

    def _save(self, rows):
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._path.write_text(json.dumps([row.model_dump(mode="json") for row in rows.values()]))

    async def _rpc_sessions_create(self, params):
        if "owner_code_id" in params:
            raise RuntimeError("owner_code_id reached the agent")
        return await super()._rpc_sessions_create(params)

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self._rows().values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        rows = self._rows()
        n = 0
        while f"ses_{n}" in rows:
            n += 1
        row = Session(id=f"ses_{n}", title=title or "New session", cwd=cwd, model=model)
        rows[row.id] = row
        self._save(rows)
        return row

    async def get_session(self, session_id):
        return self._rows()[session_id]

    async def delete_session(self, session_id):
        rows = self._rows()
        rows.pop(session_id, None)
        self._save(rows)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "m1"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


asyncio.run(Counter(sys.argv[1]).run_stdio())
"""


def _command(state: Path) -> list[str]:
    return [sys.executable, "-c", HANDLER, str(state)]


def _single_config(state: Path) -> str:
    """One profile: the daemon builds a bare `RemoteRuntime` (the T1007 topology)."""
    return (
        '[runtime]\nkind = "adapter"\ndefault = "alpha"\n\n'
        "[[runtime.agents]]\n"
        'id = "alpha"\n'
        'name = "Alpha"\n'
        f"command = {json.dumps(_command(state))}\n"
    )


def _router_config(state: Path) -> str:
    """Core + one agent: the multi-agent topology, same metadata file."""
    return (
        '[runtime]\nkind = "adapter"\ndefault = "alpha"\n\n'
        "[[runtime.agents]]\n"
        'id = "nini"\n'
        'name = "Nini"\n'
        'transport = "core"\n\n'
        "[[runtime.agents]]\n"
        'id = "alpha"\n'
        'name = "Alpha"\n'
        f"command = {json.dumps(_command(state))}\n"
    )


class RelayProbe:
    def __init__(self) -> None:
        self.enabled = True

    def bind(self, app: Any) -> RelayProbe:
        self.app = app
        return self

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    def status(self) -> dict[str, Any]:
        return {"enabled": self.enabled, "connected": False}


def _policy() -> dict[str, str]:
    policy = default_states()
    policy["sessions.create"] = ALLOW
    policy["agents.select"] = ALLOW
    policy["projects.select"] = ALLOW
    return policy


@contextlib.asynccontextmanager
async def boot(tmp_path: Path, config: str) -> AsyncIterator[tuple[Any, Path]]:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(config, encoding="utf-8")
    path = policy_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"default": _policy(), "codes": {}}), encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir(exist_ok=True)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, relay=RelayProbe())
    async with app.router.lifespan_context(app):
        yield app, tmp_path / "agent"


def _frame(method: str, path: str, body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": "r", "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


async def rpc(app: Any, method: str, path: str, body: Any = None, actor: Any = HOST) -> Any:
    return await handle_rpc(app, _frame(method, path, body), actor)


def _agent_deletes(state: Path, session_id: str) -> None:
    """The agent's own cleanup: no `DELETE /api/sessions/{id}` reaches the host."""
    rows = json.loads((state / "rows.json").read_text(encoding="utf-8"))
    (state / "rows.json").write_text(
        json.dumps([row for row in rows if row["id"] != session_id]), encoding="utf-8"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("config", [_single_config, _router_config], ids=["single", "router"])
async def test_a_recycled_id_is_not_visible_to_the_previous_guest(
    tmp_path: Path, config: Any
) -> None:
    async with boot(tmp_path, config(tmp_path / "agent")) as (app, agent):
        created = await rpc(
            app, "POST", "/api/sessions", {"title": "guest work", "agent": "alpha"}, GUEST_A
        )
        assert created["status"] == 201, created
        session_id = created["body"]["id"]
        assert (await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_A))[
            "status"
        ] == 200

        # The agent reaps its own session and then hands the id out again.
        _agent_deletes(agent, session_id)
        made = await rpc(app, "POST", "/api/sessions", {"title": "host work", "agent": "alpha"})
        assert made["status"] == 201, made
        assert made["body"]["id"] == session_id, "the recycling allocator reused the id"
        assert made["body"].get("owner_code_id") is None

        # Before T1040 this was 200 (the stale digest was stamped on the new row).
        stolen = await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_A)
        assert stolen["status"] == 404, stolen
        assert stolen["body"]["code"] == "not_found"
        listed = await rpc(app, "GET", "/api/sessions", actor=GUEST_A)
        assert session_id not in [item["id"] for item in listed["body"]["items"]]

        # The host still owns what the host made.
        assert (await rpc(app, "GET", f"/api/sessions/{session_id}"))["status"] == 200
        # ... and no other guest inherits it either.
        other = await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_B)
        assert other["status"] == 404, other


@pytest.mark.asyncio
@pytest.mark.parametrize("config", [_single_config, _router_config], ids=["single", "router"])
async def test_the_guest_still_reads_back_its_own_session(tmp_path: Path, config: Any) -> None:
    """The anti-over-fix assertion: a real owner is still stamped and visible."""
    async with boot(tmp_path, config(tmp_path / "agent")) as (app, agent):
        created = await rpc(
            app, "POST", "/api/sessions", {"title": "guest work", "agent": "alpha"}, GUEST_A
        )
        session_id = created["body"]["id"]

        assert (await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_A))[
            "status"
        ] == 200
        listed = await rpc(app, "GET", "/api/sessions", actor=GUEST_A)
        assert session_id in [item["id"] for item in listed["body"]["items"]]
        assert (await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_B))[
            "status"
        ] == 404
        assert (await rpc(app, "GET", "/api/sessions", actor=GUEST_B))["status"] == 200
