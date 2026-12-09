"""R1: `GET/POST /api/workspaces` and the multi-root `cwd` check.

The daemon's writable set is ``workspace ∪ projects.path``. These tests pin the
three things that make that real:

* registering a directory is loopback-only, idempotent and validates the path;
* ``POST /api/sessions {"cwd"}`` accepts a registered root (and its subdirs)
  and refuses everything else with ``403 root_not_allowed``;
* ``POST /api/pty {"cwd"}`` follows the same set, so a terminal can open in a
  project root without the daemon pretending ``/`` is fine.
"""

from __future__ import annotations

import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_core.roots import project_id, project_name
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime


def build_app(workspace: Path, home: Path):
    """The normal test app, built here to keep the loopback client explicit."""
    settings = Settings(home=home, workspace=workspace, e2e="off")
    return create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))


@pytest.fixture
def local_client(workspace: Path, tmp_path: Path) -> Iterator[TestClient]:
    """A loopback client: `/api/workspaces` is only for this machine."""
    app = build_app(workspace, tmp_path / "home")
    with TestClient(app, client=("127.0.0.1", 51000)) as test_client:
        test_client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield test_client


@pytest.fixture
def project(tmp_path: Path) -> Path:
    root = tmp_path / "other-repo"
    root.mkdir()
    (root / "src").mkdir()
    (root / "src" / "main.py").write_text("print('hi')\n", encoding="utf-8")
    return root


def register(client: TestClient, path: Path | str) -> dict[str, Any]:
    response = client.post("/api/workspaces", json={"path": str(path)})
    assert response.status_code == 200, response.text
    return response.json()["root"]


# ------------------------------------------------------------------ register
def test_register_and_list(local_client: TestClient, project: Path) -> None:
    root = register(local_client, project)
    assert root["path"] == str(project.resolve())
    assert root["id"] == project_id(project)
    assert root["name"] == project_name(project)
    assert root["last_used"]

    body = local_client.get("/api/workspaces").json()
    assert body["workspace"] == str(local_client.app.state.settings.workspace)
    assert [row["path"] for row in body["roots"]] == [str(project.resolve())]


def test_register_is_idempotent(local_client: TestClient, project: Path) -> None:
    first = register(local_client, project)
    time.sleep(0.01)  # last_used has millisecond precision
    second = register(local_client, project)
    assert second["id"] == first["id"]
    assert second["created_at"] == first["created_at"]
    assert second["last_used"] >= first["last_used"]
    assert len(local_client.get("/api/workspaces").json()["roots"]) == 1


def test_register_is_loopback_only(workspace: Path, tmp_path: Path) -> None:
    app = build_app(workspace, tmp_path / "home")
    with TestClient(app, client=("192.0.2.7", 4444)) as remote:
        remote.headers["Authorization"] = f"Bearer {app.state.token}"
        response = remote.post("/api/workspaces", json={"path": str(tmp_path)})
    assert response.status_code == 403
    assert response.json()["code"] == "local_only"


def test_register_rejects_non_directory(local_client: TestClient, tmp_path: Path) -> None:
    file = tmp_path / "not-a-dir.txt"
    file.write_text("x", encoding="utf-8")
    response = local_client.post("/api/workspaces", json={"path": str(file)})
    assert response.status_code == 422
    assert "not an existing directory" in response.json()["message"]


def test_register_requires_a_path(local_client: TestClient) -> None:
    assert local_client.post("/api/workspaces", json={"path": "  "}).status_code == 422


def test_register_rejects_the_filesystem_root(local_client: TestClient, project: Path) -> None:
    """Registering `/` (or `C:\\`) would make the whole machine writable."""
    root = Path.cwd().anchor
    response = local_client.post("/api/workspaces", json={"path": root})
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "path_too_broad"
    assert "project" in body["message"]
    assert local_client.get("/api/workspaces").json()["roots"] == []

    # A concrete directory is still accepted right after the refusal.
    assert register(local_client, project)["path"] == str(project.resolve())


def test_info_advertises_workspaces(local_client: TestClient) -> None:
    assert "workspaces" in local_client.get("/api/info").json()["capabilities"]


# ------------------------------------------------------------------- sessions
def test_session_cwd_in_registered_root(
    local_client: TestClient, project: Path, workspace: Path
) -> None:
    register(local_client, project)
    response = local_client.post("/api/sessions", json={"cwd": str(project)})
    assert response.status_code == 201, response.text
    assert response.json()["cwd"] == str(project.resolve())

    # A subdirectory of a registered root is allowed too.
    nested = local_client.post("/api/sessions", json={"cwd": str(project / "src")})
    assert nested.status_code == 201, nested.text
    assert nested.json()["cwd"] == str((project / "src").resolve())

    # The workspace itself never needs registering.
    inside = local_client.post("/api/sessions", json={"cwd": str(workspace / "src")})
    assert inside.status_code == 201


