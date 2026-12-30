"""Image attachments: raw-bytes upload, content-addressed storage, strict read.

Contract: ``docs/UPLOADS.md``. Three routes, nothing else:

- ``POST /api/uploads?name=<filename>`` takes the raw image body (never
  multipart), checks the declared MIME against the magic bytes, and stores the
  bytes once under ``NINI_HOME/uploads/<sha256>.<ext>`` (mode ``0600``).
- ``GET /api/uploads/{id}`` serves those bytes back with a long private cache
  lifetime. The id is checked against a strict pattern and resolved *inside*
  the uploads directory; the client never supplies a path.
- ``GET /api/uploads/{id}/preview`` answers the same bytes as JSON base64
  (``{id, mime, size, sha256, encoding:"base64", content}``) so a relay
  client — which has no HTTP path to ``/api/uploads/{id}`` — can paint a
  direct-uploaded (id-only) attachment as a data URI. Same id check, same
  lookup, same 404.

The filename is display metadata only: it is reduced to its basename, stripped
of control characters, and never becomes part of a filesystem path. Auth runs
in :class:`nini_service.security.TokenAuthMiddleware` before the route, so a
missing/rotated token is a 401 here like everywhere else under ``/api``.
"""

from __future__ import annotations

import base64
import hashlib
import os
import re
import stat
import tempfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response

from nini_service.config import Settings
from nini_service.errors import ApiError

router = APIRouter(prefix="/api/uploads")

#: Direct transport allows 10 MiB per image (docs/UPLOADS.md "Relay transport").
MAX_UPLOAD_BYTES = 10 * 1024 * 1024
#: Display-only filename cap; longer names are truncated, never rejected.
MAX_NAME_CHARS = 200

#: `up_` + the first 24 hex chars of the sha256. The route refuses anything else
#: before touching the filesystem.
ID_RE = re.compile(r"^up_[a-z0-9]{1,64}$")

#: Declared MIME -> stored extension. `image/jpg` is *not* accepted: the
#: contract names exactly four types and the web client sends `image/jpeg`.
MIME_EXT: dict[str, str] = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
}
EXT_MIME: dict[str, str] = {ext: mime for mime, ext in MIME_EXT.items()}

CACHE_CONTROL = "private, max-age=31536000, immutable"

#: JPEG Start-Of-Frame markers carry the dimensions (all baseline/progressive
#: variants; DHT/JPG/DAC are excluded).
_SOF_MARKERS = {
    0xC0,
    0xC1,
    0xC2,
    0xC3,
    0xC5,
    0xC6,
    0xC7,
    0xC9,
    0xCA,
    0xCB,
    0xCD,
    0xCE,
    0xCF,
}


def _invalid_image(message: str) -> ApiError:
    return ApiError(400, "invalid_image", message)


def _too_large() -> ApiError:
    return ApiError(413, "too_large", "image exceeds the 10 MiB limit")


def _invalid_name(message: str) -> ApiError:
    return ApiError(400, "invalid_name", message)


def _upload_not_found() -> ApiError:
    return ApiError(404, "upload_not_found", "unknown upload")


def uploads_dir(settings: Settings) -> Path:
    """``NINI_HOME/uploads``; created ``0700`` on first use (never in the project)."""

    root = settings.home / "uploads"
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        mode = root.stat().st_mode
    except FileNotFoundError:  # pragma: no cover - raced with a cleaner
        mode = 0
    if mode & 0o077:
        os.chmod(root, 0o700)
    return root


# --------------------------------------------------------------------- magic


def detected_mime(data: bytes) -> str | None:
    """The MIME implied by the leading bytes, or ``None`` for anything else.

    SVG never matches: the four signatures below are the only accepted raster
    containers, and the console renders the bytes inline.
    """

    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:6] in {b"GIF87a", b"GIF89a"}:
        return "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


# ------------------------------------------------------------------- headers


def _png_size(data: bytes) -> tuple[int, int] | None:
    if len(data) < 24 or data[12:16] != b"IHDR":
        return None
    width = int.from_bytes(data[16:20], "big")
    height = int.from_bytes(data[20:24], "big")
    return (width, height) if width and height else None


def _jpeg_size(data: bytes) -> tuple[int, int] | None:
    index = 2
    end = len(data)
    while index + 4 <= end:
        if data[index] != 0xFF:
            index += 1
            continue
        marker = data[index + 1]
        if marker == 0xFF:  # fill byte
            index += 1
            continue
        # Standalone markers carry no length field.
        if marker in {0x01, 0xD8} or 0xD0 <= marker <= 0xD7:
            index += 2
            continue
        if marker == 0xD9:  # EOI before any SOF
            return None
        segment = int.from_bytes(data[index + 2 : index + 4], "big")
        if segment < 2:  # malformed
            return None
        if marker in _SOF_MARKERS:
            if index + 9 > end:
                return None
            height = int.from_bytes(data[index + 5 : index + 7], "big")
            width = int.from_bytes(data[index + 7 : index + 9], "big")
            return (width, height) if width and height else None
        index += 2 + segment
    return None


