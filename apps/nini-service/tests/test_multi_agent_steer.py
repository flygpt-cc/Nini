"""Contract §36 behind the multi-agent router (ADR-0006 + ADR-0007).

The P0 this file pins down: with two agents configured (the built-in ``nini``
core plus one ACP agent) the daemon binds an `AgentRouter` as its runtime, and
`GET /api/info` used to answer ``prompt.steer = False`` because
`AgentRouter.prompt` had no ``delivery`` kwarg. The single-agent path was always
fine, so nothing in the older unit suite noticed.

What is asserted here, over a **real** multi-agent daemon:

* the bit is advertised when the running core can steer (the user's default
  configuration), even though the other agent cannot;
* an ACP session that is sent ``delivery:"steer"`` is **delivered**: agents
  differ on what steer means, so the message is handed to the agent and the
  agent decides (no 409, no invented steer receipt);
* a core session still gets a normal ``200 delivered:"steer"``.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from live_server import LiveServer
from nini_service.app import create_app
from nini_service.config import Settings

# One plain adapter-protocol-v1 agent: its `prompt` has neither `delivery` nor
# `queue`, exactly like an ACP bridge that never opted into §36.
HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Message, Part, Session

LABEL = sys.argv[1]


class Echo(AdapterServer):
    def __init__(self):
        super().__init__(name=LABEL, version="1.0.0")
        self.rows = {}
        self.seen = []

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
        return [
            Message(
                id=f"m_{LABEL}_{index}",
                session=session_id,
                role="assistant",
                parts=[
                    Part(
                        id=f"p_{LABEL}_{index}",
                        message_id=f"m_{LABEL}_{index}",
                        type="text",
                        text=f"{LABEL}:{text}",
                    )
                ],
            )
            for index, text in enumerate(self.seen)
        ]

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        self.seen.append(text)
        message_id = f"m_{LABEL}_{len(self.seen)}"
        await self.emit(
            "message.created",
            session_id,
            {"message": {"id": message_id, "session": session_id, "role": "assistant"}},
        )
        return {"message_id": message_id}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


asyncio.run(Echo().run_stdio())
"""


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
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    return home, workspace


@pytest.fixture
def multi_agent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A live daemon with `AgentRouter` as its runtime, steer switch explicitly on."""
    monkeypatch.delenv("NINI_STEER", raising=False)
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


def _core(server: LiveServer) -> Any:
    """The built-in profile's `CoreAgentRuntime` (router → registry → wrapper)."""
    return server.app.state.runtime.registry.runtime("nini")


def _hold_turn_open(server: LiveServer) -> str:
    """Pin the echo provider so the core turn stays live for the scenario."""
    provider = _core(server).runtime.provider
    provider.delay = 0.05
    provider.chunk_size = 1
    return f"hold the turn open {server.token} " * 20


def test_info_advertises_prompt_steer_for_a_core_plus_acp_daemon(multi_agent) -> None:
    """The regression: a router over [core, acp] must report the core's steer bit."""
    with httpx.Client(base_url=multi_agent.http, headers=multi_agent.headers, timeout=30) as api:
        info = api.get("/api/info").json()
    assert info["runtime"] == "adapter"
    assert "agents.multi" in info["capabilities"]
    # The exact P0: this used to be False because `AgentRouter.prompt` had no
    # `delivery` kwarg, even though the core profile can steer perfectly well.
    assert "prompt.steer" in info["capabilities"]


def test_steer_on_a_core_session_is_forwarded_and_accepted(multi_agent) -> None:
    """A core session still steers: the router forwards `delivery` verbatim."""
    server = multi_agent

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            text = _hold_turn_open(server)
            created = (
                await api.post("/api/sessions", json={"title": "core steer", "agent": "nini"})
            ).json()
            assert created["agent"] == "nini"
            sid = created["id"]
            opener = (await api.post(f"/api/sessions/{sid}/prompt", json={"text": text})).json()

            steer = await api.post(
                f"/api/sessions/{sid}/prompt",
                json={"text": "actually, change the plan", "delivery": "steer"},
            )
            assert steer.status_code == 200, steer.text
            body = steer.json()
            assert body["delivered"] == "steer"
            assert body["delivery_state"] == "accepted"
            # §36.5: `turn_id` is the opening *user message* of the live turn
            # (`msg_…`), never a `turn_…` id and never the steer's own id.
            assert body["turn_id"].startswith("msg_")
            assert body["turn_id"] == opener["message_id"]
            assert body["turn_id"] != body["message_id"]
            await api.post(f"/api/sessions/{sid}/abort")

    asyncio.run(scenario())


def test_steer_on_an_acp_session_is_a_409_delivery_unsupported(multi_agent) -> None:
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

            steer = await api.post(
                f"/api/sessions/{sid}/prompt",
                json={"text": "stop, do this instead", "delivery": "steer"},
            )
            assert steer.status_code == 409, steer.text
            body = steer.json()
            assert body["code"] == "delivery_unsupported"
            # Nothing was delivered, and nothing was silently queued either.
            listed = await api.get(f"/api/sessions/{sid}/messages")
            assert listed.status_code == 200
            assert listed.json()["items"] == []

    asyncio.run(scenario())


def test_info_advertises_prompt_steer_when_the_default_agent_is_the_acp_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The bit must not depend on which agent is default: `start()` warms core.

    A daemon whose new sessions default to the ACP agent still has a core
    profile that can steer. Before `AgentRouter.start()` warmed the configured
    core, `/api/info` answered "no steer" until someone opened a core session —
    the same inversion `history_supported()` documents.
    """
    monkeypatch.delenv("NINI_STEER", raising=False)
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))

    home, workspace = _home(tmp_path, default="acp")
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    )
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        info = client.get("/api/info").json()
        assert info["agents"]["default"] == "acp"
        assert "prompt.steer" in info["capabilities"]
