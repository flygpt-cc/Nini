"""`POST/GET /api/uploads`: magic-byte gate, content addressing, strict ids.

Every byte string below is built by hand (no Pillow) so the tests also pin the
"read width/height from the header, or omit them" rule.
"""

from __future__ import annotations

import base64
import hashlib
import os
import struct
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient


def make_png(width: int = 13, height: int = 11) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    header = struct.pack(">I", len(ihdr)) + b"IHDR" + ihdr + b"\x00\x00\x00\x00"
    return b"\x89PNG\r\n\x1a\n" + header + b"\x00\x00\x00\x00IEND\xaeB`\x82"


def make_jpeg(width: int = 13, height: int = 11) -> bytes:
    jfif = b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    app0 = b"\xff\xe0" + struct.pack(">H", len(jfif) + 2) + jfif
    sof = (
        b"\xff\xc0"
        + struct.pack(">H", 11)
        + struct.pack(">BHHB", 8, height, width, 1)
        + b"\x01\x11\x00"
    )
    return b"\xff\xd8" + app0 + sof + b"\xff\xd9"


def make_gif(width: int = 13, height: int = 11) -> bytes:
    return b"GIF89a" + struct.pack("<HH", width, height) + b"\x00\x00\x00;"


def make_webp(width: int = 13, height: int = 11) -> bytes:
    chunk = (
        b"VP8X"
        + struct.pack("<I", 10)
        + b"\x00\x00\x00\x00"
        + (width - 1).to_bytes(3, "little")
        + (height - 1).to_bytes(3, "little")
    )
    return b"RIFF" + struct.pack("<I", 4 + len(chunk)) + b"WEBP" + chunk


SAMPLES: dict[str, tuple[Any, str]] = {
    "image/png": (make_png, "png"),
    "image/jpeg": (make_jpeg, "jpg"),
    "image/gif": (make_gif, "gif"),
    "image/webp": (make_webp, "webp"),
}


def uploads_root(app: Any) -> Path:
    return app.state.settings.home / "uploads"


def post(
    client: TestClient,
    payload: bytes,
    mime: str,
    *,
    name: str | None = "shot",
) -> Any:
    params = {"name": name} if name is not None else None
    return client.post(
        "/api/uploads", params=params, content=payload, headers={"Content-Type": mime}
    )


@pytest.mark.parametrize("mime", list(SAMPLES))
def test_each_format_round_trips(client: TestClient, app: Any, mime: str) -> None:
    builder, ext = SAMPLES[mime]
    payload = builder()
    response = post(client, payload, mime, name=f"shot.{ext}")
    assert response.status_code == 200, response.text

    body = response.json()
    sha = hashlib.sha256(payload).hexdigest()
    assert body == {
        "id": f"up_{sha[:24]}",
        "name": f"shot.{ext}",
        "mime": mime,
        "size": len(payload),
        "sha256": sha,
        "width": 13,
        "height": 11,
    }

    stored = uploads_root(app) / f"{sha}.{ext}"
    assert stored.is_file()
    assert stored.read_bytes() == payload
    assert stored.stat().st_mode & 0o777 == 0o600

    fetched = client.get(f"/api/uploads/{body['id']}")
    assert fetched.status_code == 200
    assert fetched.content == payload
    assert fetched.headers["content-type"] == mime
    assert fetched.headers["cache-control"] == "private, max-age=31536000, immutable"
    assert fetched.headers["x-content-type-options"] == "nosniff"


def test_same_bytes_twice_reuses_the_file(client: TestClient, app: Any) -> None:
    payload = make_png()
    first = post(client, payload, "image/png").json()
    stored = uploads_root(app) / f"{first['sha256']}.png"
    before = os.stat(stored)

    second = post(client, payload, "image/png").json()
    assert second["id"] == first["id"]
    after = os.stat(stored)
    assert (after.st_ino, after.st_mtime_ns, after.st_size) == (
        before.st_ino,
        before.st_mtime_ns,
        before.st_size,
    )
    assert [p.name for p in uploads_root(app).iterdir()] == [stored.name]


def test_dimensions_are_optional_when_the_header_is_unreadable(
    client: TestClient,
) -> None:
    payload = b"\x89PNG\r\n\x1a\n"  # magic only: a valid PNG start, no IHDR
    body = post(client, payload, "image/png").json()
    assert "width" not in body and "height" not in body
    assert body["size"] == len(payload)


def test_declared_mime_must_match_the_bytes(client: TestClient, app: Any) -> None:
    jpeg = make_jpeg()
    response = post(client, jpeg, "image/png")
    assert response.status_code == 400
    assert response.json()["code"] == "invalid_image"
    root = uploads_root(app)
    assert not root.exists() or not any(root.iterdir())