def _gif_size(data: bytes) -> tuple[int, int] | None:
    if len(data) < 10:
        return None
    width = int.from_bytes(data[6:8], "little")
    height = int.from_bytes(data[8:10], "little")
    return (width, height) if width and height else None


def _webp_size(data: bytes) -> tuple[int, int] | None:
    if len(data) < 16:
        return None
    chunk = data[12:16]
    if chunk == b"VP8X" and len(data) >= 30:
        width = int.from_bytes(data[24:27], "little") + 1
        height = int.from_bytes(data[27:30], "little") + 1
        return (width, height)
    # Lossy: `VP8 ` frame header starts at 20, the start code at 23.
    if chunk == b"VP8 " and len(data) >= 30 and data[23:26] == b"\x9d\x01\x2a":
        width = int.from_bytes(data[26:28], "little") & 0x3FFF
        height = int.from_bytes(data[28:30], "little") & 0x3FFF
        return (width, height) if width and height else None
    # Lossless: signature 0x2f then a 14-bit width/height pair.
    if chunk == b"VP8L" and len(data) >= 25 and data[20] == 0x2F:
        bits = int.from_bytes(data[21:25], "little")
        width = (bits & 0x3FFF) + 1
        height = ((bits >> 14) & 0x3FFF) + 1
        return (width, height)
    return None


_SIZE_READERS = {
    "image/png": _png_size,
    "image/jpeg": _jpeg_size,
    "image/gif": _gif_size,
    "image/webp": _webp_size,
}


def image_size(mime: str, data: bytes) -> tuple[int, int] | None:
    """Best-effort width/height from the header — optional metadata, no Pillow."""

    reader = _SIZE_READERS.get(mime)
    if reader is None:
        return None
    try:
        return reader(data)
    except (IndexError, ValueError):  # pragma: no cover - defensive
        return None


# --------------------------------------------------------------------- names


def sanitize_name(raw: str | None, ext: str) -> str:
    """Display name only: basename, no control characters, at most 200 chars.

    An absent or blank name becomes ``image.<ext>`` (the contract's fallback).
    ``.`` / ``..`` cannot serve as a name and are rejected with `invalid_name`;
    every path separator is dropped before that check, so nothing here can
    influence where the bytes are written.
    """

    default = f"image.{ext}"
    if not raw:
        return default
    base = raw.replace("\\", "/").rsplit("/", 1)[-1]
    cleaned = "".join(ch for ch in base if ch >= " " and ch != "\x7f").strip()
    if not cleaned:
        return default
    if cleaned in {".", ".."}:
        raise _invalid_name("file name must not be a path")
    return cleaned[:MAX_NAME_CHARS]


# ------------------------------------------------------------------- storage


def _store(root: Path, data: bytes, sha256: str, ext: str) -> Path:
    """Write once, atomically; an existing file is reused byte for byte.

    The temp file lives in the same directory so ``rename``/``link`` is atomic.
    ``os.link`` is used as a create-if-absent primitive: two concurrent uploads
    of the same bytes cannot replace each other, and the loser only discards its
    temp file. Filesystems without hard links fall back to ``os.replace`` (the
    content is identical by construction, so last-writer-wins is still correct).
    """

    target = root / f"{sha256}.{ext}"
    try:
        existing = os.lstat(target)
    except FileNotFoundError:
        existing = None
    if existing is not None:
        if stat.S_ISREG(existing.st_mode):
            return target
        raise ApiError(500, "storage_error", "upload target is not a regular file")

    fd, tmp_name = tempfile.mkstemp(dir=root, prefix=".upload-", suffix=".part")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_name, 0o600)
        try:
            os.link(tmp_name, target)
        except FileExistsError:
            pass  # concurrent identical upload won the race; reuse its file
        except OSError:  # noqa: BLE001 - e.g. no hard-link support on this FS
            os.replace(tmp_name, target)
        return target
    finally:
        try:
            os.unlink(tmp_name)
        except FileNotFoundError:
            pass


def _lookup(root: Path, sha_prefix: str) -> Path | None:
    """Resolve ``up_<sha_prefix>`` to a file under *root*, or ``None``.

    Symlinks are refused outright (an uploads directory never contains them),
    and the resolved path must still live inside *root* — defence in depth
    against a link planted between the two checks.
    """

    try:
        entries = list(root.iterdir())
    except (FileNotFoundError, NotADirectoryError):
        return None
    root_resolved = root.resolve()
    for entry in entries:
        name = entry.name
        if entry.is_symlink():
            continue
        stem, dot, ext = name.partition(".")
        if not dot or ext not in EXT_MIME:
            continue
        if len(stem) < len(sha_prefix) or not stem.startswith(sha_prefix):
            continue
        try:
            resolved = entry.resolve(strict=True)
        except (OSError, RuntimeError):
            continue
        if resolved.parent != root_resolved or not resolved.is_file():
            continue
        return resolved
    return None


