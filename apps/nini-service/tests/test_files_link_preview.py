"""T1378 — `GET /api/files/link-preview` (read-only preview for chat file links).

A reply can mention any file on the machine (e.g.
`/Users/jerry/skill-workstation/docs/pac/20261223-ASC生态全景调研.md`), which is
outside the daemon workspace and every registered project. The host may preview
such an absolute path read-only; a guest stays inside its existing file scope and
cannot use this route to escape it. Pinned here:

1. host absolute path outside every root succeeds and returns the FileContent
   shape (`path` is the resolved absolute path, plus `content`/`hash`/`size`);
2. `~/` expansion works, relative paths resolve against the session cwd / root;
3. symlinks are resolved before checks; relative escapes and the daemon private
   home are 403 `path_escape`;
4. every failure mode is explicit: NUL 400, missing 404, directory / non-regular
   422, non-UTF-8 422, oversized 413 `file_too_large`;
5. a guest cannot read the workspace or any absolute path outside its scope
   (403 `path_escape`), while its own session cwd still works.
"""

from __future__ import annotations

import base64
import hashlib
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.files import MAX_FILE_BYTES, MAX_RAW_BYTES
from nini_service.rpc import handle_rpc

GUEST_A = {"kind": "guest", "code_id": "code-A", "channel": "ch-a"}


# ------------------------------------------------------------------ host read
def test_host_reads_an_absolute_path_outside_every_root(client: TestClient, tmp_path: Path) -> None:
    # Same shape as the user's example: a docs tree inside another repo under
    # the home directory, far outside the daemon workspace.
    target = tmp_path / "skill-workstation" / "docs" / "pac" / "20261223-ASC生态全景调研.md"
    target.parent.mkdir(parents=True)
    text = "# 调研\n\nhello 世界\n"
    target.write_text(text, encoding="utf-8")

    response = client.get("/api/files/link-preview", params={"path": str(target)})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["path"] == str(target.resolve())
    assert body["content"] == text
    assert body["size"] == len(text.encode("utf-8"))
    assert body["hash"] == hashlib.sha256(text.encode("utf-8")).hexdigest()
    assert set(body) == {"path", "content", "hash", "size"}


def test_relative_path_resolves_against_the_session_cwd(
    client: TestClient, workspace: Path, tmp_path: Path
) -> None:
    project = tmp_path / "other-repo"
    (project / "docs").mkdir(parents=True)
    (project / "docs" / "note.md").write_text("# note\n", encoding="utf-8")
    registered = client.post("/api/workspaces", json={"path": str(project)})
    assert registered.status_code == 200, registered.text
    created = client.post("/api/sessions", json={"title": "t", "cwd": str(project)})
    assert created.status_code == 201, created.text
    sid = created.json()["id"]

    response = client.get(
        "/api/files/link-preview", params={"path": "docs/note.md", "session": sid}
    )
    assert response.status_code == 200, response.text
    assert response.json()["content"] == "# note\n"
    assert response.json()["path"] == str((project / "docs" / "note.md").resolve())

    # An explicit root works the same way (no session needed).
    via_root = client.get(
        "/api/files/link-preview",
        params={"path": "docs/note.md", "root": str(project)},
    )
    assert via_root.status_code == 200, via_root.text
    assert via_root.json()["content"] == "# note\n"

    # Relative `..` still cannot climb out of the base root.
    escaped = client.get(
        "/api/files/link-preview", params={"path": "../outside.md", "root": str(project)}
    )
    assert escaped.status_code == 403
    assert escaped.json()["code"] == "path_escape"

    # And the default base stays the daemon workspace.
    implicit = client.get("/api/files/link-preview", params={"path": "hello.txt"})
    assert implicit.status_code == 200, implicit.text
    assert implicit.json()["content"] == "hello\n"
    assert workspace.is_dir()


