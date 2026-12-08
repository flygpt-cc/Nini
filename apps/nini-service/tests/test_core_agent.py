"""The built-in runtime as one profile of the multi-agent router (ADR-0006).

Two seams are covered end to end:

* ``transport = "core"`` in ``[[runtime.agents]]``: `/api/info` lists the built-in
  agent next to an external adapter, sessions route to both, and events say which
  one answered;
* migration: a session created by a single-core daemon (no `agent` column) keeps
  working after the same home switches to multi-agent mode — its first call binds
  it to the core profile instead of 404-ing.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
import sys
from pathlib import Path

import httpx
import pytest
import websockets
from fastapi.testclient import TestClient
from live_server import LiveServer
from nini_adapter.config import AgentSpec
from nini_core.api import SqliteRuntime
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.core_agent import CoreAgentRuntime

HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Message, Session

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
        return []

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


def _multi_config() -> str:
    return (
        '[runtime]\nkind = "adapter"\ndefault = "nini"\n\n'
        "[[runtime.agents]]\n"
        'id = "nini"\n'
        'name = "Nini"\n'
        'transport = "core"\n\n'
        "[[runtime.agents]]\n"
        'id = "echo"\n'
        'name = "Echo"\n'
        f"command = {json.dumps(_command('echo'))}\n"
    )


def _single_core_config() -> str:
    return '[runtime]\nkind = "adapter"\ntransport = "core"\nname = "Nini"\n'


def _app(tmp_path: Path, config: str, *, watch_files: bool = False):
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(config, encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    settings = Settings(home=home, workspace=workspace, watch_files=watch_files, e2e="off")
    return create_app(settings=settings)


@pytest.fixture
def offline_provider(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the core runtime on the echo provider, never the developer's real one."""
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))


def _client(app) -> TestClient:
    client = TestClient(app)
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


def test_core_and_external_profiles_share_one_catalogue(
    tmp_path: Path, offline_provider: None
) -> None:
    app = _app(tmp_path, _multi_config())
    with _client(app) as client:
        info = client.get("/api/info").json()
        assert info["runtime"] == "adapter"
        assert info["runtime_error"] is None
        # ADR-0006: a catalogue and the bit that lets a client name `agent`.
        assert "agents.multi" in info["capabilities"]
        assert "agents.items" in info["capabilities"]
        agents = info["agents"]
        assert agents["default"] == "nini"
        assert [(item["id"], item["name"], item["transport"]) for item in agents["items"]] == [
            ("nini", "Nini", "core"),
            ("echo", "Echo", "stdio"),
        ]
        assert [item["default"] for item in agents["items"]] == [True, False]

        assert client.get("/api/agents").json() == agents


def test_create_session_routes_to_core_and_to_the_external_agent(
    tmp_path: Path, offline_provider: None
) -> None:
    app = _app(tmp_path, _multi_config())
    with _client(app) as client:
        core = client.post("/api/sessions", json={"title": "built-in"})
        assert core.status_code == 201, core.text
        assert core.json()["agent"] == "nini"
        assert core.json()["id"].startswith("ses_")

        external = client.post("/api/sessions", json={"agent": "echo", "title": "external"})
        assert external.status_code == 201, external.text
        assert external.json()["agent"] == "echo"
        assert external.json()["id"] == "ses_echo_0"

        # Both agents answer their own sessions.
        assert (
            client.post(
                f"/api/sessions/{core.json()['id']}/prompt", json={"text": "hello core"}
            ).status_code
            == 200
        )
        assert (
            client.post(
                f"/api/sessions/{external.json()['id']}/prompt", json={"text": "hello echo"}
            ).status_code
            == 200
        )

        assert client.get(f"/api/sessions/{core.json()['id']}").json()["agent"] == "nini"
        assert client.get(f"/api/sessions/{external.json()['id']}").json()["agent"] == "echo"


def test_prompt_events_name_the_agent_that_answered(tmp_path: Path, offline_provider: None) -> None:
    live = LiveServer(_app(tmp_path, _multi_config())).start()
    try:
        asyncio.run(_prompt_both(live))
    finally:
        live.stop()


