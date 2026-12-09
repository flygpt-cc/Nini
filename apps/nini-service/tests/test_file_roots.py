"""R2.1 — `/api/files/*` accepts `?root=<abs path>` from the writable root set.

Three things are pinned here: the old client (no `root`) keeps byte-identical
behaviour, a registered root resolves relative paths *inside that root*, and
anything outside `workspace ∪ projects.path` is `403 root_not_allowed` — the
same refusal a session cwd gets.
"""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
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
    (root / "src" / "main.py").write_text("print('hi')\n", encoding="utf-8")
    (root / "README.md").write_text("# other\n", encoding="utf-8")
    return root


def register(client: TestClient, path: Path) -> None:
    response = client.post("/api/workspaces", json={"path": str(path)})
    assert response.status_code == 200, response.text


# ------------------------------------------------- active session's own cwd
def test_scoped_accepts_the_active_session_cwd_outside_the_workspace(tmp_path: Path) -> None:
    """User decision 2026-12-09: a session's mapped directory is not a boundary.

    An ACP agent can run in `$HOME`; the file panel sends `?root=<that cwd>` with
    `?session=<id>`, and the route passes the cwd as an extra root. Without the
    extra it is the same `root_not_allowed` as before.
    """

    import asyncio

    from nini_core.roots import RootNotAllowed, RootSet
    from nini_service.files import FileService

    workspace = tmp_path / "ws"
    workspace.mkdir()
    outside = tmp_path / "home"
    outside.mkdir()
    (outside / "note.txt").write_text("hello\n", encoding="utf-8")

    async def scenario() -> None:
        service = FileService(workspace, roots=lambda: _roots(RootSet(workspace)))
        with pytest.raises(RootNotAllowed):
            await service.scoped(str(outside))
        scoped = await service.scoped(str(outside), extra=[str(outside)])
        assert scoped.read("note.txt")["content"] == "hello\n"

    async def _roots(value: RootSet) -> RootSet:
        return value

    asyncio.run(scenario())


# ------------------------------------------------------------------ old client
def test_without_root_the_workspace_is_unchanged(
    local_client: TestClient, workspace: Path, project: Path
) -> None:
    """A pre-R2 client sends no `root`: same tree, same relative paths."""
    register(local_client, project)  # registering must not change the default
    tree = local_client.get("/api/files/tree", params={"path": "."}).json()
    assert tree["path"] == "."
    assert {entry["name"] for entry in tree["children"]} >= {"hello.txt", "src"}

    content = local_client.get("/api/files/content", params={"path": "hello.txt"}).json()
    assert content["path"] == "hello.txt"
    assert content["content"] == "hello\n"

    # An absolute path in another root is still an escape when `root` is absent.
    escaped = local_client.get("/api/files/content", params={"path": str(project / "README.md")})
    assert escaped.status_code == 403
    assert escaped.json()["code"] == "forbidden"


# ------------------------------------------------------------------- root=
def test_root_resolves_relative_paths_in_that_root(local_client: TestClient, project: Path) -> None:
    register(local_client, project)
    root = str(project.resolve())

    tree = local_client.get("/api/files/tree", params={"root": root}).json()
    assert tree["path"] == "."
    names = {entry["name"] for entry in tree["children"]}
    assert names >= {"src", "README.md"}
    assert "hello.txt" not in names  # never the daemon workspace by accident

    content = local_client.get(
        "/api/files/content", params={"root": root, "path": "src/main.py"}
    ).json()
    assert content["path"] == "src/main.py"
    assert content["content"] == "print('hi')\n"

    # Writes land in that root, and the optimistic-lock hash round-trips.
    written = local_client.put(
        "/api/files/content",
        params={"root": root},
        json={"path": "notes.txt", "content": "hi", "expected_hash": None},
    )
    assert written.status_code == 200, written.text
    assert (project / "notes.txt").read_text(encoding="utf-8") == "hi"
    assert not (local_client.app.state.settings.workspace / "notes.txt").exists()

    search = local_client.get("/api/files/search", params={"root": root, "q": "main"}).json()
    assert [item["path"] for item in search["items"]][0] == "src/main.py"


def test_root_accepts_an_absolute_path_inside_it(local_client: TestClient, project: Path) -> None:
    register(local_client, project)
    response = local_client.get(
        "/api/files/content",
        params={"root": str(project), "path": str(project / "README.md")},
    )
    assert response.status_code == 200, response.text
    assert response.json()["path"] == "README.md"


def test_root_outside_the_set_is_403_root_not_allowed(
    local_client: TestClient, tmp_path: Path
) -> None:
    outside = tmp_path / "not-registered"
    outside.mkdir()
    (outside / "secret.txt").write_text("secret", encoding="utf-8")

    response = local_client.get(
        "/api/files/content", params={"root": str(outside), "path": "secret.txt"}
    )
    assert response.status_code == 403
    body = response.json()
    assert body["code"] == "root_not_allowed"
    assert body["path"] == str(outside.resolve())
    assert body["hint"] == f"nini workspace add {outside.resolve()}"

    # Registering it is the fix, and the very next request works.
    register(local_client, outside)
    again = local_client.get(
        "/api/files/content", params={"root": str(outside), "path": "secret.txt"}
    )
    assert again.status_code == 200
    assert again.json()["content"] == "secret"


def test_root_path_escape_is_still_403_forbidden(
    local_client: TestClient, project: Path, tmp_path: Path
) -> None:
    """`root` widens *which tree*, never how far a path may climb out of it."""
    register(local_client, project)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "x.txt").write_text("x", encoding="utf-8")
    for path in ["..", "../elsewhere/x.txt", "../../etc/passwd", "/etc/passwd"]:
        response = local_client.get(
            "/api/files/content", params={"root": str(project), "path": path}
        )
        assert response.status_code == 403, (path, response.text)
        assert response.json()["code"] == "forbidden", path


def test_root_must_be_a_directory(local_client: TestClient, project: Path) -> None:
    register(local_client, project)
    file = project / "README.md"
    response = local_client.get("/api/files/tree", params={"root": str(file)})
    assert response.status_code == 422
    assert response.json()["code"] == "unprocessable"


def test_root_defaults_to_workspace_when_blank(local_client: TestClient, workspace: Path) -> None:
    response = local_client.get("/api/files/content", params={"root": "  ", "path": "hello.txt"})
    assert response.status_code == 200
    assert response.json()["path"] == "hello.txt"


def test_info_advertises_files_roots(local_client: TestClient) -> None:
    assert "files.roots" in local_client.get("/api/info").json()["capabilities"]
