"""T845 — a guest that picks an external agent keeps the session it just made.

The bug: `RemoteRuntime.create_session` named only `(title, cwd, model)`, and
`nini_service.routes.create_session_on` forwards an optional kwarg **only to a
runtime that declares it**. So `owner_code_id` was dropped at the adapter seam
for every agent-owned row. A guest that explicitly picked an external agent
therefore produced a session matching neither half of the T803 rule
(``project_id == "echo" or owner_code_id == me``) — it never falls back to the
echo bucket, because the guest *did* name an agent — and `GET
/api/sessions/{id}` answered the guest **404** for the row it had just created,
while the host saw it in the list.

What this file pins, over the real stack (a real adapter subprocess):

1. guest A creates on ``alpha`` → 201, and reading it back is **200 for A**;
2. the same id is **404 for guest B** — fixing "my own session" must not turn
   into "every guest reads every agent session";
3. the host is unchanged: 200, and the row is in the host's list;
4. ``alpha`` never receives ``owner_code_id`` on the wire — the stub agent
   refuses the key outright, because the digest is a **host credential**
   (`pairing_store.code_sha256`: "never leaves the machine");
5. the single-adapter topology (no router: ``routes`` → `RemoteRuntime`) behaves
   the same as the multi-agent one (``routes`` → `AgentRouter` → `RemoteRuntime`);
6. all three create paths name the same optional keyword (core / router /
   remote) — one spelling of the seam, not one per mode;
7. T1007: **both topologies keep the owner across a daemon restart** — a guest
   reads back their own row (200), another guest still gets 404, and the host is
   unchanged. The bare runtime needed the wiring to hand it the router's own
   metadata file; the fact was never on the wire and must not become so.
"""

from __future__ import annotations

import contextlib
import inspect
import json
import sys
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest
from nini_adapter.remote import RemoteRuntime
from nini_adapter.router import AgentRouter
from nini_adapter.session_cache import SessionMetaCache
from nini_core.runtime import SqliteRuntime
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.guest_policy import ALLOW, default_states, policy_path
from nini_service.rpc import handle_rpc

GUEST_A = {"kind": "guest", "code_id": "code-A", "channel": "ch-a"}
GUEST_B = {"kind": "guest", "code_id": "code-B", "channel": "ch-b"}
HOST: dict[str, Any] | None = None

#: The tiny ACP agent the service/router suites use, with one extra guard: its
#: `sessions.create` **refuses** `owner_code_id` on the wire. The server strips
#: unknown params anyway, so the guard lives in the RPC handler, where the raw
#: params are still visible — a leaked digest fails this test instead of being
#: silently ignored by the double.
HANDLER = r"""
import asyncio, json, sys
from pathlib import Path

from nini_adapter import AdapterServer
from nini_protocol import Message, Part, Session

LABEL = sys.argv[1]
#: T1007: optional third argv — a real agent keeps its sessions on disk, so a
#: restart test needs one that does too. Without it the rows stay in memory.
STATE = Path(sys.argv[2]) if len(sys.argv) > 2 else None


class Echo(AdapterServer):
    def __init__(self):
        super().__init__(name=LABEL, version="1.0.0")
        self.rows = {}
        self._path = STATE / "rows.json" if STATE is not None else None
        if self._path is not None and self._path.exists():
            for raw in json.loads(self._path.read_text(encoding="utf-8")):
                self.rows[raw["id"]] = Session(**raw)

    def _save(self):
        if self._path is None:
            return
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._path.write_text(
            json.dumps([
                {"id": row.id, "title": row.title, "cwd": row.cwd, "model": row.model}
                for row in self.rows.values()
            ]),
            encoding="utf-8",
        )

    async def _rpc_sessions_create(self, params):
        # A pairing digest is host-side; it must never cross this wire.
        if "owner_code_id" in params:
            raise RuntimeError("owner_code_id reached the agent")
        return await super()._rpc_sessions_create(params)

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_{LABEL}_{len(self.rows)}", title=title or LABEL)
        self.rows[row.id] = row
        self._save()
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)
        self._save()

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": f"m_{LABEL}_1"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


asyncio.run(Echo().run_stdio())
"""


def _command(label: str, state: Path | None = None) -> list[str]:
    command = [sys.executable, "-c", HANDLER, label]
    if state is not None:
        command.append(str(state))
    return command


def _router_config(state: Path | None = None) -> str:
    """nini (`transport = "core"`) + one ACP agent: the topologies a user can have."""
    return (
        '[runtime]\nkind = "adapter"\ndefault = "alpha"\n\n'
        "[[runtime.agents]]\n"
        'id = "nini"\n'
        'name = "Nini"\n'
        'transport = "core"\n\n'
        "[[runtime.agents]]\n"
        'id = "alpha"\n'
        'name = "Alpha"\n'
        f"command = {json.dumps(_command('alpha', state))}\n"
    )


