"""T1141 — a prompt may drive host-executing tools only for a code granted `agents.tools`.

The hole this pins: a paired guest holds `sessions.prompt` by default, and the
agent behind the session executes tools *as the host user*. Two engines, two
shapes of the same missing gate:

* the built-in `nini` engine asks for `bash` / `write` / `edit`
  (`nini_core.permission.DEFAULT_AUTO_ALLOW` is read-only) — but the ask is
  host-only, so nobody who could cause it can settle it;
* a configured agent (opencode &c.) needs no dialog at all: its own base policy
  allows every tool, and the bridge only forwards an ask the agent chooses to
  make.

So the authority to *cause* tool execution has to be named separately from
`sessions.prompt`. `agents.tools` is that bit: deny by default, judged by the
**session's engine**, never by the route or the body that created it — an
`agent=None` create inherits a different binding on every topology (nini when
the daemon can serve it, the registry default on a pure-adapter one, echo when
the guest lost `agents.use`), and a check on the create path would only cover
the topologies we happened to think of.

What this file pins, over the real RPC gate and a real router:

1. a guest's prompt on a tool-capable session (built-in `nini`) is refused,
   `403 agent_tools_denied`;
2. the host prompts the same session → 200 (this is a guest bit, not a
   feature removal);
3. a code granted `agents.tools` prompts it → 200;
4. a session on a **configured agent** is refused by the same bit (T1141 chose
   "every non-echo engine": delegating to `agents.select` would make that grant
   silently mean "may run shell", which is the hole, not the gate);
5. the refusal never confirms that a session it cannot see exists — a guest
   probing another guest's session still gets the plain `404`;
6. an `echo` session (nothing ever reaches a provider or a tool) needs no bit.
"""

from __future__ import annotations

import contextlib
import json
import sys
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest
from nini_service import guest_policy
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.guest_policy import ALLOW, DENY, default_states, policy_path
from nini_service.rpc import handle_rpc

GUEST_A = {"kind": "guest", "code_id": "code-A", "channel": "ch-a"}
GUEST_B = {"kind": "guest", "code_id": "code-B", "channel": "ch-b"}
HOST: dict[str, Any] | None = None

#: The smallest agent that can hold a session: it is never asked to *prompt*
#: here, because the gate refuses before the request reaches the runtime.
HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Session


class Stub(AdapterServer):
    def __init__(self):
        super().__init__(name=sys.argv[1], version="1.0.0")
        self.rows = {}

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_{len(self.rows)}", title=title or "alpha")
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "m_alpha_1"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


