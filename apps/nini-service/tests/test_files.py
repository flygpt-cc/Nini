"""File API: tree, read, optimistic write, path containment, git diff."""

from __future__ import annotations

import hashlib
from pathlib import Path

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


def test_diff_inside_git_repo_is_read_only() -> None:
    repo_root = Path(__file__).resolve().parents[3]
    service = FileService(repo_root)
    body = service.diff("pnpm-lock.yaml")
    assert body["is_git"] is True
    assert isinstance(body["diff"], str)
