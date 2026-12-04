"""R2.2 — `PATCH /api/sessions/{id}` can move the session's cwd.

What is pinned: the two fields are independent and combinable, `updated_at`
never moves (so the history order and paging cursors stay valid), a move is
validated against `workspace ∪ projects.path`, and — on the real
``SqliteRuntime`` — ``sessions.project_id`` / ``sessions.path`` follow the root
that now holds the directory.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from nini_core.roots import project_id
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime


@pytest.fixture
def local_client(workspace: Path, tmp_path: Path) -> Iterator[TestClient]:
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, e2e="off"),
        runtime=MemoryRuntime(workspace=workspace),
    )
    with TestClient(app, client=("127.0.0.1", 51000)) as test_client:
        test_client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield test_client


@pytest.fixture
def project(tmp_path: Path) -> Path:
    root = tmp_path / "other-repo"
    (root / "src").mkdir(parents=True)
    return root


def new_session(client: TestClient, **body: Any) -> dict[str, Any]:
    response = client.post("/api/sessions", json=body or {"title": "s"})
    assert response.status_code == 201, response.text
    return response.json()


def patch(client: TestClient, session_id: str, body: dict[str, Any]) -> dict[str, Any]:
    return client.patch(f"/api/sessions/{session_id}", json=body)


# --------------------------------------------------------------------- fields
def test_move_only(local_client: TestClient, project: Path, workspace: Path) -> None:
    local_client.post("/api/workspaces", json={"path": str(project)})
    session = new_session(local_client)
    assert session["cwd"] == str(workspace)

    response = patch(local_client, session["id"], {"cwd": str(project / "src")})
    assert response.status_code == 200, response.text
    moved = response.json()["session"]
    assert moved["cwd"] == str(project / "src")
    assert moved["title"] == session["title"]
    assert moved["updated_at"] == session["updated_at"]


def test_title_still_works_alone(local_client: TestClient) -> None:
    session = new_session(local_client)
    response = patch(local_client, session["id"], {"title": "  改名  "})
    assert response.status_code == 200
    assert response.json()["session"]["title"] == "改名"
    assert response.json()["session"]["cwd"] == session["cwd"]


def test_both_fields_in_one_call_emit_one_event(
    workspace: Path, tmp_path: Path, project: Path
) -> None:
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, e2e="off"),
        runtime=MemoryRuntime(workspace=workspace),
    )
    with TestClient(app, client=("127.0.0.1", 51000)) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        client.post("/api/workspaces", json={"path": str(project)})
        session = new_session(client)
        response = client.patch(
            f"/api/sessions/{session['id']}", json={"title": "两件事", "cwd": str(project)}
        )
        assert response.status_code == 200, response.text
        body = response.json()["session"]
        assert (body["title"], body["cwd"]) == ("两件事", str(project))
        updates = [
            event
            for event in app.state.runtime._events  # the stub's replayable log
            if event.get("type") == "session.updated"
        ]
        assert len(updates) == 1
        assert updates[0]["data"]["session"]["title"] == "两件事"


# ------------------------------------------------------------------- refusals
def test_cwd_outside_the_set_is_403_root_not_allowed(
    local_client: TestClient, project: Path
) -> None:
    session = new_session(local_client)
    response = patch(local_client, session["id"], {"cwd": str(project)})
    assert response.status_code == 403
    body = response.json()
    assert body["code"] == "root_not_allowed"
    assert body["hint"] == f"nini workspace add {project.resolve()}"
    # Nothing moved.
    assert local_client.get(f"/api/sessions/{session['id']}").json()["cwd"] != str(project)


def test_cwd_that_is_a_file_is_422(local_client: TestClient, workspace: Path) -> None:
    session = new_session(local_client)
    response = patch(local_client, session["id"], {"cwd": str(workspace / "hello.txt")})
    assert response.status_code == 422
    assert response.json()["code"] == "unprocessable"


def test_empty_body_is_invalid_patch(local_client: TestClient) -> None:
    session = new_session(local_client)
    response = patch(local_client, session["id"], {})
    assert response.status_code == 422
    assert response.json()["code"] == "invalid_patch"

    blank_title = patch(local_client, session["id"], {"title": "  "})
    assert blank_title.status_code == 422
    assert blank_title.json()["code"] == "invalid_title"


def test_unknown_session_is_404(local_client: TestClient, workspace: Path) -> None:
    response = patch(local_client, "ses_missing", {"cwd": str(workspace / "src")})
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


# ------------------------------------------------------------- real runtime
def test_core_move_refreshes_project_id_and_path(core_live) -> None:
    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        project = Path(core_live.app.state.settings.workspace).parent / "other-repo"
        (project / "pkg").mkdir(parents=True, exist_ok=True)
        await runtime.register_workspace(project)

        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            created = (await api.post("/api/sessions", json={"title": "move me"})).json()
            assert created["cwd"] == str(runtime.workspace)
            before = await runtime.store.get_session(created["id"])
            assert before is not None

            response = await api.patch(
                f"/api/sessions/{created['id']}", json={"cwd": str(project / "pkg")}
            )
            assert response.status_code == 200, response.text
            moved = response.json()["session"]
            assert moved["cwd"] == str(project / "pkg")
            assert moved["updated_at"] == created["updated_at"]

            after = await runtime.store.get_session(created["id"])
            assert after is not None
            assert after["updated_at"] == before["updated_at"]
            assert after["project_id"] == project_id(project)
            assert after["path"] == "pkg"

            # The workspace is a root too: moving back clears the project path.
            back = await api.patch(
                f"/api/sessions/{created['id']}", json={"cwd": str(runtime.workspace)}
            )
            assert back.status_code == 200, back.text
            restored = await runtime.store.get_session(created["id"])
            assert restored is not None
            assert restored["project_id"] == project_id(runtime.workspace)
            assert restored["path"] == ""

    asyncio.run(scenario())


def test_runtime_without_cwd_support_is_501(workspace: Path, tmp_path: Path) -> None:
    """An older adapter runtime can rename but not move: honest 501, not a 500."""

    class _RenameOnly:
        rename_session = None  # re-installed below so the capability check passes
        update_session = None

        def __init__(self, delegate: MemoryRuntime) -> None:
            self._delegate = delegate
            self.rename_session = delegate.rename_session

        def __getattr__(self, name: str) -> Any:
            if name in {"rename_session", "update_session"}:
                raise AttributeError(name)
            return getattr(self._delegate, name)

    delegate = MemoryRuntime(workspace=workspace)
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, e2e="off"),
        runtime=_RenameOnly(delegate),
    )
    with TestClient(app, client=("127.0.0.1", 51000)) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        session = new_session(client)
        response = client.patch(f"/api/sessions/{session['id']}", json={"cwd": str(workspace)})
        assert response.status_code == 501
        assert response.json()["code"] == "cwd_unsupported"
        # Renaming still works on that runtime.
        assert (
            client.patch(f"/api/sessions/{session['id']}", json={"title": "ok"}).status_code == 200
        )
