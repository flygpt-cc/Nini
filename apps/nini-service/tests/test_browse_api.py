"""`/api/browse`: the server-side directory picker for "add project"."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime


def _client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "ws"
    workspace.mkdir()
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, e2e="off"),
        runtime=MemoryRuntime(workspace=workspace),
    )
    client = TestClient(app, client=("127.0.0.1", 51000))
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


def test_browse_lists_directories_and_a_parent(tmp_path: Path) -> None:
    root = tmp_path / "root"
    (root / "alpha").mkdir(parents=True)
    (root / "beta").mkdir()
    (root / "file.txt").write_text("x")
    (root / ".hidden").mkdir()
    client = _client(tmp_path)
    with client:
        body = client.get("/api/browse", params={"path": str(root)}).json()
    assert body["path"] == str(root.resolve())
    assert body["parent"] == str(root.parent.resolve())
    assert [item["name"] for item in body["dirs"]] == ["alpha", "beta"]
    assert body["dirs"][0]["path"] == str((root / "alpha").resolve())


def test_browse_refuses_a_file(tmp_path: Path) -> None:
    file = tmp_path / "not-a-dir"
    file.write_text("x")
    client = _client(tmp_path)
    with client:
        response = client.get("/api/browse", params={"path": str(file)})
    assert response.status_code == 422
