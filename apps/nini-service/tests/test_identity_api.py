"""`user_id` is exposed on `/api/info` and `server.hello` (docs/IDENTITY.md)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from nini_core import identity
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
    settings = Settings(home=tmp_path / "home", workspace=workspace, e2e="off")
    runtime = MemoryRuntime(workspace=workspace)
    return create_app(settings=settings, runtime=runtime)


def test_api_info_user_id_matches_the_identity_function(identity_app, tmp_path: Path) -> None:
    expected = compute_user_id(PLATFORM_ID, USERNAME)
    assert identity_app.state.identity.user_id == expected
    # The OS-user-global override is used, never `<settings.home>/identity.json`.
    assert identity_app.state.identity.cache_path == tmp_path / "identity.json"
    with TestClient(identity_app) as client:
        client.headers["Authorization"] = f"Bearer {identity_app.state.token}"
        info = client.get("/api/info").json()
    assert info["user_id"] == expected


def test_service_migrates_a_legacy_home_identity_to_the_global_path(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("NINI_IDENTITY_FILE", raising=False)
    monkeypatch.setenv("NINI_PLATFORM_ID", "legacy-service-platform")
    monkeypatch.setenv("NINI_USERNAME", "legacy-service-user")
    fake_home = tmp_path / "os-user-home"
    fake_home.mkdir()
    monkeypatch.setattr(identity.Path, "home", classmethod(lambda cls: fake_home))

    expected = compute_user_id("legacy-service-platform", "legacy-service-user")
    home = tmp_path / "legacy-home"
    legacy = home / "identity.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(
        json.dumps(
            {
                "version": 1,
                "user_id": expected,
                "platform": "test-platform",
                "platform_source": "env",
                "created_at": "2020-01-01T00:00:00+00:00",
            }
        ),
        encoding="utf-8",
    )

    app = create_app(
        settings=Settings(home=home, workspace=workspace, e2e="off"),
        runtime=MemoryRuntime(workspace=workspace),
    )
    assert app.state.identity.user_id == expected
    assert app.state.identity.cache_path == fake_home / ".nini" / "identity.json"
    assert app.state.identity.migrated_from == legacy
    assert legacy.is_file(), "the legacy file is copied, not deleted"


def test_server_hello_carries_the_same_user_id(identity_app) -> None:
    expected = compute_user_id(PLATFORM_ID, USERNAME)
    with TestClient(identity_app) as client:
        with client.websocket_connect(f"/ws?token={identity_app.state.token}") as ws:
            hello = json.loads(ws.receive_text())
    assert hello["type"] == "server.hello"
    assert hello["data"]["user_id"] == expected