async def _prompt_both(live: LiveServer) -> None:
    async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=30) as api:
        core = (await api.post("/api/sessions", json={"title": "core"})).json()
        external = (await api.post("/api/sessions", json={"agent": "echo"})).json()

        async with websockets.connect(f"{live.ws}/ws?since=0&token={live.token}") as socket:
            hello = json.loads(await asyncio.wait_for(socket.recv(), 10))
            assert hello["type"] == "server.hello"

            assert (
                await api.post(f"/api/sessions/{core['id']}/prompt", json={"text": "hi core"})
            ).status_code == 200
            assert (
                await api.post(f"/api/sessions/{external['id']}/prompt", json={"text": "hi echo"})
            ).status_code == 200

            ids = {core["id"], external["id"]}
            seen: list[dict] = []
            for _ in range(400):
                try:
                    seen.append(json.loads(await asyncio.wait_for(socket.recv(), 5)))
                except TimeoutError:
                    break
                owners = {
                    event.get("agent")
                    for event in seen
                    if event.get("session") in ids and event.get("agent")
                }
                core_done = any(
                    event.get("session") == core["id"] and event.get("type") == "turn.finished"
                    for event in seen
                )
                if {"nini", "echo"} <= owners and core_done:
                    break

    core_events = [event for event in seen if event.get("session") == core["id"]]
    echo_events = [event for event in seen if event.get("session") == external["id"]]
    assert core_events and echo_events
    assert {event.get("agent") for event in core_events} == {"nini"}
    assert {event.get("agent") for event in echo_events} == {"echo"}
    assert any(event["type"] == "part.delta" for event in core_events)


def test_pinned_sessions_survive_the_multi_agent_switch(
    tmp_path: Path, offline_provider: None
) -> None:
    """The P0 regression: switching to the router must not hide existing pins."""
    app = _app(tmp_path, _multi_config())
    with _client(app) as client:
        assert "sessions.pin" in client.get("/api/info").json()["capabilities"]

        session = client.post("/api/sessions", json={"title": "pin me"}).json()
        assert session["agent"] == "nini"
        assert session["pinned_at"] is None

        response = client.post(f"/api/sessions/{session['id']}/pin")
        assert response.status_code == 200, response.text
        assert response.json()["ok"] is True
        pinned_at = response.json()["session"]["pinned_at"]
        assert pinned_at is not None and pinned_at.endswith("Z")

        # The list's `pinned` block is no longer empty, and the row is not
        # repeated in `items` (contract §32 lifts it out).
        listing = client.get("/api/sessions").json()
        assert [item["id"] for item in listing["pinned"]] == [session["id"]]
        assert session["id"] not in [item["id"] for item in listing["items"]]

        detail = client.get(f"/api/sessions/{session['id']}").json()
        assert detail["pinned_at"] == pinned_at
        assert detail["agent"] == "nini"

        assert (
            client.delete(f"/api/sessions/{session['id']}/pin").json()["session"]["pinned_at"]
            is None
        )
        assert client.get("/api/sessions").json()["pinned"] == []


def test_external_agent_pin_is_local_metadata_in_multi_agent_mode(
    tmp_path: Path, offline_provider: None
) -> None:
    """Pins are adapter-local UI metadata: an echo agent needs no pin hook."""
    app = _app(tmp_path, _multi_config())
    with _client(app) as client:
        session = client.post("/api/sessions", json={"agent": "echo", "title": "echo"}).json()
        response = client.post(f"/api/sessions/{session['id']}/pin")
        assert response.status_code == 200, response.text
        assert response.json()["session"]["pinned_at"] is not None
        # The pinned block is served by the adapter, not by the agent.
        pinned = {item["id"] for item in client.get("/api/sessions").json()["pinned"]}
        assert session["id"] in pinned


def test_a_session_from_before_the_switch_is_adopted_by_core(
    tmp_path: Path, offline_provider: None
) -> None:
    """Migration: an unbound session row must keep working, not 404."""
    with _client(_app(tmp_path, _single_core_config())) as client:
        created = client.post("/api/sessions", json={"title": "old history"})
        assert created.status_code == 201, created.text
        session_id = created.json()["id"]
        # Pre-multi-agent wire shape: the session does not name an agent yet.
        assert created.json().get("agent") is None

    app = _app(tmp_path, _multi_config())
    with _client(app) as client:
        prompted = client.post(f"/api/sessions/{session_id}/prompt", json={"text": "still here"})
        assert prompted.status_code == 200, prompted.text

        # The binding was persisted and stamped on the row.
        fetched = client.get(f"/api/sessions/{session_id}").json()
        assert fetched["agent"] == "nini"
        bindings = json.loads((tmp_path / "home" / "agents.json").read_text(encoding="utf-8"))
        assert bindings[session_id] == "nini"

        snapshot = client.get(f"/api/sessions/{session_id}/snapshot").json()
        assert snapshot["session"]["agent"] == "nini"
        texts = [
            part.get("text") or ""
            for message in snapshot["messages"]
            for part in message.get("parts") or []
        ]
        assert any("still here" in text for text in texts)