def _single_config(state: Path | None = None) -> str:
    """One profile only: the daemon builds a bare `RemoteRuntime` (no router)."""
    return (
        '[runtime]\nkind = "adapter"\ndefault = "alpha"\n\n'
        "[[runtime.agents]]\n"
        'id = "alpha"\n'
        'name = "Alpha"\n'
        f"command = {json.dumps(_command('alpha', state))}\n"
    )


class RelayProbe:
    """The relay surface the boot seeder reads (`enabled`), with no socket at all."""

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


def _guest_policy() -> dict[str, str]:
    """Shipped defaults, plus the three rights this scenario needs.

    `sessions.create` is deny-by-default since T803, and both pickers are deny
    by default; a guest that explicitly names an agent needs them. All three are
    granted here **on purpose**: with `projects.select` the create carries no
    echo `project_marker`, so the row is the agent's own — the exact shape the
    card reports ("选了外部 agent，不弹回 echo 兜底"). Leaving `projects.select`
    denied would file the row into the core bucket (T833's `project_marker`
    branch) and hide the bug behind the shared-area rule.
    """
    policy = default_states()
    policy["sessions.create"] = ALLOW
    policy["agents.select"] = ALLOW
    policy["projects.select"] = ALLOW
    return policy


def _write_policy(home: Path) -> None:
    path = policy_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"default": _guest_policy(), "codes": {}}),
        encoding="utf-8",
    )


@contextlib.asynccontextmanager
async def boot(tmp_path: Path, *, config: str | None = None) -> AsyncIterator[Any]:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(config or _router_config(), encoding="utf-8")
    _write_policy(home)
    workspace = tmp_path / "workspace"
    workspace.mkdir(exist_ok=True)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, relay=RelayProbe())
    async with app.router.lifespan_context(app):
        yield app


def _frame(method: str, path: str, body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": "r", "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


async def rpc(app: Any, method: str, path: str, body: Any = None, actor: Any = HOST):
    return await handle_rpc(app, _frame(method, path, body), actor)


async def _create_on_alpha(app: Any, actor: Any) -> dict[str, Any]:
    """Guest-created session on the external agent — the T845 trigger."""
    created = await rpc(
        app, "POST", "/api/sessions", {"title": "guest work", "agent": "alpha"}, actor
    )
    assert created["status"] == 201, created
    body = created["body"]
    assert body["agent"] == "alpha", "the guest's pick is the stored agent"
    assert body.get("project_id") is None, "an ACP row is filed under no project"
    return body


# ------------------------------------------------- 1. router → RemoteRuntime
@pytest.mark.asyncio
async def test_a_guest_reads_back_the_session_it_created_on_an_agent(tmp_path: Path) -> None:
    async with boot(tmp_path) as app:
        runtime = app.state.runtime
        assert isinstance(runtime, AgentRouter), "two profiles must build a router"

        created = await _create_on_alpha(app, GUEST_A)
        session_id = created["id"]

        detail = await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_A)
        assert detail["status"] == 200, detail
        assert detail["body"]["id"] == session_id

        # ... and it is in A's own list, not just reachable by id.
        listed = await rpc(app, "GET", "/api/sessions", actor=GUEST_A)
        assert listed["status"] == 200, listed
        assert session_id in [item["id"] for item in listed["body"]["items"]]


@pytest.mark.asyncio
async def test_another_guest_still_cannot_read_it(tmp_path: Path) -> None:
    """Owner visibility must not become a shared read (the T803 rule is intact)."""
    async with boot(tmp_path) as app:
        created = await _create_on_alpha(app, GUEST_A)
        session_id = created["id"]

        other = await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_B)
        assert other["status"] == 404, other
        assert other["body"]["code"] == "not_found", "the same 404 an unknown id gets"
        listed = await rpc(app, "GET", "/api/sessions", actor=GUEST_B)
        assert session_id not in [item["id"] for item in listed["body"]["items"]]


@pytest.mark.asyncio
async def test_the_host_is_unaffected(tmp_path: Path) -> None:
    async with boot(tmp_path) as app:
        created = await _create_on_alpha(app, GUEST_A)
        session_id = created["id"]

        detail = await rpc(app, "GET", f"/api/sessions/{session_id}")
        assert detail["status"] == 200, detail
        listed = await rpc(app, "GET", "/api/sessions")
        assert session_id in [item["id"] for item in listed["body"]["items"]]

        # A host-made row is still host-owned: no owner is invented for it.
        host_made = await rpc(
            app, "POST", "/api/sessions", {"title": "host work", "agent": "alpha"}
        )
        assert host_made["status"] == 201, host_made
        assert (
            "owner_code_id" not in host_made["body"] or host_made["body"]["owner_code_id"] is None
        )
        assert (await rpc(app, "GET", f"/api/sessions/{host_made['body']['id']}"))["status"] == 200