asyncio.run(Stub().run_stdio())
"""


def _config() -> str:
    """`nini` (core) + one configured agent: both engines in one daemon."""
    command = json.dumps([sys.executable, "-c", HANDLER, "alpha"])
    return (
        '[runtime]\nkind = "adapter"\ndefault = "nini"\n\n'
        "[[runtime.agents]]\n"
        'id = "nini"\n'
        'name = "Nini"\n'
        'transport = "core"\n\n'
        "[[runtime.agents]]\n"
        'id = "alpha"\n'
        'name = "Alpha"\n'
        f"command = {command}\n"
    )


def _policy(
    *,
    allow: tuple[str, ...] = (),
    deny: tuple[str, ...] = (),
    codes: dict[str, dict[str, str]] | None = None,
) -> dict[str, Any]:
    """Shipped defaults, plus the three rights a guest needs to *create* here.

    `sessions.create` is deny-by-default since T803 and the two pickers are deny
    by default; naming an agent (or a project) needs them. `agents.tools` is
    added only by the tests that grant it on purpose.
    """
    states = default_states()
    states["sessions.create"] = ALLOW
    states["agents.select"] = ALLOW
    states["projects.select"] = ALLOW
    for capability in allow:
        states[capability] = ALLOW
    for capability in deny:
        states[capability] = DENY
    return {"default": states, "codes": codes or {}}


@contextlib.asynccontextmanager
async def boot(
    tmp_path: Path,
    *,
    allow: tuple[str, ...] = (),
    deny: tuple[str, ...] = (),
    codes: dict[str, dict[str, str]] | None = None,
) -> AsyncIterator[Any]:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(_config(), encoding="utf-8")
    path = policy_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(_policy(allow=allow, deny=deny, codes=codes)), encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir(exist_ok=True)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings)
    async with app.router.lifespan_context(app):
        yield app


def _frame(method: str, path: str, body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": "r", "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


async def rpc(
    app: Any, method: str, path: str, body: Any = None, actor: Any = HOST
) -> dict[str, Any]:
    return await handle_rpc(app, _frame(method, path, body), actor)


async def _create(app: Any, agent: str | None, actor: Any = GUEST_A) -> dict[str, Any]:
    body: dict[str, Any] = {"title": "work"}
    if agent is not None:
        body["agent"] = agent
    created = await rpc(app, "POST", "/api/sessions", body, actor)
    assert created["status"] == 201, created
    return created["body"]


async def _prompt(app: Any, session_id: str, actor: Any = GUEST_A) -> dict[str, Any]:
    return await rpc(app, "POST", f"/api/sessions/{session_id}/prompt", {"text": "hi"}, actor)


# ------------------------------------------------------------------ the gate
@pytest.mark.asyncio
async def test_a_guest_may_not_prompt_a_tool_capable_session(tmp_path: Path) -> None:
    async with boot(tmp_path) as app:
        session = await _create(app, "nini")
        assert session["engine"] == "nini", session

        refused = await _prompt(app, session["id"])
        assert refused["status"] == 403, refused
        assert refused["body"]["code"] == "agent_tools_denied", refused
        assert refused["body"]["capability"] == "agents.tools", refused


@pytest.mark.asyncio
async def test_a_configured_agent_is_the_same_gate(tmp_path: Path) -> None:
    """T1141: `agents.select` is not a tool gate — it opens the hole, not a door."""
    async with boot(tmp_path) as app:
        session = await _create(app, "alpha")
        assert session["engine"] == "alpha", session

        refused = await _prompt(app, session["id"])
        assert refused["status"] == 403, refused
        assert refused["body"]["code"] == "agent_tools_denied", refused


@pytest.mark.asyncio
async def test_the_host_is_not_gated(tmp_path: Path) -> None:
    async with boot(tmp_path) as app:
        session = await _create(app, "nini", actor=HOST)

        allowed = await _prompt(app, session["id"], actor=HOST)
        assert allowed["status"] == 200, allowed


@pytest.mark.asyncio
async def test_a_code_granted_agents_tools_may_prompt(tmp_path: Path) -> None:
    codes = {"code-A": {"agents.tools": ALLOW}}
    async with boot(tmp_path, codes=codes) as app:
        session = await _create(app, "nini")

        allowed = await _prompt(app, session["id"])
        assert allowed["status"] == 200, allowed


@pytest.mark.asyncio
async def test_the_refusal_does_not_confirm_someone_elses_session(tmp_path: Path) -> None:
    """Fail-closed must never turn 404 into 403: that would confirm the id exists."""
    async with boot(tmp_path) as app:
        mine = await _create(app, "nini", actor=GUEST_A)

        other = await _prompt(app, mine["id"], actor=GUEST_B)
        assert other["status"] == 404, other
        assert other["body"]["code"] == "not_found", other


@pytest.mark.asyncio
async def test_an_echo_session_is_not_a_tool_session(tmp_path: Path) -> None:
    """The one engine with no tools: `agents.use` denied files the create to echo."""
    async with boot(tmp_path, deny=("agents.use",)) as app:
        session = await _create(app, None)
        assert session["engine"] == "echo", session

        allowed = await _prompt(app, session["id"])
        assert allowed["status"] != 403, allowed


# ------------------------------------------------------------------- the bit
def test_the_bit_ships_deny_and_only_echo_is_exempt() -> None:
    assert "agents.tools" in guest_policy.CAPABILITIES
    assert default_states()["agents.tools"] == DENY
    assert guest_policy.session_tool_capabilities("echo") == ()
    for engine in ("nini", "alpha", None):
        assert guest_policy.session_tool_capabilities(engine) == ("agents.tools",), engine