def test_svg_is_rejected(client: TestClient) -> None:
    svg = b'<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'
    response = post(client, svg, "image/svg+xml")
    assert response.status_code == 400
    assert response.json()["code"] == "invalid_image"

    # An SVG body declared as PNG is rejected by the magic check too.
    response = post(client, svg, "image/png")
    assert response.status_code == 400
    assert response.json()["code"] == "invalid_image"


def test_empty_body_is_invalid(client: TestClient) -> None:
    response = post(client, b"", "image/png")
    assert response.status_code == 400
    assert response.json()["code"] == "invalid_image"


def test_body_over_ten_mib_is_413(client: TestClient) -> None:
    payload = b"\x89PNG\r\n\x1a\n" + b"\x00" * (11 * 1024 * 1024)
    response = post(client, payload, "image/png")
    assert response.status_code == 413
    assert response.json()["code"] == "too_large"


def test_name_is_reduced_to_a_basename(client: TestClient, app: Any) -> None:
    body = post(client, make_png(), "image/png", name="../../evil.png").json()
    assert body["name"] == "evil.png"
    assert not (app.state.settings.home.parent / "evil.png").exists()
    assert all(p.name != "evil.png" for p in app.state.settings.home.parent.iterdir())


def test_control_characters_are_stripped(client: TestClient) -> None:
    body = post(client, make_png(), "image/png", name="a\x00b\x01\n.png").json()
    assert body["name"] == "ab.png"


def test_long_name_is_truncated(client: TestClient) -> None:
    body = post(client, make_png(), "image/png", name="a" * 500 + ".png").json()
    assert body["name"] == ("a" * 500 + ".png")[:200]
    assert len(body["name"]) == 200


def test_missing_name_falls_back_to_image_ext(client: TestClient) -> None:
    body = post(client, make_gif(), "image/gif", name=None).json()
    assert body["name"] == "image.gif"


def test_dot_name_is_invalid(client: TestClient) -> None:
    response = post(client, make_png(), "image/png", name="..")
    assert response.status_code == 400
    assert response.json()["code"] == "invalid_name"


def test_unknown_and_malformed_ids_are_404(client: TestClient) -> None:
    for upload_id in ("up_deadbeef", "up_", "notanid", "up_ABC", "up_a.b", "up_$"):
        response = client.get(f"/api/uploads/{upload_id}")
        assert response.status_code == 404, upload_id
        assert response.json()["code"] == "upload_not_found"


def test_encoded_traversal_never_reaches_the_route(client: TestClient) -> None:
    # `%2F` is URL-decoded before routing, so this is not a segment match at all;
    # either way it must not read a file outside `uploads/`.
    response = client.get("/api/uploads/up_..%2F..%2Fetc%2Fpasswd")
    assert response.status_code == 404
    assert response.json()["code"] in {"not_found", "upload_not_found"}


def test_requires_token(app: Any) -> None:
    with TestClient(app) as anonymous:
        assert anonymous.post("/api/uploads", content=make_png()).status_code == 401
        assert anonymous.get("/api/uploads/up_abc").status_code == 401


def test_query_token_is_accepted(client: TestClient, app: Any) -> None:
    body = post(client, make_png(), "image/png").json()
    # An empty header forces the middleware onto the `?token=` branch.
    response = client.get(
        f"/api/uploads/{body['id']}?token={app.state.token}", headers={"Authorization": ""}
    )
    assert response.status_code == 200
    assert response.content == make_png()


def test_symlink_escape_is_refused(client: TestClient, app: Any, tmp_path: Path) -> None:
    outside = tmp_path / "outside.png"
    payload = make_png()
    outside.write_bytes(payload)
    sha = hashlib.sha256(payload).hexdigest()
    root = uploads_root(app)
    root.mkdir(parents=True, exist_ok=True)
    (root / f"{sha}.png").symlink_to(outside)

    response = client.get(f"/api/uploads/up_{sha[:24]}")
    assert response.status_code == 404
    assert response.json()["code"] == "upload_not_found"


def test_upload_dir_is_private(app: Any, client: TestClient) -> None:
    post(client, make_png(), "image/png")
    assert uploads_root(app).stat().st_mode & 0o777 == 0o700


# ---------------------------------------------------- GET /{id}/preview (relay)


