"""One daemon, several agents: routing, binding and the agent catalogue (ADR-0006).

Two real adapter subprocesses (the same tiny echo agent the router tests use) are
configured as ``[[runtime.agents]]``. The daemon must build an `AgentRouter`
instead of a single `RemoteRuntime`, bind each session to the agent it names, and
tag every event with the agent that produced it.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import httpx
import pytest
import websockets
from fastapi.testclient import TestClient
from live_server import LiveServer
from nini_service.app import create_app
from nini_service.config import Settings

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


def _config() -> str:
    return (
        '[runtime]\nkind = "adapter"\ndefault = "alpha"\n\n'
        "[[runtime.agents]]\n"
        'id = "alpha"\n'
        f"command = {json.dumps(_command('alpha'))}\n\n"
        "[[runtime.agents]]\n"
        'id = "beta"\n'
        f"command = {json.dumps(_command('beta'))}\n"
    )


def _app(tmp_path: Path):
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(_config(), encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    return create_app(settings=settings)


def _client(app) -> TestClient:
    client = TestClient(app)
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


def test_two_profiles_expose_a_catalogue_and_the_multi_capability(tmp_path: Path) -> None:
    app = _app(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        info = client.get("/api/info").json()
        assert info["runtime"] == "adapter"
        assert info["runtime_error"] is None
        assert "agents.multi" in info["capabilities"]
        agents = info["agents"]
        assert agents["default"] == "alpha"
        assert [item["id"] for item in agents["items"]] == ["nini", "alpha", "beta"]
        assert [item["default"] for item in agents["items"]] == [False, True, False]

        catalogue = client.get("/api/agents").json()
        assert catalogue == agents


def test_router_with_a_core_profile_reports_the_turn_budgets(tmp_path: Path) -> None:
    """`/api/info` used to answer null for every §34 knob behind the router."""
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(
        (
            '[runtime]\nkind = "adapter"\n'
            "max_iterations = 12\n"
            "max_auto_continues = 2\n"
            "max_turn_steps = 42\n"
            "turn_budget_seconds = 900\n"
            "turn_budget_tokens = 250000\n"
            "auto_continue_on_budget = false\n"
            "turn_total_seconds = 3600\n"
            "turn_total_tokens = 1500000\n\n"
            "[[runtime.agents]]\n"
            'id = "nini"\n'
            'name = "Nini"\n'
            'transport = "core"\n\n'
            "[[runtime.agents]]\n"
            'id = "alpha"\n'
            f"command = {json.dumps(_command('alpha'))}\n"
        ),
        encoding="utf-8",
    )
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    settings = Settings.from_env(
        home=home, workspace=workspace, watch=False, host="127.0.0.1", port=4096, e2e="off"
    )
    app = create_app(settings=settings)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        info = client.get("/api/info").json()
    assert info["runtime"] == "adapter"
    assert info["max_iterations"] == 12
    assert info["max_auto_continues"] == 2
    assert info["max_turn_steps"] == 42
    assert info["turn_budget_seconds"] == 900.0
    assert info["turn_budget_tokens"] == 250_000
    assert info["auto_continue_on_budget"] is False
    assert info["turn_total_seconds"] == 3600.0
    assert info["turn_total_tokens"] == 1_500_000
    assert info["turn"] == {
        "steps": 12,
        "max_auto_continues": 2,
        "max_turn_steps": 42,
        "budget_seconds": 900.0,
        "budget_tokens": 250_000,
        "auto_continue_on_budget": False,
        "total_seconds": 3600.0,
        "total_tokens": 1_500_000,
    }
    assert "turn.budget" in info["capabilities"]


def test_one_profile_does_not_declare_agents(tmp_path: Path) -> None:
    """Zero-breakage: a single adapter keeps the pre-multi-agent `/api/info`."""
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.toml").write_text(
        '[runtime]\nkind = "adapter"\ncommand = ' + json.dumps(_command("solo")) + "\n",
        encoding="utf-8",
    )
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    )
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        info = client.get("/api/info").json()
        assert "agents.multi" not in info["capabilities"]
        assert "agents" not in info
        assert client.get("/api/agents").json()["items"][0]["id"] == "nini"


def test_create_session_binds_the_named_agent_and_rejects_a_typo(tmp_path: Path) -> None:
    app = _app(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"

        created = client.post("/api/sessions", json={"title": "on beta", "agent": "beta"})
        assert created.status_code == 201
        payload = created.json()
        assert payload["agent"] == "beta"

        fetched = client.get(f"/api/sessions/{payload['id']}").json()
        assert fetched["agent"] == "beta"
        snapshot = client.get(f"/api/sessions/{payload['id']}/snapshot").json()
        assert snapshot["session"]["agent"] == "beta"

        # T812: no `transport="core"` profile means no Nini to bind; a pure
        # adapter router (no local store) keeps its configured default agent.
        defaulted = client.post("/api/sessions", json={"title": "no agent"}).json()
        assert defaulted["agent"] == "alpha"
        assert defaulted["engine"] == "alpha"

        unknown = client.post("/api/sessions", json={"agent": "gamma"})
        assert unknown.status_code == 422
        assert unknown.json()["code"] == "unknown_agent"

        listed = {
            item["id"]: item.get("agent") for item in client.get("/api/sessions").json()["items"]
        }
        assert listed == {payload["id"]: "beta", defaulted["id"]: "alpha"}


def test_a_prompt_reaches_the_bound_agent_and_events_say_who_answered(tmp_path: Path) -> None:
    live = LiveServer(_app(tmp_path)).start()
    try:
        asyncio.run(_prompt_beta(live))
    finally:
        live.stop()


async def _prompt_beta(live: LiveServer) -> None:
    headers = live.headers
    async with httpx.AsyncClient(base_url=live.http, headers=headers, timeout=15) as api:
        created = (await api.post("/api/sessions", json={"agent": "beta", "title": "b"})).json()
        session_id = created["id"]
        assert created["agent"] == "beta"

        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as socket:
            hello = json.loads(await asyncio.wait_for(socket.recv(), 5))
            assert hello["type"] == "server.hello"

            answer = await api.post(f"/api/sessions/{session_id}/prompt", json={"text": "hello"})
            assert answer.status_code == 200

            seen: list[dict] = []
            while not any(event["type"] == "message.created" for event in seen):
                seen.append(json.loads(await asyncio.wait_for(socket.recv(), 10)))

        assert all(event.get("agent") == "beta" for event in seen), seen
        assert any(event["session"] == session_id for event in seen)

        messages = (await api.get(f"/api/sessions/{session_id}/messages")).json()["items"]
        assert [part["text"] for message in messages for part in message["parts"]] == ["beta:hello"]
        # The binding survived the turn: the stored session still names beta.
        assert (await api.get(f"/api/sessions/{session_id}")).json()["agent"] == "beta"


def test_unknown_agent_on_a_single_agent_daemon_is_422(tmp_path: Path) -> None:
    """Without a catalogue there is exactly one known id; anything else is a 422."""
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.toml").write_text(
        '[runtime]\nkind = "adapter"\ncommand = ' + json.dumps(_command("solo")) + "\n",
        encoding="utf-8",
    )
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    )
    with _client(app) as client:
        assert client.post("/api/sessions", json={"agent": "default"}).status_code == 201
        wrong = client.post("/api/sessions", json={"agent": "beta"})
        assert wrong.status_code == 422
        assert wrong.json()["code"] == "unknown_agent"


def test_a_router_served_runtime_is_not_a_second_owner_file_writer(tmp_path: Path) -> None:
    """T1038: in multi-adapter mode exactly one object writes ``agent_sessions.json``.

    The file *tolerates* a second writer since T1038 (each write merges over a
    fresh read), but a `RemoteRuntime` seeds its in-memory owner map once, at
    construction, so wiring ``owners_path`` here would make reads answer from a
    stale snapshot while the router owns the live view. The router's
    ``sessions_cache`` is the single live writer/reader; every runtime under it
    must keep ``owners_path`` unset.
    """
    app = _app(tmp_path)
    with _client(app) as client:
        created = client.post("/api/sessions", json={"title": "on alpha", "agent": "alpha"})
        assert created.status_code == 201
        router = app.state.runtime
        runtime = router.registry.runtime("alpha")
        assert runtime._owner_store is None, (  # noqa: SLF001 - the wiring itself
            "a router-served runtime must not be handed owners_path: the router's "
            "cache is the owner file's one live writer (T1038)"
        )
        # The router itself did persist the binding/agent fact, so the file is in
        # use by exactly that one writer.
        stored = json.loads((tmp_path / "home" / "agent_sessions.json").read_text("utf-8"))
        assert stored["sessions"][created.json()["id"]]["agent"] == "alpha"


pytestmark = pytest.mark.filterwarnings("ignore::pytest.PytestUnhandledThreadExceptionWarning")
