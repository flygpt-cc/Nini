"""Contract §35.5 behind the multi-agent router (ADR-0006).

The P0 this file pins down: with two agents configured (the built-in ``nini``
core plus one ACP agent) the daemon binds an `AgentRouter` as its runtime, and
`GET /api/info` used to answer ``sessions.model = False`` because
`AgentRouter` had no ``set_session_model`` — so a client fell back to
`PUT /api/providers/default`, and "switch the model inside a conversation" stayed
a no-op on the user's machine. That is the exact gap this file reproduces and
closes, one contract increment after the analogous ``prompt.steer`` fix.

What is asserted here, over a **real** multi-agent daemon:

* the bit is advertised when the running core can switch (the user's default
  configuration), even though the other agent cannot;
* a core session's ``PATCH /api/sessions/{id} {"model": ref}`` answers ``200`` and
  the persisted row's ``model`` really changes;
* an ACP session answers **501 `model_switch_unsupported`** and its row is
  untouched — the honest per-session answer, never a silent rewrite of the
  default model.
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
from nini_service.app import create_app
from nini_service.config import Settings

# One plain adapter-protocol-v1 agent: no `set_session_model`, exactly like an ACP
# bridge that never opted into §35.5.
HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Message, Part, Session

LABEL = sys.argv[1]


class Echo(AdapterServer):
    def __init__(self):
        super().__init__(name=LABEL, version="1.0.0")
        self.rows = {}

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_{LABEL}_{len(self.rows)}", title=title or LABEL, model=model)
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

#: Two providers so "switch to another catalogue provider" means something and
#: the core can validate + route the new ref before writing.
CATALOGUE: dict[str, Any] = {
    "default": "alpha/alpha-large",
    "providers": {
        "alpha": {
            "base_url": "http://alpha.test/v1",
            "api_key": "k",
            "models": [{"id": "alpha-large"}, {"id": "alpha-small"}],
        },
        "beta": {
            "base_url": "http://beta.test/v1",
            "api_key": "k",
            "models": [{"id": "beta-large"}],
        },
    },
}


def _command(label: str) -> list[str]:
    return [sys.executable, "-c", HANDLER, label]


def _config(default: str = "nini") -> str:
    """The user's real shape: built-in core + one external ACP agent."""
    return (
        f'[runtime]\nkind = "adapter"\ndefault = "{default}"\n\n'
        "[[runtime.agents]]\n"
        'id = "nini"\n'
        'name = "Nini"\n'
        'transport = "core"\n\n'
        "[[runtime.agents]]\n"
        'id = "acp"\n'
        'name = "OpenCode"\n'
        f"command = {json.dumps(_command('acp'))}\n"
    )


