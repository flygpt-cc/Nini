"""`GET /api/files/raw` — the only channel for binary preview (contract §41).

The media panel of every client renders an image/audio/video by pointing an
`<img>`/`<audio>`/`<video>` at this URL, so the route has to be a *read-only
byte pipe*: same root validation as `/files/content`, no write method, no
directory listing, deterministic media type, and a Range implementation good
enough for seeking (206 / 416) plus revalidation (ETag / 304) so a scrolled
timeline does not re-download whole files.
"""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime

PNG = b"\x89PNG\r\n\x1a\n" + bytes(range(128))
RAW_LIMIT = 10 * 1024 * 1024


def get_raw(client: TestClient, path: str = "shot.png", **kwargs):
    return client.get("/api/files/raw", params={"path": path}, **kwargs)


def etag_of(path: Path) -> str:
    stat = path.stat()
    digest = hashlib.sha256(f"{stat.st_mtime_ns}:{stat.st_size}".encode()).hexdigest()[:16]
    return f'"{digest}"'


@pytest.fixture
def media(workspace: Path) -> Path:
    target = workspace / "shot.png"
    target.write_bytes(PNG)
    return target


# ----------------------------------------------------------------- happy path
def test_raw_returns_the_exact_bytes_and_media_headers(client: TestClient, media: Path) -> None:
    response = client.get("/api/files/raw", params={"path": "shot.png"})
    assert response.status_code == 200, response.text
    assert response.content == media.read_bytes()
    assert response.headers["content-type"] == "image/png"
    assert response.headers["content-length"] == str(len(PNG))
    assert response.headers["accept-ranges"] == "bytes"
    assert response.headers["cache-control"] == "private, max-age=0, must-revalidate"
    assert response.headers["etag"] == etag_of(media)


@pytest.mark.parametrize(
    ("name", "media_type"),
    [
        ("a.png", "image/png"),
        ("a.jpg", "image/jpeg"),
        ("a.jpeg", "image/jpeg"),
        ("a.webp", "image/webp"),
        ("a.gif", "image/gif"),
        ("a.pdf", "application/pdf"),
        ("a.mp3", "audio/mpeg"),
        ("a.m4a", "audio/mp4"),
        ("a.wav", "audio/wav"),
        ("a.mp4", "video/mp4"),
        ("a.srt", "application/x-subrip"),
        ("a.bin", "application/octet-stream"),
    ],
)
def test_raw_maps_the_media_type_by_extension(
    client: TestClient, workspace: Path, name: str, media_type: str
) -> None:
    (workspace / name).write_bytes(b"x")
    response = client.get("/api/files/raw", params={"path": name})
    assert response.status_code == 200
    assert response.headers["content-type"] == media_type


def test_raw_serves_a_chinese_filename(client: TestClient, workspace: Path) -> None:
    target = workspace / "截图 一.png"
    target.write_bytes(PNG)
    response = client.get("/api/files/raw", params={"path": "截图 一.png"})
    assert response.status_code == 200
    assert response.content == PNG


# --------------------------------------------------------------------- ranges
def test_range_returns_206_with_content_range(client: TestClient, media: Path) -> None:
    response = get_raw(client, headers={"Range": "bytes=2-5"})
    assert response.status_code == 206, response.text
    assert response.content == PNG[2:6]
    assert response.headers["content-range"] == f"bytes 2-5/{len(PNG)}"
    assert response.headers["content-length"] == "4"
    assert response.headers["accept-ranges"] == "bytes"


def test_range_open_ended_and_suffix_forms(client: TestClient, media: Path) -> None:
    size = len(PNG)
    tail = client.get("/api/files/raw", params={"path": "shot.png"}, headers={"Range": "bytes=10-"})
    assert tail.status_code == 206
    assert tail.content == PNG[10:]
    assert tail.headers["content-range"] == f"bytes 10-{size - 1}/{size}"

    suffix = get_raw(client, headers={"Range": "bytes=-4"})
    assert suffix.status_code == 206
    assert suffix.content == PNG[-4:]
    assert suffix.headers["content-range"] == f"bytes {size - 4}-{size - 1}/{size}"


def test_range_past_the_end_is_clamped(client: TestClient, media: Path) -> None:
    size = len(PNG)
    response = client.get(
        "/api/files/raw", params={"path": "shot.png"}, headers={"Range": f"bytes=4-{size + 99}"}
    )
    assert response.status_code == 206
    assert response.content == PNG[4:]


@pytest.mark.parametrize(
    "header",
    [
        "bytes=999-1000",
        "bytes=9-3",
        "bytes=abc-def",
        "bytes=0-1,4-5",
        "bytes=-0",
        "bytes=",
        "pages=1-2",
    ],
)
def test_unsatisfiable_range_is_416(client: TestClient, media: Path, header: str) -> None:
    response = client.get("/api/files/raw", params={"path": "shot.png"}, headers={"Range": header})
    assert response.status_code == 416, header
    assert response.headers["content-range"] == f"bytes */{len(PNG)}"
    assert response.headers["accept-ranges"] == "bytes"