def test_an_imported_mirror_is_not_listed_or_prompted_as_a_core_session(
    tmp_path: Path, offline_provider: None
) -> None:
    """The P0: a core row the OpenCode importer wrote is a *copy*, not a session.

    Before the guard, an unbound ``oc_ses_*`` row was adopted by the core profile
    (and re-claimed on every listing), so a prompt wrote core turns into a copy
    of an opencode conversation that belongs to another agent.
    """
    with _client(_app(tmp_path, _single_core_config())) as client:
        session_id = client.post("/api/sessions", json={"title": "imported"}).json()["id"]

    # Simulate the importer: same row, but its provenance now says opencode.
    with sqlite3.connect(tmp_path / "home" / "nini.db") as conn:
        conn.execute(
            "UPDATE sessions SET source = 'opencode', source_id = 'ses_original' WHERE id = ?",
            (session_id,),
        )
        conn.commit()

    with _client(_app(tmp_path, _multi_config())) as client:
        listing = client.get("/api/sessions").json()
        assert session_id not in [row["id"] for row in listing["items"] + listing["pinned"]]
        assert client.get(f"/api/sessions/{session_id}").status_code == 404
        prompt = client.post(f"/api/sessions/{session_id}/prompt", json={"text": "hi"})
        assert prompt.status_code == 404

    bindings_path = tmp_path / "home" / "agents.json"
    bindings = (
        json.loads(bindings_path.read_text(encoding="utf-8")) if bindings_path.exists() else {}
    )
    assert session_id not in bindings
    # And nothing was written: no user turn, no answer.
    with sqlite3.connect(tmp_path / "home" / "nini.db") as conn:
        count = conn.execute(
            "SELECT count(*) FROM messages WHERE session = ?", (session_id,)
        ).fetchone()[0]
    assert count == 0


@pytest.mark.asyncio
async def test_subscribe_reports_core_turn_events(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    core = SqliteRuntime(db_path=tmp_path / "core.db", workspace=tmp_path / "workspace")
    wrapper = CoreAgentRuntime(core, AgentSpec(id="nini", name="Nini", transport="core"))
    await wrapper.start()
    try:
        session = await wrapper.create_session(title="events")
        received: list[dict] = []

        async def drain() -> None:
            async for event in wrapper.subscribe():
                received.append(event)

        task = asyncio.create_task(drain())
        try:
            await wrapper.prompt(session.id, "hello")
            for _ in range(200):
                if any(event.get("type") == "turn.finished" for event in received):
                    break
                await asyncio.sleep(0.05)
        finally:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

        types = [event["type"] for event in received]
        assert "turn.started" in types
        assert "part.delta" in types
        assert "turn.finished" in types
        assert all(
            set(event) == {"v", "seq", "ts", "type", "session", "data"} for event in received
        )
        assert all(event["session"] == session.id for event in received if event["session"])
    finally:
        await core.stop()


@pytest.mark.asyncio
async def test_resolve_permission_translates_a_miss_to_keyerror(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    core = SqliteRuntime(db_path=tmp_path / "core.db", workspace=tmp_path / "workspace")
    wrapper = CoreAgentRuntime(core, AgentSpec(id="nini", name="Nini", transport="core"))
    await core.start()
    try:
        with pytest.raises(KeyError):
            await wrapper.resolve_permission("req_missing", "allow")
    finally:
        await core.stop()


@pytest.mark.asyncio
async def test_core_wrapper_delegates_pinning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    core = SqliteRuntime(db_path=tmp_path / "core.db", workspace=tmp_path / "workspace")
    wrapper = CoreAgentRuntime(core, AgentSpec(id="nini", name="Nini", transport="core"))
    await wrapper.start()
    try:
        session = await wrapper.create_session(title="pin me")
        assert await wrapper.list_pinned_sessions() == []

        pinned = await wrapper.pin_session(session.id, pinned=True)
        assert pinned.id == session.id
        assert pinned.pinned_at is not None

        block = await wrapper.list_pinned_sessions()
        assert [item.id for item in block] == [session.id]

        unpinned = await wrapper.pin_session(session.id, pinned=False)
        assert unpinned.pinned_at is None
        assert await wrapper.list_pinned_sessions() == []
    finally:
        await core.stop()
