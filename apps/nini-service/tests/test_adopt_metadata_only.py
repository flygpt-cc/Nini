"""`POST /api/agents/{id}/sessions/adopt` == bind and open, never copy or cache a row.

Agent mode v2 keeps the endpoint for old clients, but the agent's own list is the
only session index: adopting an id must not add a local row (the adapter file is
a UI-metadata whitelist — pin / user title / model / agent). The response keeps
its documented shape ``{session, already}``.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.router import AgentRouter, SessionBindings
from nini_protocol import Session
from nini_service.app import create_app
from nini_service.config import Settings

META_KEYS = {"id", "agent", "pinned_at", "title_override", "model"}


class _Agent:
    """One agent with one own session (what the bridge's `session/list` returns)."""

    agent_id = "alpha"
    connected = True
    pid = None
    runtime_error = None
    capabilities: dict[str, Any] = {"sessions.adopt": True, "sessions.remote": True}

    def __init__(self) -> None:
        self.rows = {"ses_own_1": Session(id="ses_own_1", title="own", cwd="/tmp/ws")}

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    def subscribe(self):
        async def _gen():
            if False:  # pragma: no cover
                yield {}

        return _gen()

    async def list_sessions(self, limit: int = 50) -> list[Session]:
        return list(self.rows.values())[:limit]

    async def get_session(self, session_id: str) -> Session:
        return self.rows[session_id]

    async def adopt_session(
        self, session_id: str, *, title: str | None = None, cwd: str | None = None
    ) -> tuple[Session, bool]:
        if session_id not in self.rows:
            raise KeyError(session_id)
        return self.rows[session_id], True


def test_adopt_returns_the_row_and_writes_no_local_session_row(tmp_path: Path) -> None:
    home = tmp_path / "home"
    workspace = tmp_path / "ws"
    home.mkdir()
    workspace.mkdir()
    agent = _Agent()
    registry = AgentRegistry(
        [AgentSpec(id="alpha", command=["true"], default=True, restart=False)],
        factory=lambda _spec: agent,
    )
    router = AgentRouter(registry, bindings=SessionBindings(home / "agents.json"))
    app = create_app(
        settings=Settings(home=home, workspace=workspace, e2e="off"),
        runtime=router,
    )

    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        response = client.post(
            "/api/agents/alpha/sessions/adopt",
            json={"id": "ses_own_1", "title": "接入的会话"},
        )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["already"] is True  # the agent's list is the only index
    assert body["session"]["id"] == "ses_own_1"
    assert body["session"]["title"] == "接入的会话"
    assert body["session"]["agent"] == "alpha"

    cache_file = home / "agent_sessions.json"
    if cache_file.exists():
        stored = __import__("json").loads(cache_file.read_text(encoding="utf-8"))["sessions"]
        for row in stored.values():
            assert set(row) <= META_KEYS
        raw = cache_file.read_text(encoding="utf-8")
        forbidden = ('"title":', '"cwd"', '"status"', '"updated_at"', '"path"', '"project_id"')
        for key in forbidden:
            assert key not in raw