# --------------------------------------------------------------- revalidation
def test_if_none_match_hits_304_without_a_body(client: TestClient, media: Path) -> None:
    etag = etag_of(media)
    response = client.get(
        "/api/files/raw", params={"path": "shot.png"}, headers={"If-None-Match": etag}
    )
    assert response.status_code == 304
    assert response.content == b""
    assert response.headers["etag"] == etag


def test_if_none_match_with_a_stale_etag_serves_the_file(client: TestClient, media: Path) -> None:
    assert media.exists()
    response = client.get(
        "/api/files/raw",
        params={"path": "shot.png"},
        headers={"If-None-Match": '"beefbeefbeefbeef"'},
    )
    assert response.status_code == 200


def test_etag_changes_when_the_file_changes(client: TestClient, media: Path) -> None:
    before = client.get("/api/files/raw", params={"path": "shot.png"}).headers["etag"]
    media.write_bytes(PNG + b"more")
    after = client.get("/api/files/raw", params={"path": "shot.png"})
    assert after.headers["etag"] != before
    assert after.headers["content-length"] == str(len(PNG) + 4)


# -------------------------------------------------------------------- safety
def test_traversal_is_403_path_escape(client: TestClient, tmp_path: Path, workspace: Path) -> None:
    (tmp_path / "secret.txt").write_text("no", encoding="utf-8")
    for path in ("../secret.txt", "src/../../secret.txt", str(tmp_path / "secret.txt")):
        response = client.get("/api/files/raw", params={"path": path})
        assert response.status_code == 403, path
        assert response.json()["code"] == "path_escape", path


def test_symlink_escaping_the_root_is_403(
    client: TestClient, tmp_path: Path, workspace: Path
) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("no", encoding="utf-8")
    (workspace / "link").symlink_to(outside)
    response = client.get("/api/files/raw", params={"path": "link/secret.txt"})
    assert response.status_code == 403
    assert response.json()["code"] == "path_escape"


def test_root_outside_the_writable_set_is_403(client: TestClient, tmp_path: Path) -> None:
    response = client.get("/api/files/raw", params={"path": "hello.txt", "root": str(tmp_path)})
    assert response.status_code == 403
    assert response.json()["code"] == "root_not_allowed"


def test_daemon_home_is_refused_even_when_registered_as_a_project(
    client: TestClient, tmp_path: Path
) -> None:
    home = tmp_path / "home"
    home.mkdir(exist_ok=True)
    # `home/token` is the daemon's own bearer token *file*: never touch it, or
    # this test's later requests would authenticate with a stale token.
    (home / "nini.db").write_text("secret", encoding="utf-8")

    registered = client.post("/api/workspaces", json={"path": str(home)})
    assert registered.status_code == 200, registered.text

    scoped = client.get("/api/files/raw", params={"path": "nini.db", "root": str(home)})
    assert scoped.status_code == 403, scoped.text
    assert scoped.json()["code"] == "path_escape"

    absolute = client.get("/api/files/raw", params={"path": str(home / "nini.db")})
    assert absolute.status_code == 403
    assert absolute.json()["code"] == "path_escape"


def test_home_nested_inside_the_workspace_is_still_refused(
    workspace: Path,
) -> None:
    home = workspace / ".nini"
    home.mkdir()
    (home / "nini.db").write_text("secret", encoding="utf-8")
    app = create_app(
        settings=Settings(home=home, workspace=workspace, e2e="off"),
        runtime=MemoryRuntime(workspace=workspace),
    )
    with TestClient(app) as local:
        local.headers["Authorization"] = f"Bearer {app.state.token}"
        assert local.get("/api/files/raw", params={"path": ".nini/nini.db"}).status_code == 403
        (workspace / "ok.png").write_bytes(PNG)
        assert local.get("/api/files/raw", params={"path": "ok.png"}).status_code == 200


def test_file_over_the_limit_is_413(client: TestClient, workspace: Path) -> None:
    big = workspace / "big.mp4"
    with big.open("wb") as handle:
        handle.truncate(RAW_LIMIT + 1)
    response = client.get("/api/files/raw", params={"path": "big.mp4"})
    assert response.status_code == 413
    assert response.json()["code"] == "file_too_large"


def test_exactly_at_the_limit_is_allowed(client: TestClient, workspace: Path) -> None:
    edge = workspace / "edge.mp4"
    with edge.open("wb") as handle:
        handle.truncate(RAW_LIMIT)
    response = client.get("/api/files/raw", params={"path": "edge.mp4"})
    assert response.status_code == 200
    assert response.headers["content-length"] == str(RAW_LIMIT)