# --------------------------------------------------------------------- routes


async def _read_body(request: Request) -> bytes:
    """Read at most ``MAX_UPLOAD_BYTES``; a larger body is a 413.

    The declared length is checked first so an oversized upload is refused
    before it is buffered, and the stream is counted again because
    ``Content-Length`` is just a client hint.
    """

    declared = request.headers.get("content-length")
    if declared:
        try:
            if int(declared) > MAX_UPLOAD_BYTES:
                raise _too_large()
        except ValueError:
            pass
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > MAX_UPLOAD_BYTES:
            raise _too_large()
        chunks.append(chunk)
    return b"".join(chunks)


@router.post("")
async def upload_image(request: Request, name: str | None = None) -> dict[str, Any]:
    """Store raw image bytes and return the attachment metadata."""

    raw_type = request.headers.get("content-type", "")
    mime = raw_type.split(";", 1)[0].strip().lower()
    if mime not in MIME_EXT:
        raise _invalid_image("content-type must be image/png, image/jpeg, image/webp or image/gif")

    data = await _read_body(request)
    if not data:
        raise _invalid_image("body is empty")
    if detected_mime(data) != mime:
        raise _invalid_image("body does not match the declared content-type")

    ext = MIME_EXT[mime]
    display_name = sanitize_name(name, ext)
    sha256 = hashlib.sha256(data).hexdigest()
    root = uploads_dir(request.app.state.settings)
    _store(root, data, sha256, ext)

    payload: dict[str, Any] = {
        "id": f"up_{sha256[:24]}",
        "name": display_name,
        "mime": mime,
        "size": len(data),
        "sha256": sha256,
    }
    size = image_size(mime, data)
    if size is not None:
        payload["width"], payload["height"] = size
    return payload


@router.get("/{upload_id}")
async def get_image(request: Request, upload_id: str) -> Response:
    """Serve stored bytes by id; the client never supplies a path."""

    if not ID_RE.fullmatch(upload_id):
        raise _upload_not_found()
    root = uploads_dir(request.app.state.settings)
    path = _lookup(root, upload_id[3:])
    if path is None:
        raise _upload_not_found()
    mime = EXT_MIME[path.suffix.lstrip(".")]
    return Response(
        content=path.read_bytes(),
        media_type=mime,
        headers={
            "Cache-Control": CACHE_CONTROL,
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/{upload_id}/preview")
async def preview_image(request: Request, upload_id: str) -> Response:
    """Same bytes as ``GET /api/uploads/{id}``, answered as JSON base64.

    Relay clients cannot reach the daemon's HTTP surface, and the relay does not
    proxy binary bodies; the bytes therefore ride the RPC result as base64 so an
    id-only attachment (uploaded over a direct connection) still renders as a
    data URI on the phone (``docs/UPLOADS.md`` "Relay transport").

    Size: an upload is at most 10 MiB (``MAX_UPLOAD_BYTES``), so base64 is at
    most ~13.34 MiB — the same envelope ``files.raw`` already uses and still
    under the 16 MiB relay payload cap. No second, smaller cap is imposed here
    (the 2.3 MB screenshots from the field go through unchanged).

    The id check, lookup and 404 are the same ones ``GET /{upload_id}`` uses:
    malformed ids, unknown ids and escaped symlinks all answer
    ``404 upload_not_found``.
    """

    if not ID_RE.fullmatch(upload_id):
        raise _upload_not_found()
    root = uploads_dir(request.app.state.settings)
    path = _lookup(root, upload_id[3:])
    if path is None:
        raise _upload_not_found()
    mime = EXT_MIME[path.suffix.lstrip(".")]
    data = path.read_bytes()
    return JSONResponse(
        content={
            "id": f"up_{path.stem[:24]}",
            "mime": mime,
            "size": len(data),
            "sha256": path.stem,
            "encoding": "base64",
            "content": base64.b64encode(data).decode("ascii"),
        },
        headers={
            "Cache-Control": CACHE_CONTROL,
            "X-Content-Type-Options": "nosniff",
        },
    )


__all__ = [
    "CACHE_CONTROL",
    "ID_RE",
    "MAX_NAME_CHARS",
    "MAX_UPLOAD_BYTES",
    "detected_mime",
    "image_size",
    "router",
    "sanitize_name",
    "uploads_dir",
]
