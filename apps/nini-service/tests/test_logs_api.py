"""`/api/logs` and `/api/local-workspaces`: browser parity for the desktop's
"open logs" and workspace list."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime


def _client(tmp_path: Path) -> tuple[TestClient, Path]:
    workspace = tmp_path / "ws"
    workspace.mkdir()
    home = tmp_path / "home"
    (home / "logs").mkdir(parents=True)
    app = create_app(
        settings=Settings(home=home, workspace=workspace, e2e="off"),
        runtime=MemoryRuntime(workspace=workspace),
    )
    client = TestClient(app, client=("127.0.0.1", 51000))
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client, home


def test_logs_tail_and_refusal(tmp_path: Path) -> None:
    client, home = _client(tmp_path)
    (home / "logs" / "service.log").write_text(
        "\n".join(f"line{i}" for i in range(300)), encoding="utf-8"
    )
    with client:
        tail = client.get("/api/logs", params={"name": "service", "tail": 10})
        assert tail.status_code == 200
        assert tail.json()["lines"] == [f"line{i}" for i in range(290, 300)]
        bad = client.get("/api/logs", params={"name": "../secret"})
        assert bad.status_code == 422
        missing = client.get("/api/logs", params={"name": "restart"})
        assert missing.status_code == 200 and missing.json()["lines"] == []


def test_local_workspaces_reports_siblings_and_the_running_daemon(tmp_path: Path) -> None:
    client, home = _client(tmp_path)
    sibling = home.parent / "other"
    sibling.mkdir()
    (sibling / "service.json").write_text(json.dumps({"url": "http://127.0.0.1:5000", "pid": 12}))
    port_only = home.parent / "port-only"
    port_only.mkdir()
    (port_only / "service.json").write_text(
        json.dumps({"host": "127.0.0.1", "port": 5001, "pid": 13})
    )
    with client:
        response = client.get("/api/local-workspaces")
    assert response.status_code == 200
    body = response.json()
    names = {item["name"]: item for item in body["items"]}
    assert body["active"] == "home"
    assert names["home"]["active"] is True
    assert names["other"]["running"] is True and names["other"]["url"] == "http://127.0.0.1:5000"
    assert names["port-only"]["running"] is True
    assert names["port-only"]["url"] == "http://127.0.0.1:5001"
