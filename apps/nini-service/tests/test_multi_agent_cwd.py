"""Moving a session to another project, over a **real** multi-agent daemon.

`PATCH /api/sessions/{id} {"cwd": …}` was a hard stop on the user's machine: with
a core profile plus an ACP agent the daemon binds an `AgentRouter`, and the route
asks ``getattr(runtime, "update_session", None)`` — a router without the hook
looked exactly like an ancient adapter, so the answer was
``501 cwd_unsupported`` even though ``nini_core`` supports the move.

This file is the HTTP half (the router seam is pinned in
`packages/nini-adapter/tests/test_router_update_session.py`):

* a core session's move answers **200** and the new ``cwd`` is on the row — and
  really persisted in the core store behind the router, not just echoed;
* an ACP session's move answers **501 `cwd_unsupported`** (never a 500) and
  writes nothing;
* an unknown id still answers **404 `not_found`**, whatever the runtime;
* regression: a title-only / model-only patch keeps its pre-existing behaviour,
  so gaining the hook must not reroute those through a cwd branch.

It also unit-tests the wrapper that was missing the forwarding method at all
(``CoreAgentRuntime.update_session`` — item 5 of the fix): keywords verbatim,
core's typed errors bubbling unchanged, and an older core degrading to §35.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest
from live_server import LiveServer
from nini_adapter.config import AgentSpec
from nini_adapter.errors import CwdUnsupported
from nini_core.roots import RootNotAllowed
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.core_agent import CoreAgentRuntime

# One plain adapter-protocol-v1 agent: no `update_session`, no `rename_session`,
# exactly like an ACP bridge that never opted into R2 / §35.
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
        row = Session(
            id=f"ses_{LABEL}_{len(self.rows)}", title=title or LABEL, cwd=cwd, model=model
        )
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


asyncio.run(Echo().run_stdio())
"""

CATALOGUE: dict[str, Any] = {
    "default": "alpha/alpha-large",
    "providers": {
        "alpha": {
            "base_url": "http://alpha.test/v1",
            "api_key": "k",
            "models": [{"id": "alpha-large"}],
        },
        "beta": {
            "base_url": "http://beta.test/v1",
            "api_key": "k",
            "models": [{"id": "beta-large"}],
        },
    },
}


def _config() -> str:
    """The user's real shape: built-in core (default) + one external ACP agent."""
    return (
        '[runtime]\nkind = "adapter"\ndefault = "nini"\n\n'
        "[[runtime.agents]]\n"
        'id = "nini"\n'
        'name = "Nini"\n'
        'transport = "core"\n\n'
        "[[runtime.agents]]\n"
        'id = "acp"\n'
        'name = "OpenCode"\n'
        f"command = {json.dumps([sys.executable, '-c', HANDLER, 'acp'])}\n"
    )


@pytest.fixture
def multi_agent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(_config(), encoding="utf-8")
    (home / "providers.json").write_text(json.dumps(CATALOGUE), encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("NINI_HOME", str(home))

    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    )
    server = LiveServer(app).start()
    try:
        yield server
    finally:
        server.stop()


# ------------------------------------------------------------------ item 6
def test_patch_cwd_on_a_core_session_moves_it(multi_agent: LiveServer, tmp_path: Path) -> None:
    """The gap: a router-mode daemon must answer 200 and persist the new cwd."""
    server = multi_agent
    sub = tmp_path / "workspace" / "packages"
    sub.mkdir()

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            created = (
                await api.post("/api/sessions", json={"title": "core move", "agent": "nini"})
            ).json()
            assert created["agent"] == "nini"
            sid = created["id"]

            response = await api.patch(f"/api/sessions/{sid}", json={"cwd": str(sub)})
            assert response.status_code == 200, response.text
            body = response.json()["session"]
            assert body["id"] == sid
            assert body["cwd"] == str(sub.resolve())
            # The core store behind the router holds the move: not an echo.
            core = server.app.state.runtime.registry.runtime("nini")
            row = await core.runtime.store.get_session(sid)
            assert row is not None and row["cwd"] == str(sub.resolve())

            # GET agrees, and the session now files under the workspace project.
            after = (await api.get(f"/api/sessions/{sid}")).json()
            assert after["cwd"] == str(sub.resolve())

    asyncio.run(scenario())