def test_tilde_path_expands(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "user-home"
    (home / "notes").mkdir(parents=True)
    (home / "notes" / "today.md").write_text("# today\n", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    response = client.get("/api/files/link-preview", params={"path": "~/notes/today.md"})
    assert response.status_code == 200, response.text
    assert response.json()["content"] == "# today\n"
    assert response.json()["path"] == str((home / "notes" / "today.md").resolve())


# ----------------------------------------------------------- security barriers
def test_daemon_private_home_is_refused(client: TestClient, tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir(exist_ok=True)
    secret = home / "nini.db"
    secret.write_text("secret", encoding="utf-8")

    absolute = client.get("/api/files/link-preview", params={"path": str(secret)})
    assert absolute.status_code == 403
    assert absolute.json()["code"] == "path_escape"

    # A symlink parked outside that points into the private home resolves there
    # and gets the same refusal.
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    (outside / "link.db").symlink_to(secret)
    via_link = client.get("/api/files/link-preview", params={"path": str(outside / "link.db")})
    assert via_link.status_code == 403
    assert via_link.json()["code"] == "path_escape"


def test_symlinks_are_resolved_before_reading(
    client: TestClient, workspace: Path, tmp_path: Path
) -> None:
    target = tmp_path / "real.md"
    target.write_text("# real\n", encoding="utf-8")
    link = workspace / "alias.md"
    link.symlink_to(target)

    response = client.get("/api/files/link-preview", params={"path": str(link)})
    assert response.status_code == 200, response.text
    assert response.json()["path"] == str(target.resolve())
    assert response.json()["content"] == "# real\n"

    # A workspace-relative symlink that points outside the workspace is still an
    # escape for the relative form (the host must name the absolute target).
    escaped = client.get("/api/files/link-preview", params={"path": "alias.md"})
    assert escaped.status_code == 403
    assert escaped.json()["code"] == "path_escape"


def test_nul_byte_is_400(client: TestClient) -> None:
    response = client.get("/api/files/link-preview", params={"path": "a\x00b.md"})
    assert response.status_code == 400
    assert response.json()["code"] == "bad_path"


# --------------------------------------------------------------- error shapes
def test_missing_directory_and_non_utf8(
    client: TestClient, workspace: Path, tmp_path: Path
) -> None:
    missing = client.get("/api/files/link-preview", params={"path": str(tmp_path / "gone.md")})
    assert missing.status_code == 404
    assert missing.json()["code"] == "not_found"

    directory = client.get("/api/files/link-preview", params={"path": str(workspace / "src")})
    assert directory.status_code == 422
    assert directory.json()["code"] == "unprocessable"

    binary = workspace / "blob.bin"
    binary.write_bytes(b"\xff\xfe\x00\x01")
    invalid = client.get("/api/files/link-preview", params={"path": str(binary)})
    assert invalid.status_code == 422
    assert invalid.json()["code"] == "unprocessable"


def test_oversized_file_is_413(client: TestClient, tmp_path: Path) -> None:
    big = tmp_path / "huge.md"
    with big.open("wb") as handle:
        handle.truncate(MAX_FILE_BYTES + 1)
    response = client.get("/api/files/link-preview", params={"path": str(big)})
    assert response.status_code == 413
    assert response.json()["code"] == "file_too_large"
    assert response.json()["details"]["limit"] == MAX_FILE_BYTES


# ------------------------------------------------------------------ image media
# T1401: a chat link to a png/jpg renders instead of "unsupported". `media=true`
# answers the bytes as base64 with a whitelisted image `mime`; a non-image is
# `422 not_media` and an over-limit image is `413 file_too_large` (the raw cap,
# not the 4 MiB text cap).
PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + b"\x00" * 32


def test_image_link_media_returns_base64_bytes(client: TestClient, tmp_path: Path) -> None:
    image = tmp_path / "shot.png"
    image.write_bytes(PNG_BYTES)

    response = client.get("/api/files/link-preview", params={"path": str(image), "media": "true"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["path"] == str(image.resolve())
    assert body["mime"] == "image/png"
    assert body["encoding"] == "base64"
    assert body["size"] == len(PNG_BYTES)
    assert body["hash"] == hashlib.sha256(PNG_BYTES).hexdigest()
    assert base64.b64decode(body["content"]) == PNG_BYTES
    assert set(body) == {"path", "content", "encoding", "mime", "hash", "size"}


def test_media_true_on_a_non_image_is_422_not_media(client: TestClient, tmp_path: Path) -> None:
    text = tmp_path / "note.md"
    text.write_text("# note\n", encoding="utf-8")

    response = client.get("/api/files/link-preview", params={"path": str(text), "media": "true"})
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "not_media"
    assert response.json()["details"]["extension"] == "md"
    # Without the flag the same file is still the text preview.
    plain = client.get("/api/files/link-preview", params={"path": str(text)})
    assert plain.status_code == 200, plain.text
    assert plain.json()["content"] == "# note\n"


def test_oversized_image_media_is_413_at_the_raw_cap(client: TestClient, tmp_path: Path) -> None:
    big = tmp_path / "huge.png"
    with big.open("wb") as handle:
        handle.truncate(MAX_RAW_BYTES + 1)
    response = client.get("/api/files/link-preview", params={"path": str(big), "media": "true"})
    assert response.status_code == 413, response.text
    assert response.json()["code"] == "file_too_large"
    assert response.json()["details"]["limit"] == MAX_RAW_BYTES


# ------------------------------------------------------------------ guest scope
def _frame(method: str, path: str, fid: str = "r", body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": fid, "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


async def _call(
    app: Any, method: str, path: str, body: Any = None, actor: dict[str, Any] | None = None
) -> dict[str, Any]:
    return await handle_rpc(app, _frame(method, path, body=body), actor)


@pytest.mark.asyncio
async def test_guest_cannot_escape_with_the_link_preview_route(
    app: Any, workspace: Path, tmp_path: Path
) -> None:
    outside = tmp_path / "outside.md"
    outside.write_text("# secret\n", encoding="utf-8")

    implicit = await _call(app, "GET", "/api/files/link-preview?path=hello.txt", actor=GUEST_A)
    assert implicit["status"] == 403, implicit
    assert implicit["body"]["code"] == "path_escape"

    absolute = await _call(
        app,
        "GET",
        f"/api/files/link-preview?path={outside}",
        actor=GUEST_A,
    )
    assert absolute["status"] == 403, absolute
    assert absolute["body"]["code"] == "path_escape"

    # `media=true` shares the same containment (T1401): an outside image stays out.
    outside_png = tmp_path / "outside.png"
    outside_png.write_bytes(PNG_BYTES)
    absolute_media = await _call(
        app,
        "GET",
        f"/api/files/link-preview?path={outside_png}&media=true",
        actor=GUEST_A,
    )
    assert absolute_media["status"] == 403, absolute_media
    assert absolute_media["body"]["code"] == "path_escape"

    workspace_abs = await _call(
        app,
        "GET",
        f"/api/files/link-preview?path={workspace / 'hello.txt'}",
        actor=GUEST_A,
    )
    assert workspace_abs["status"] == 403, workspace_abs
    assert workspace_abs["body"]["code"] == "path_escape"

    # The guest's own session cwd is still readable through the same route.
    app.state.guest_policy.set_code(
        "code-A", {"sessions.create": "allow", "projects.select": "allow"}
    )
    mine = await _call(
        app,
        "POST",
        "/api/sessions",
        {"title": "guest dir", "cwd": str(workspace)},
        actor=GUEST_A,
    )
    assert mine["status"] == 201, mine
    sid = mine["body"]["id"]
    own = await _call(
        app,
        "GET",
        f"/api/files/link-preview?path=hello.txt&session={sid}",
        actor=GUEST_A,
    )
    assert own["status"] == 200, own
    assert own["body"]["content"] == "hello\n"
    # An absolute path inside the guest's own cwd works too, but outside stays out.
    own_abs = await _call(
        app,
        "GET",
        f"/api/files/link-preview?path={workspace / 'hello.txt'}&session={sid}",
        actor=GUEST_A,
    )
    assert own_abs["status"] == 200, own_abs
    still_out = await _call(
        app,
        "GET",
        f"/api/files/link-preview?path={outside}&session={sid}",
        actor=GUEST_A,
    )
    assert still_out["status"] == 403, still_out
    assert still_out["body"]["code"] == "path_escape"
