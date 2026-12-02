"""GET /api/files/search — the `@` completion backend.

Covers the ranking rules (filename first), the ignore list (build output is
invisible at any depth), the workspace boundary and the page size. The
performance claim (100k files < 200ms) is measured by
`apps/nini-service/scripts/bench_files_search.py`, not here: pytest should not
create a hundred thousand inodes on every run.
"""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
from nini_service.files import FileService


def _paths(body: dict) -> list[str]:
    return [item["path"] for item in body["items"]]


def test_search_prefers_filename_matches(client: TestClient, workspace: Path) -> None:
    (workspace / "src" / "composer.ts").write_text("x", encoding="utf-8")
    (workspace / "src" / "composer-utils").mkdir()
    (workspace / "docs").mkdir()
    (workspace / "docs" / "composer-notes.md").write_text("x", encoding="utf-8")

    body = client.get("/api/files/search", params={"q": "composer"}).json()
    paths = _paths(body)
    assert "src/composer.ts" in paths
    # A file whose *name* starts with the query outranks a same-named directory
    # and a nested file that only matches through its basename suffix.
    assert paths.index("src/composer.ts") < paths.index("docs/composer-notes.md")

    kinds = {item["path"]: item["kind"] for item in body["items"]}
    assert kinds["src/composer.ts"] == "file"
    assert kinds["src/composer-utils"] == "dir"
    # Only files carry size/mtime.
    files = [item for item in body["items"] if item["kind"] == "file"]
    assert files and all("size" in item and "mtime" in item for item in files)
    dirs = [item for item in body["items"] if item["kind"] == "dir"]
    assert dirs and all("size" not in item for item in dirs)


def test_search_is_case_insensitive_and_fuzzy(client: TestClient, workspace: Path) -> None:
    (workspace / "src" / "main.py").unlink()
    (workspace / "src" / "Makefile").write_text("all:\n", encoding="utf-8")
    (workspace / "src" / "MAIN.py").write_text("x", encoding="utf-8")

    assert "src/Makefile" in _paths(
        client.get("/api/files/search", params={"q": "makefile"}).json()
    )
    # Subsequence: m-k-f-l matches Makefile.
    assert "src/Makefile" in _paths(client.get("/api/files/search", params={"q": "mkfl"}).json())
    assert "src/MAIN.py" in _paths(client.get("/api/files/search", params={"q": "main"}).json())


def test_search_supports_slash_segments(client: TestClient, workspace: Path) -> None:
    (workspace / "src" / "components").mkdir()
    (workspace / "src" / "components" / "Button.tsx").write_text("x", encoding="utf-8")
    (workspace / "other").mkdir()
    (workspace / "other" / "src").mkdir()

    paths = _paths(client.get("/api/files/search", params={"q": "src/co"}).json())
    assert paths and paths[0] == "src/components"
    assert "other/src" not in paths


def test_search_ignores_build_and_secret_dirs(client: TestClient, workspace: Path) -> None:
    for ignored in ("node_modules", "dist", "target", "Library", ".nini", ".git", ".venv"):
        directory = workspace / ignored
        directory.mkdir(exist_ok=True)
        (directory / "needle.txt").write_text("x", encoding="utf-8")
    (workspace / "src" / "node_modules").mkdir()
    (workspace / "src" / "node_modules" / "needle.txt").write_text("x", encoding="utf-8")

    body = client.get("/api/files/search", params={"q": "needle"}).json()
    assert body["items"] == []


def test_search_respects_depth_limit(client: TestClient, workspace: Path) -> None:
    deep = workspace
    for index in range(10):
        deep = deep / f"d{index}"
    deep.mkdir(parents=True)
    (deep / "deep-file.txt").write_text("x", encoding="utf-8")

    assert client.get("/api/files/search", params={"q": "deep-file"}).json()["items"] == []


def test_search_never_escapes_the_workspace(client: TestClient, tmp_path: Path) -> None:
    body = client.get("/api/files/search", params={"q": "../../etc/passwd"}).json()
    assert body["items"] == []
    # The query is not a path: it must not raise 403 either, just match nothing.
    assert client.get("/api/files/search", params={"q": "/etc"}).status_code == 200


def test_search_limit_and_empty_query(client: TestClient, workspace: Path) -> None:
    for index in range(8):
        (workspace / f"note-{index}.txt").write_text("x", encoding="utf-8")

    limited = client.get("/api/files/search", params={"q": "note", "limit": 3}).json()
    assert len(limited["items"]) == 3
    # A nonsensical limit is clamped to 1 instead of being read as "no limit".
    clamped = client.get("/api/files/search", params={"q": "note", "limit": 0}).json()
    assert len(clamped["items"]) == 1
    assert client.get("/api/files/search", params={"q": "   "}).json()["items"] == []


def test_search_requires_the_same_token_as_every_other_api(app, client: TestClient) -> None:
    from fastapi.testclient import TestClient as FreshClient

    anonymous = FreshClient(app)
    response = anonymous.get("/api/files/search", params={"q": "hello"})
    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


def test_search_reuses_the_index_between_clicks(workspace: Path) -> None:
    (workspace / "cached.txt").write_text("x", encoding="utf-8")
    service = FileService(workspace)
    first = service.search("cached")
    assert first["items"]
    # Same 3s window: no second walk, the answer comes from the index.
    (workspace / "late.txt").write_text("x", encoding="utf-8")
    assert [item["path"] for item in service.search("late")["items"]] == []
    service._index_at = 0.0  # simulate the TTL expiring
    assert [item["path"] for item in service.search("late")["items"]] == ["late.txt"]
