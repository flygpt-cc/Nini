"""`/api/identity`: the four workspace files the desktop editor edits."""

from __future__ import annotations

import stat
from pathlib import Path

from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime


def _client(tmp_path: Path) -> tuple[TestClient, Path]:
    workspace = tmp_path / "ws"
    workspace.mkdir()
    home = tmp_path / "home"
    app = create_app(
        settings=Settings(home=home, workspace=workspace, e2e="off"),
        runtime=MemoryRuntime(workspace=workspace),
    )
    client = TestClient(app, client=("127.0.0.1", 51000))
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client, home


def test_read_returns_empty_for_missing_files_and_the_home(tmp_path: Path) -> None:
    client, home = _client(tmp_path)
    with client:
        response = client.get("/api/identity")
    assert response.status_code == 200
    body = response.json()
    assert body["home"] == str(home)
    assert set(body["files"]) == {"IDENTITY.md", "SOUL.md", "USER.md", "MEMORY.md"}
    assert body["files"]["SOUL.md"] == ""


def test_write_round_trips_and_is_owner_only(tmp_path: Path) -> None:
    client, home = _client(tmp_path)
    with client:
        written = client.put("/api/identity", json={"file": "SOUL.md", "content": "calm\n"})
        assert written.status_code == 200
        again = client.get("/api/identity").json()
    assert again["files"]["SOUL.md"] == "calm\n"
    mode = stat.S_IMODE((home / "SOUL.md").stat().st_mode)
    assert mode == 0o600


def test_unknown_file_and_oversize_are_refused(tmp_path: Path) -> None:
    client, _home = _client(tmp_path)
    with client:
        traversal = client.put("/api/identity", json={"file": "../x", "content": "x"})
        assert traversal.status_code == 422
        huge = client.put(
            "/api/identity", json={"file": "USER.md", "content": "x" * (256 * 1024 + 1)}
        )
        assert huge.status_code == 422