# ------------------------------------------------------------------ item 7
def test_patch_cwd_on_an_acp_session_is_a_501(multi_agent: LiveServer, tmp_path: Path) -> None:
    """Per-session honesty: a bridge owns its own cwd; answer the documented 501."""
    server = multi_agent
    sub = tmp_path / "workspace" / "sub"
    sub.mkdir()

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            created = (
                await api.post("/api/sessions", json={"title": "acp move", "agent": "acp"})
            ).json()
            assert created["agent"] == "acp"
            sid = created["id"]
            before = (await api.get(f"/api/sessions/{sid}")).json()

            response = await api.patch(f"/api/sessions/{sid}", json={"cwd": str(sub)})
            assert response.status_code == 501, response.text
            assert response.json()["code"] == "cwd_unsupported"

            after = (await api.get(f"/api/sessions/{sid}")).json()
            assert after["cwd"] == before["cwd"]

    asyncio.run(scenario())


def test_patch_cwd_on_an_unknown_session_is_a_404(multi_agent: LiveServer, tmp_path: Path) -> None:
    """The miss is the same whatever the runtime (route's `not_found`, never 501/500).

    The cwd must pass the root check first (a refused directory is 403 before the
    session is even looked up), so this uses a real directory inside the workspace.
    """
    server = multi_agent
    sub = tmp_path / "workspace" / "sub"
    sub.mkdir()

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            response = await api.patch("/api/sessions/ses_nope", json={"cwd": str(sub)})
            assert response.status_code == 404, response.text
            assert response.json()["code"] == "not_found"

    asyncio.run(scenario())


# ------------------------------------------------------------------ item 8
def test_title_only_and_model_only_patches_keep_their_behaviour(multi_agent: LiveServer) -> None:
    """Regression: the new hook must not reroute title/model through a cwd branch."""
    server = multi_agent

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            sid = (
                await api.post("/api/sessions", json={"title": "plain", "agent": "nini"})
            ).json()["id"]
            before = (await api.get(f"/api/sessions/{sid}")).json()

            renamed = await api.patch(f"/api/sessions/{sid}", json={"title": "  改名  "})
            assert renamed.status_code == 200, renamed.text
            renamed_row = renamed.json()["session"]
            assert renamed_row["title"] == "改名"
            assert renamed_row["cwd"] == before["cwd"]  # a rename moves nothing

            switched = await api.patch(f"/api/sessions/{sid}", json={"model": "beta/beta-large"})
            assert switched.status_code == 200, switched.text
            switched_row = switched.json()["session"]
            assert switched_row["model"] == "beta/beta-large"
            assert switched_row["cwd"] == before["cwd"]
            assert switched_row["title"] == "改名"

    asyncio.run(scenario())


# ------------------------------------------------------------------ item 5
class _FakeCore:
    """Duck-typed core: records what the wrapper forwards, raises what it is told."""

    def __init__(self, *, hook: bool = True, error: Exception | None = None) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.renames: list[tuple[str, str]] = []
        self.error = error
        if not hook:  # an older core without R2
            self.update_session = None  # type: ignore[assignment]

    async def update_session(self, session_id: str, **fields: Any) -> dict[str, Any]:
        self.calls.append((session_id, dict(fields)))
        if self.error is not None:
            raise self.error
        return {"id": session_id, **fields}

    async def rename_session(self, session_id: str, title: str) -> dict[str, Any]:
        self.renames.append((session_id, title))
        return {"id": session_id, "title": title}


def _spec() -> AgentSpec:
    return AgentSpec(id="nini", name="Nini", transport="core")


def test_core_agent_runtime_forwards_update_session_verbatim() -> None:
    core = _FakeCore()
    runtime = CoreAgentRuntime(core, _spec())
    moved = asyncio.run(runtime.update_session("ses_1", title="t", cwd="/tmp/x"))
    assert core.calls == [("ses_1", {"title": "t", "cwd": "/tmp/x"})]
    assert moved == {"id": "ses_1", "title": "t", "cwd": "/tmp/x"}


def test_core_agent_runtime_lets_core_errors_bubble_unchanged() -> None:
    """The route is the only place that maps codes (403/422); the wrapper must not."""
    core = _FakeCore(error=RootNotAllowed("/etc"))
    runtime = CoreAgentRuntime(core, _spec())
    with pytest.raises(RootNotAllowed) as caught:
        asyncio.run(runtime.update_session("ses_1", cwd="/etc"))
    assert caught.value.code == "root_not_allowed"


def test_an_older_core_moves_nothing_but_still_renames() -> None:
    """No R2 hook: a move is 501 `cwd_unsupported`, a title-only patch is §35."""
    core = _FakeCore(hook=False)
    runtime = CoreAgentRuntime(core, _spec())
    with pytest.raises(CwdUnsupported) as caught:
        asyncio.run(runtime.update_session("ses_1", title=None, cwd="/tmp/x"))
    assert (caught.value.code, caught.value.http_status) == ("cwd_unsupported", 501)

    renamed = asyncio.run(runtime.update_session("ses_1", title="ok", cwd=None))
    assert renamed["title"] == "ok"
    assert core.renames == [("ses_1", "ok")]
