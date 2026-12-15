"""`/api/identity`: the four workspace files the desktop editor edits."""

from __future__ import annotations

import stat
from pathlib import Path

import pytest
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


def test_t829_delete_identity_removes_files_and_is_idempotent(tmp_path: Path) -> None:
    """T829: DELETE really unlinks the four files (not PUT empty), twice is 200/0."""
    client, home = _client(tmp_path)
    with client:
        client.put("/api/identity", json={"file": "IDENTITY.md", "content": "a"})
        client.put("/api/identity", json={"file": "SOUL.md", "content": "b"})
        assert (home / "IDENTITY.md").exists() and (home / "SOUL.md").exists()

        first = client.delete("/api/identity")
        assert first.status_code == 200, first.text
        assert first.json() == {
            "ok": True,
            "removed": 2,
            "files": ["IDENTITY.md", "SOUL.md"],
        }
        assert not (home / "IDENTITY.md").exists(), "must be unlinked, not 0 bytes"
        assert not (home / "SOUL.md").exists()
        assert client.get("/api/identity").json()["files"]["IDENTITY.md"] == ""

        second = client.delete("/api/identity")
        assert second.status_code == 200
        assert second.json()["removed"] == 0


def test_t829_delete_identity_is_host_only() -> None:
    """The route's own lock refuses a guest with the documented 403 shape."""
    from nini_service.errors import ApiError
    from nini_service.identity_api import _require_host

    class _Guest:
        class state:  # noqa: N801 - stand-in for request.state
            actor = {"kind": "guest", "code_id": "code-A", "channel": "ch"}

    with pytest.raises(ApiError) as caught:
        _require_host(_Guest())
    assert (caught.value.status_code, caught.value.code) == (403, "guest_forbidden")