def _home(tmp_path: Path, *, default: str = "nini") -> tuple[Path, Path]:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(_config(default), encoding="utf-8")
    # The catalogue must exist *before* the core runtime starts, or the switch
    # target is unroutable and the route answers 422 model_not_found.
    (home / "providers.json").write_text(json.dumps(CATALOGUE), encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    return home, workspace


@pytest.fixture
def multi_agent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A live daemon with `AgentRouter` as its runtime and a two-provider core."""
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))

    home, workspace = _home(tmp_path)
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    )
    server = LiveServer(app).start()
    try:
        yield server
    finally:
        server.stop()


def test_info_advertises_sessions_model_for_a_core_plus_acp_daemon(multi_agent) -> None:
    """The P0: a router over [core, acp] must report the core's model bit."""
    with httpx.Client(base_url=multi_agent.http, headers=multi_agent.headers, timeout=30) as api:
        info = api.get("/api/info").json()
    assert info["runtime"] == "adapter"
    assert "agents.multi" in info["capabilities"]
    # This used to be False because `AgentRouter` had no `set_session_model`,
    # even though the core profile can switch its sessions perfectly well.
    assert "sessions.model" in info["capabilities"]


def test_patch_model_on_a_core_session_changes_the_row(multi_agent) -> None:
    """A core session switches its model for future turns; the row really changes."""
    server = multi_agent

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            created = (
                await api.post("/api/sessions", json={"title": "core model", "agent": "nini"})
            ).json()
            assert created["agent"] == "nini"
            sid = created["id"]

            response = await api.patch(f"/api/sessions/{sid}", json={"model": "beta/beta-large"})
            assert response.status_code == 200, response.text
            body = response.json()["session"]
            assert body["id"] == sid
            assert body["model"] == "beta/beta-large"

            # GET agrees: the change is persisted, not echoed.
            after = (await api.get(f"/api/sessions/{sid}")).json()
            assert after["model"] == "beta/beta-large"

            # And the core store behind the router holds the new ref.
            core = server.app.state.runtime.registry.runtime("nini")
            row = await core.runtime.store.get_session(sid)
            assert row is not None and row["model"] == "beta/beta-large"

    asyncio.run(scenario())


def test_patch_model_on_an_acp_session_is_model_not_applicable_and_keeps_the_row(
    multi_agent,
) -> None:
    """Per-session honesty: the global bit must not promise what ACP cannot do."""
    server = multi_agent

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            created = (
                await api.post("/api/sessions", json={"title": "acp", "agent": "acp"})
            ).json()
            assert created["agent"] == "acp"
            sid = created["id"]
            before = (await api.get(f"/api/sessions/{sid}")).json()

            response = await api.patch(f"/api/sessions/{sid}", json={"model": "beta/beta-large"})
            assert response.status_code == 422, response.text
            assert response.json()["code"] == "model_not_applicable"

            # Naming the agent and a model together is the same refusal (T812:
            # an agent owns its model; only nini keeps the picker).
            rebind = await api.patch(
                f"/api/sessions/{sid}",
                json={"agent": "acp", "model": "beta/beta-large"},
            )
            assert rebind.status_code == 422, rebind.text
            assert rebind.json()["code"] == "model_not_applicable"

            # The row is byte-identical: a refused switch writes nothing.
            after = (await api.get(f"/api/sessions/{sid}")).json()
            assert after["model"] == before["model"]
            assert after["title"] == before["title"]

    asyncio.run(scenario())


def test_info_forwards_the_core_profiles_runtime_feature_bits(multi_agent) -> None:
    """The router used to drop every agent capability bit except its own hooks.

    `turn.events` / `turn.checkpoint` live in core's handshake and
    `sessions.subagents` is core's read-only §33 API; a multi-agent daemon must
    advertise all three from the core profile it warmed at boot, even though the
    ACP agent in the catalogue cannot serve them.
    """
    with httpx.Client(base_url=multi_agent.http, headers=multi_agent.headers, timeout=30) as api:
        capabilities = api.get("/api/info").json()["capabilities"]
    for bit in ("turn.events", "turn.checkpoint", "sessions.subagents"):
        assert bit in capabilities, bit
    # The same payload must not repeat a bit (see `test_health` for the stub case).
    assert len(capabilities) == len(set(capabilities))


def test_create_on_an_acp_agent_cannot_take_a_model(multi_agent) -> None:
    """T812: only nini keeps the picker; an agent owns its model."""

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=multi_agent.http, headers=multi_agent.headers, timeout=30
        ) as api:
            refused = await api.post(
                "/api/sessions", json={"title": "x", "agent": "acp", "model": "beta/beta-large"}
            )
            assert refused.status_code == 422, refused.text
            assert refused.json()["code"] == "model_not_applicable"

            nini = await api.post(
                "/api/sessions", json={"title": "n", "agent": "nini", "model": "beta/beta-large"}
            )
            assert nini.status_code == 201, nini.text
            assert nini.json()["engine"] == "nini"
            assert nini.json()["model"] == "beta/beta-large"

    asyncio.run(scenario())