@pytest.mark.parametrize("mime", list(SAMPLES))
def test_preview_answers_base64_matching_the_raw_bytes(client: TestClient, mime: str) -> None:
    builder, ext = SAMPLES[mime]
    payload = builder()
    uploaded = post(client, payload, mime, name=f"shot.{ext}").json()
    response = client.get(f"/api/uploads/{uploaded['id']}/preview")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("application/json")
    assert response.headers["cache-control"] == "private, max-age=31536000, immutable"
    assert response.headers["x-content-type-options"] == "nosniff"

    sha = hashlib.sha256(payload).hexdigest()
    preview = response.json()
    assert preview == {
        "id": f"up_{sha[:24]}",
        "mime": mime,
        "size": len(payload),
        "sha256": sha,
        "encoding": "base64",
        "content": base64.b64encode(payload).decode("ascii"),
    }
    # The JSON preview and the raw GET serve the same bytes.
    raw = client.get(f"/api/uploads/{uploaded['id']}")
    assert raw.status_code == 200
    assert base64.b64decode(preview["content"]) == raw.content == payload


def test_preview_handles_a_2_3_mb_field_screenshot(client: TestClient) -> None:
    """The reported screenshot (2 336 114 bytes) fits without a smaller cap."""

    field_size = 2_336_114
    base = make_png()
    payload = base + b"\x00" * (field_size - len(base))
    uploaded = post(client, payload, "image/png", name="screenshot.png").json()
    preview = client.get(f"/api/uploads/{uploaded['id']}/preview").json()
    assert preview["size"] == field_size
    assert len(preview["content"]) == 4 * ((field_size + 2) // 3)  # ~3.12 MiB
    assert len(preview["content"]) < 16 * 1024 * 1024
    assert base64.b64decode(preview["content"]) == payload


def test_preview_unknown_and_malformed_ids_are_404(client: TestClient) -> None:
    for upload_id in ("up_deadbeef", "up_", "notanid", "up_ABC", "up_a.b", "up_$"):
        response = client.get(f"/api/uploads/{upload_id}/preview")
        assert response.status_code == 404, upload_id
        assert response.json()["code"] == "upload_not_found"


def test_preview_requires_a_valid_token(app: Any) -> None:
    with TestClient(app) as anonymous:
        assert anonymous.get("/api/uploads/up_abc/preview").status_code == 401
        wrong = anonymous.get(
            "/api/uploads/up_abc/preview", headers={"Authorization": "Bearer wrong"}
        )
        assert wrong.status_code == 401
        assert wrong.json()["code"] == "unauthorized"


def test_preview_accepts_the_query_token(client: TestClient, app: Any) -> None:
    payload = make_png()
    uploaded = post(client, payload, "image/png").json()
    response = client.get(
        f"/api/uploads/{uploaded['id']}/preview?token={app.state.token}",
        headers={"Authorization": ""},
    )
    assert response.status_code == 200
    assert base64.b64decode(response.json()["content"]) == payload


def test_preview_refuses_symlink_escape(client: TestClient, app: Any, tmp_path: Path) -> None:
    outside = tmp_path / "outside.png"
    payload = make_png()
    outside.write_bytes(payload)
    sha = hashlib.sha256(payload).hexdigest()
    root = uploads_root(app)
    root.mkdir(parents=True, exist_ok=True)
    (root / f"{sha}.png").symlink_to(outside)

    response = client.get(f"/api/uploads/up_{sha[:24]}/preview")
    assert response.status_code == 404
    assert response.json()["code"] == "upload_not_found"


def test_preview_encoded_traversal_never_reaches_a_file(client: TestClient) -> None:
    response = client.get("/api/uploads/up_..%2F..%2Fetc%2Fpasswd/preview")
    assert response.status_code == 404
    assert response.json()["code"] in {"not_found", "upload_not_found"}


@pytest.mark.asyncio
async def test_preview_is_reachable_over_relay_rpc_for_a_guest(
    client: TestClient, app: Any
) -> None:
    """The reported path: a relay guest paints an id-only attachment."""

    from nini_service.rpc import handle_rpc

    payload = make_png()
    uploaded = post(client, payload, "image/png", name="shot.png").json()
    guest = {"kind": "guest", "code_id": "code-preview", "channel": "ch-preview"}
    frame = {
        "type": "rpc",
        "id": "r1",
        "method": "GET",
        "path": f"/api/uploads/{uploaded['id']}/preview",
    }
    result = await handle_rpc(app, frame, guest)
    assert result["status"] == 200, result
    assert result["body"]["mime"] == "image/png"
    assert result["body"]["encoding"] == "base64"
    assert base64.b64decode(result["body"]["content"]) == payload

    # The raw bytes route stays unlisted for a guest: the relay guest can paint
    # the attachment, it cannot download raw uploads by id.
    raw = await handle_rpc(
        app, {**frame, "id": "r2", "path": f"/api/uploads/{uploaded['id']}"}, guest
    )
    assert raw["status"] == 403, raw
    assert raw["body"]["code"] in {"guest_forbidden", "deny"}
