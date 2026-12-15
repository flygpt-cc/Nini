"""File API: tree, read, optimistic write, path containment, git diff."""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from nini_service.files import FileService


def test_tree_lists_directories_and_files(client: TestClient) -> None:
    body = client.get("/api/files/tree", params={"path": ".", "depth": 2}).json()
    paths = {entry["path"] for entry in body["children"]}
    assert body["path"] == "."
    assert "hello.txt" in paths
    assert "src" in paths
    assert "src/main.py" in paths
    assert body["entries"] == body["children"]  # deprecated alias stays in sync
    kinds = {entry["path"]: entry["type"] for entry in body["children"]}
    assert kinds["src"] == "dir"
    assert kinds["hello.txt"] == "file"


def test_read_returns_hash(client: TestClient) -> None:
    body = client.get("/api/files/content", params={"path": "hello.txt"}).json()
    assert body["content"] == "hello\n"
    assert body["hash"] == hashlib.sha256(b"hello\n").hexdigest()
    assert body["path"] == "hello.txt"


def test_read_missing_is_404(client: TestClient) -> None:
    response = client.get("/api/files/content", params={"path": "nope.txt"})
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


def test_read_directory_is_422(client: TestClient) -> None:
    response = client.get("/api/files/content", params={"path": "src"})
    assert response.status_code == 422


def test_binary_file_is_422(client: TestClient, workspace: Path) -> None:
    (workspace / "blob.bin").write_bytes(b"\xff\xfe\x00\x01")
    response = client.get("/api/files/content", params={"path": "blob.bin"})
    assert response.status_code == 422
    assert response.json()["code"] == "unprocessable"


def test_escape_is_403(client: TestClient, workspace: Path, tmp_path: Path) -> None:
    for path in ["../outside.txt", "../../etc/passwd", "/etc/passwd"]:
        response = client.get("/api/files/content", params={"path": path})
        assert response.status_code == 403, path
        assert response.json()["code"] == "forbidden"

    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("secret", encoding="utf-8")
    (workspace / "link").symlink_to(outside, target_is_directory=True)
    escaped = client.get("/api/files/content", params={"path": "link/secret.txt"})
    assert escaped.status_code == 403


def test_write_creates_and_reads_back(client: TestClient) -> None:
    written = client.put("/api/files/content", json={"path": "notes/new.txt", "content": "first"})
    assert written.status_code == 200
    body = written.json()
    assert body["created"] is True
    assert body["hash"] == hashlib.sha256(b"first").hexdigest()

    read = client.get("/api/files/content", params={"path": "notes/new.txt"}).json()
    assert read["content"] == "first"
    assert read["hash"] == body["hash"]


def test_write_with_matching_hash_succeeds(client: TestClient) -> None:
    current = client.get("/api/files/content", params={"path": "hello.txt"}).json()
    response = client.put(
        "/api/files/content",
        json={"path": "hello.txt", "content": "hello again\n", "expected_hash": current["hash"]},
    )
    assert response.status_code == 200
    assert (
        client.get("/api/files/content", params={"path": "hello.txt"}).json()["content"]
        == "hello again\n"
    )


def test_write_hash_conflict_is_409(client: TestClient) -> None:
    response = client.put(
        "/api/files/content",
        json={"path": "hello.txt", "content": "stale", "expected_hash": "0" * 64},
    )
    assert response.status_code == 409
    body = response.json()
    assert body["code"] == "conflict"
    assert body["details"]["current_hash"]
    assert (
        client.get("/api/files/content", params={"path": "hello.txt"}).json()["content"]
        == "hello\n"
    )


def test_write_escape_is_403(client: TestClient) -> None:
    response = client.put("/api/files/content", json={"path": "../evil.txt", "content": "x"})
    assert response.status_code == 403


def test_diff_outside_git_is_empty(client: TestClient) -> None:
    body = client.get("/api/files/diff", params={"path": "hello.txt"}).json()
    assert body["is_git"] is False
    assert body["diff"] == ""
    assert body["path"] == "hello.txt"