def test_session_cwd_outside_roots_is_403(local_client: TestClient, project: Path) -> None:
    response = local_client.post("/api/sessions", json={"cwd": str(project)})
    assert response.status_code == 403
    body = response.json()
    assert body["code"] == "root_not_allowed"
    assert str(project.resolve()) in body["message"]
    assert "POST /api/workspaces" in body["message"]


def test_session_cwd_tmp_works_only_after_registration(
    local_client: TestClient, tmp_path: Path
) -> None:
    """The original bug report: `{"cwd": "/tmp"}` used to be a hard 403."""
    scratch = tmp_path / "scratch"  # stand-in for /tmp (never write there)
    scratch.mkdir()
    assert local_client.post("/api/sessions", json={"cwd": str(scratch)}).status_code == 403
    register(local_client, scratch)
    assert local_client.post("/api/sessions", json={"cwd": str(scratch)}).status_code == 201


# ------------------------------------------------------------------------ pty
def test_pty_opens_in_registered_root(local_client: TestClient, project: Path) -> None:
    register(local_client, project)
    response = local_client.post("/api/pty", json={"cwd": str(project / "src"), "rows": 24})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["cwd"] == str((project / "src").resolve())
    # The fixture's TestClient runs the lifespan on exit, which stops every PTY.


def test_pty_outside_roots_is_403(local_client: TestClient, project: Path) -> None:
    response = local_client.post("/api/pty", json={"cwd": str(project)})
    assert response.status_code == 403
    body = response.json()
    # R4.2: the refusal carries the one-line fix, not just a status code.
    assert body["code"] == "root_not_allowed"
    assert body["hint"] == f"nini workspace add {project.resolve()}"
    assert "registered project root" in body["message"]


# -------------------------------------------------------------------- remove
def test_remove_is_idempotent_and_forgets_the_root(local_client: TestClient, project: Path) -> None:
    register(local_client, project)
    first = local_client.delete("/api/workspaces", params={"path": str(project)})
    assert first.status_code == 200, first.text
    assert first.json()["removed"] is True
    assert local_client.get("/api/workspaces").json()["roots"] == []

    again = local_client.delete("/api/workspaces", params={"path": str(project)})
    assert again.status_code == 200
    assert again.json()["removed"] is False

    # The directory is not writable any more: the same 403 as never registering.
    assert local_client.post("/api/sessions", json={"cwd": str(project)}).status_code == 403


def test_remove_refuses_a_root_with_sessions(local_client: TestClient, project: Path) -> None:
    register(local_client, project)
    for index in range(6):
        created = local_client.post(
            "/api/sessions", json={"cwd": str(project), "title": f"s{index}"}
        )
        assert created.status_code == 201, created.text

    response = local_client.delete("/api/workspaces", params={"path": str(project)})
    assert response.status_code == 409
    body = response.json()
    assert body["code"] == "root_in_use"
    assert body["details"]["total"] == 6
    assert len(body["details"]["sessions"]) == 5  # the first five, not all six
    assert body["hint"].endswith("--force")
    # Still registered, still writable.
    assert [row["path"] for row in local_client.get("/api/workspaces").json()["roots"]]


def test_remove_force_keeps_the_sessions(local_client: TestClient, project: Path) -> None:
    register(local_client, project)
    session = local_client.post("/api/sessions", json={"cwd": str(project)}).json()
    forced = local_client.delete("/api/workspaces", params={"path": str(project), "force": True})
    assert forced.status_code == 200, forced.text
    assert forced.json()["removed"] is True
    # The session is untouched: same cwd, still readable.
    kept = local_client.get(f"/api/sessions/{session['id']}").json()
    assert kept["cwd"] == str(project.resolve())


def test_workspace_itself_cannot_be_removed(local_client: TestClient, workspace: Path) -> None:
    response = local_client.delete("/api/workspaces", params={"path": str(workspace)})
    assert response.status_code == 409
    assert response.json()["code"] == "workspace_not_removable"


def test_remove_is_loopback_only(workspace: Path, tmp_path: Path, project: Path) -> None:
    app = build_app(workspace, tmp_path / "home")
    with TestClient(app, client=("192.0.2.7", 4444)) as remote:
        remote.headers["Authorization"] = f"Bearer {app.state.token}"
        response = remote.delete("/api/workspaces", params={"path": str(project)})
    assert response.status_code == 403
    assert response.json()["code"] == "local_only"


def test_remove_requires_a_path(local_client: TestClient) -> None:
    assert local_client.delete("/api/workspaces").status_code == 422


def test_a_registered_root_is_listed_as_a_project_and_resolves(
    local_client: TestClient, project: Path
) -> None:
    """A newly added directory has no sessions yet, but the switcher must see it."""
    root = register(local_client, project)
    items = local_client.get("/api/projects").json()["items"]
    by_path = {item["path"]: item for item in items}
    assert root["path"] in by_path, "the registered root is a project row"
    assert by_path[root["path"]]["sessions"] == 0