def test_missing_file_is_404(client: TestClient) -> None:
    response = client.get("/api/files/raw", params={"path": "nope.png"})
    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


def test_directory_is_400_not_a_file(client: TestClient) -> None:
    for path in (".", "src"):
        response = client.get("/api/files/raw", params={"path": path})
        assert response.status_code == 400, path
        assert response.json()["code"] == "not_a_file"


# ---------------------------------------------------------------------- HEAD
def test_head_has_the_get_headers_and_no_body(client: TestClient, media: Path) -> None:
    """RFC 9110 §9.3.2: HEAD == GET headers, zero body.

    Both clients probe `Accept-Ranges` with HEAD before enabling the seek bar
    (mobile T796, web T797), so a 405 here reads as "cannot seek".
    """
    response = client.head("/api/files/raw", params={"path": "shot.png"})
    assert response.status_code == 200, response.text
    assert response.content == b""
    assert response.headers["content-type"] == "image/png"
    assert response.headers["content-length"] == str(len(PNG))
    assert response.headers["etag"] == etag_of(media)
    assert response.headers["cache-control"] == "private, max-age=0, must-revalidate"
    assert response.headers["accept-ranges"] == "bytes"


def test_head_if_none_match_is_304(client: TestClient, media: Path) -> None:
    response = client.head(
        "/api/files/raw", params={"path": "shot.png"}, headers={"If-None-Match": etag_of(media)}
    )
    assert response.status_code == 304
    assert response.content == b""
    assert response.headers["etag"] == etag_of(media)


@pytest.mark.parametrize("header", ["bytes=2-5", "bytes=999-1000", "bytes=abc-def"])
def test_head_ignores_range_and_never_416(client: TestClient, media: Path, header: str) -> None:
    """RFC 9110 §14.2: Range on HEAD is optional; ignoring it must not break."""
    response = client.head("/api/files/raw", params={"path": "shot.png"}, headers={"Range": header})
    assert response.status_code == 200, header
    assert response.content == b""
    assert response.headers["content-length"] == str(len(PNG))


# --------------------------------------------------------- read-only surface
@pytest.mark.parametrize("method", ["post", "put", "patch", "delete"])
def test_every_non_get_method_is_405(client: TestClient, workspace: Path, method: str) -> None:
    kwargs = (
        {"json": {"path": "new.png", "content": "x"}} if method in {"post", "put", "patch"} else {}
    )
    response = getattr(client, method)("/api/files/raw", params={"path": "new.png"}, **kwargs)
    assert response.status_code == 405, method
    assert (workspace / "new.png").exists() is False


def test_nul_byte_in_path_is_400_bad_path(client: TestClient) -> None:
    response = client.get("/api/files/raw", params={"path": "sh\x00ot.png"})
    assert response.status_code == 400
    assert response.json()["code"] == "bad_path"


def test_capability_bit_is_advertised(client: TestClient) -> None:
    capabilities = client.get("/api/info").json()["capabilities"]
    assert "files.raw" in capabilities


def test_t827_unreadable_file_is_403_before_200(
    client: TestClient, workspace: Path
) -> None:
    """T827: `chmod 000` must answer 403 forbidden_path, never 200 + empty body."""
    secret = workspace / "locked.png"
    secret.write_bytes(PNG)
    secret.chmod(0)
    try:
        response = client.get("/api/files/raw", params={"path": "locked.png"})
        assert response.status_code == 403, response.text
        assert response.json()["code"] == "forbidden_path"
        head = client.head("/api/files/raw", params={"path": "locked.png"})
        assert head.status_code == 403, "HEAD must agree with GET's status code"
    finally:
        secret.chmod(0o644)


def test_t827_real_empty_file_still_returns_200(client: TestClient, workspace: Path) -> None:
    """Anti-over-blocking: a genuinely 0-byte readable file is still 200 + length 0."""
    empty = workspace / "empty.bin"
    empty.write_bytes(b"")
    response = client.get("/api/files/raw", params={"path": "empty.bin"})
    assert response.status_code == 200, response.text
    assert response.content == b""
    assert response.headers["content-length"] == "0"


def test_t827_zero_bytes_read_for_nonempty_stat_is_500(
    client: TestClient, workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Defence: `st_size > 0` but the first read yields nothing -> 500, not 200."""
    target = workspace / "ghost.png"
    target.write_bytes(PNG)

    import io
    from pathlib import Path as _Path

    real_open = _Path.open

    def fake_open(self: _Path, *args: object, **kwargs: object):
        if self == target:
            return io.BytesIO(b"")
        return real_open(self, *args, **kwargs)

    monkeypatch.setattr(_Path, "open", fake_open)
    response = client.get("/api/files/raw", params={"path": "ghost.png"})
    assert response.status_code == 500, response.text
    assert response.json()["code"] == "file_unreadable"
    monkeypatch.undo()