def _git_repo(root: Path) -> None:
    """A throwaway repo with one commit and a pristine, pinned git identity.

    ``HOME`` is redirected into ``root`` so a developer's (or runner's)
    ``~/.gitconfig`` — commit signing, hooks, ``init.defaultBranch`` — cannot
    change the outcome, and ``safe.directory`` never has to be configured.
    """

    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(root),
        "XDG_CONFIG_HOME": str(root),
        "GIT_CONFIG_GLOBAL": str(root / ".gitconfig"),
        "GIT_CONFIG_SYSTEM": os.devnull,
        "GIT_AUTHOR_NAME": "test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    (root / "app.py").write_text("print('v1')\n", encoding="utf-8")
    for argv in (
        ["init", "-q"],
        ["add", "-A"],
        ["commit", "-qm", "v1"],
    ):
        subprocess.run(  # noqa: S603, S607 - fixed argv, no shell
            ["git", *argv], cwd=root, check=True, capture_output=True, text=True, env=env
        )


def test_diff_inside_git_repo_is_read_only(tmp_path: Path) -> None:
    """The diff of a dirty tree is returned — and the tree is not touched.

    The repo is built here rather than taken from the checkout the tests happen
    to live in: a source tarball (or a shallow export) is not a work tree, and
    the test used to fail for that reason alone.
    """

    if shutil.which("git") is None:  # pragma: no cover - dev boxes always have git
        pytest.skip("git is not installed")
    repo = tmp_path / "repo"
    repo.mkdir()
    _git_repo(repo)
    (repo / "app.py").write_text("print('v2')\n", encoding="utf-8")

    body = FileService(repo).diff("app.py")
    assert body["is_git"] is True
    assert "-print('v1')" in body["diff"]
    assert "+print('v2')" in body["diff"]
    # Read-only: reading the diff must not stage, stash or rewrite anything.
    assert (repo / "app.py").read_text(encoding="utf-8") == "print('v2')\n"


def test_t911_unreadable_entry_is_null_not_zero(client: TestClient, workspace: Path) -> None:
    """T911: a stat() failure is `size: null` + `error: unreadable`, not `size: 0`.

    A real empty file stays `size: 0` with no error; a broken symlink makes
    `stat()` fail the same way a permission/IO failure does.
    """
    (workspace / "empty.txt").write_bytes(b"")
    (workspace / "dangling").symlink_to(workspace / "does-not-exist")
    body = client.get("/api/files/tree", params={"path": ".", "depth": 1}).json()
    by_name = {entry["name"]: entry for entry in body["children"]}
    assert by_name["empty.txt"]["size"] == 0
    assert "error" not in by_name["empty.txt"]
    assert by_name["dangling"]["size"] is None
    assert by_name["dangling"]["error"] == "unreadable"


def test_t882_write_replaces_atomically(client: TestClient, workspace: Path, monkeypatch) -> None:
    """T882: write is temp-file + os.replace, never an in-place truncate."""
    target = workspace / "chapter.md"
    target.write_text("old complete chapter\n", encoding="utf-8")
    real_replace = os.replace

    def fail_replace(src: str, dst: Path) -> None:
        raise OSError("simulated crash before rename")

    monkeypatch.setattr(os, "replace", fail_replace)
    with pytest.raises(OSError):
        FileService(workspace).write("chapter.md", "half-written")
    assert target.read_text(encoding="utf-8") == "old complete chapter\n"
    assert [p.name for p in workspace.iterdir() if p.name.startswith(".nini-write-")] == []

    monkeypatch.setattr(os, "replace", real_replace)
    response = client.put(
        "/api/files/content",
        params={"root": str(workspace)},
        json={"path": "chapter.md", "content": "new complete chapter\n"},
    )
    assert response.status_code == 200
    assert target.read_text(encoding="utf-8") == "new complete chapter\n"
    assert [p.name for p in workspace.iterdir() if p.name.startswith(".nini-write-")] == []
