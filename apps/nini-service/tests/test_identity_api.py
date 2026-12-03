"""`user_id` is exposed on `/api/info` and `server.hello` (docs/IDENTITY.md)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from nini_core.identity import compute_user_id
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime

PLATFORM_ID = "SERVICE-TEST-PLATFORM"
USERNAME = "service-test-user"


@pytest.fixture
def identity_app(workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("NINI_PLATFORM_ID", PLATFORM_ID)
    monkeypatch.setenv("NINI_USERNAME", USERNAME)
    monkeypatch.delenv("NINI_IDENTITY_FILE", raising=False)
    settings = Settings(home=tmp_path / "home", workspace=workspace, e2e="off")
    runtime = MemoryRuntime(workspace=workspace)
    return create_app(settings=settings, runtime=runtime)


def test_api_info_user_id_matches_the_identity_function(identity_app) -> None:
    expected = compute_user_id(PLATFORM_ID, USERNAME)
    assert identity_app.state.identity.user_id == expected
    with TestClient(identity_app) as client:
        client.headers["Authorization"] = f"Bearer {identity_app.state.token}"
        info = client.get("/api/info").json()
    assert info["user_id"] == expected


def test_server_hello_carries_the_same_user_id(identity_app) -> None:
    expected = compute_user_id(PLATFORM_ID, USERNAME)
    with TestClient(identity_app) as client:
        with client.websocket_connect(f"/ws?token={identity_app.state.token}") as ws:
            hello = json.loads(ws.receive_text())
    assert hello["type"] == "server.hello"
    assert hello["data"]["user_id"] == expected