@pytest.mark.asyncio
async def test_the_owner_is_persisted_so_a_restart_keeps_it(tmp_path: Path) -> None:
    """The fact must outlive the runtime that learned it.

    Only the router's own metadata file can carry it: the agent has no concept
    of a pairing digest (and is never told), and a fresh `RemoteRuntime` starts
    with an empty local view — the registry reaps idle agents routinely.
    """
    async with boot(tmp_path) as app:
        runtime = app.state.runtime
        created = await _create_on_alpha(app, GUEST_A)
        session_id = created["id"]

        assert runtime.sessions_cache.owner_of(session_id) == "code-A"
        cache_file = tmp_path / "home" / "agent_sessions.json"
        stored = json.loads(cache_file.read_text(encoding="utf-8"))
        assert stored["sessions"][session_id]["owner_code_id"] == "code-A"

        # Rebuild the fact from **disk only**, the way a boot does, and drop the
        # runtime's local view (what a reap leaves behind). The read path must
        # still answer the owner.
        runtime.sessions_cache = SessionMetaCache(cache_file)
        runtime.registry._runtimes["alpha"]._owners.clear()  # noqa: SLF001 - the reap
        detail = await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_A)
        assert detail["status"] == 200, detail
        assert (await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_B))[
            "status"
        ] == 404


# --------------------------------------------- 2. routes → RemoteRuntime alone
@pytest.mark.asyncio
async def test_single_adapter_mode_has_the_same_owner(tmp_path: Path) -> None:
    """One profile means no router at all: the drop was in `remote.py` itself."""
    async with boot(tmp_path, config=_single_config()) as app:
        runtime = app.state.runtime
        assert isinstance(runtime, RemoteRuntime), "one profile stays the pre-router path"

        created = await _create_on_alpha(app, GUEST_A)
        session_id = created["id"]

        assert (await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_A))[
            "status"
        ] == 200
        assert (await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_B))[
            "status"
        ] == 404
        assert (await rpc(app, "GET", f"/api/sessions/{session_id}"))["status"] == 200


# ------------------------------------------------ 3. one seam, three create paths
def test_all_three_create_paths_name_the_same_optional_keyword() -> None:
    """core / router / remote: one spelling of the seam (the card's 口径统一)."""
    for runtime in (SqliteRuntime, AgentRouter, RemoteRuntime):
        parameters = inspect.signature(runtime.create_session).parameters
        assert "owner_code_id" in parameters, runtime.__name__
        assert parameters["owner_code_id"].default is None, "optional, additive"
        assert parameters["owner_code_id"].kind is inspect.Parameter.KEYWORD_ONLY, (
            f"{runtime.__name__}: a positional slot would break old callers"
        )


# ------------------------------------------- 4. T1007: the fact survives a restart
@pytest.mark.asyncio
@pytest.mark.parametrize("topology", ["router", "single"])
async def test_the_owner_survives_a_daemon_restart_in_either_topology(
    tmp_path: Path, topology: str
) -> None:
    """T1007: "my own session" must not mean "until the daemon restarts".

    The router already persisted the digest (T845). A bare `RemoteRuntime` kept
    it in a dict, so the next boot had no record of the guest and answered 404
    for the row that guest had just created — fail-closed, but from the user's
    side the session simply vanished. Both topologies are driven through the
    *same* scenario here, so the two cannot drift again.

    The agent persists its rows (a third argv state dir), because a real agent's
    sessions outlive the daemon — otherwise the restart would be data loss on
    the agent side and prove nothing about the owner.
    """
    state = tmp_path / "agent-state"
    config = _router_config(state) if topology == "router" else _single_config(state)

    async with boot(tmp_path, config=config) as app:
        created = await _create_on_alpha(app, GUEST_A)
        session_id = created["id"]
        assert (await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_A))[
            "status"
        ] == 200

        # The durable home: the same `agent_sessions.json` the router uses.
        cache_file = tmp_path / "home" / "agent_sessions.json"
        stored = json.loads(cache_file.read_text(encoding="utf-8"))
        assert stored["sessions"][session_id]["owner_code_id"] == "code-A"

    # ---- the restart: a fresh app over the same home and the same agent store
    async with boot(tmp_path, config=config) as app:
        detail = await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_A)
        assert detail["status"] == 200, detail
        assert detail["body"]["id"] == session_id

        # Visibility is still ownership, not "everyone": the other guest's
        # answer is the same 404 as before the restart (no over-permission).
        other = await rpc(app, "GET", f"/api/sessions/{session_id}", actor=GUEST_B)
        assert other["status"] == 404, other
        assert other["body"]["code"] == "not_found"
        listed = await rpc(app, "GET", "/api/sessions", actor=GUEST_B)
        assert session_id not in [item["id"] for item in listed["body"]["items"]]

        # ... and the host is unchanged, as it was before T1007.
        assert (await rpc(app, "GET", f"/api/sessions/{session_id}"))["status"] == 200
