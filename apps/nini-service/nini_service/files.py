"""Workspace-scoped file access: tree, read, optimistic write, git diff, search.

Every path is resolved (symlinks included) and must stay under the workspace
root; anything else is a 403. Reads/writes are UTF-8 text with a sha256 hash that
doubles as the optimistic-lock token (`expected_hash`).

`raw()` is the binary sibling of `read()` (contract §41): a read-only byte pipe
for image/audio/video preview, with a Range/ETag implementation that never loads
the whole file into memory.
"""

from __future__ import annotations

import base64
import hashlib
import mimetypes
import os
import shutil
import subprocess
import tempfile
import time
from collections.abc import Awaitable, Callable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from nini_core.roots import RootNotAllowed, RootSet, real_path

from nini_service.errors import ApiError, bad_request, conflict, forbidden, not_found, unprocessable

MAX_FILE_BYTES = 4 * 1024 * 1024
# Contract §41: the binary route is meant for previews, not downloads. 10 MiB
# is above every screenshot/voice-note/short clip a phone renders inline and
# small enough that a careless client cannot pin the daemon's disk bandwidth.
MAX_RAW_BYTES = 10 * 1024 * 1024
# Chunk handed to the ASGI layer. Starlette runs a *sync* iterator in a worker
# thread, so a 10 MiB body never blocks the event loop and never allocates more
# than this at a time.
RAW_CHUNK_BYTES = 64 * 1024
RAW_CACHE_CONTROL = "private, max-age=0, must-revalidate"
RAW_MEDIA_TYPES = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "gif": "image/gif",
    "pdf": "application/pdf",
    "mp3": "audio/mpeg",
    "m4a": "audio/mp4",
    "wav": "audio/wav",
    "mp4": "video/mp4",
    "srt": "application/x-subrip",
}
RAW_DEFAULT_MEDIA_TYPE = "application/octet-stream"
# T1401: images a chat link preview may inline. A strict whitelist on purpose —
# the bytes are base64'd into a JSON response, so only types every client can
# actually draw in an `<img>` / RN `<Image>` are eligible (png/jpg/gif/webp/bmp/
# avif/ico). SVG is text and stays on the text route; pdf/audio/video keep their
# dedicated `/api/files/raw` transport instead of a base64 body.
LINK_IMAGE_TYPES = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "bmp": "image/bmp",
    "avif": "image/avif",
    "ico": "image/x-icon",
}
IGNORED_DIRS = {".git", ".venv", "node_modules", "__pycache__", ".pytest_cache", ".ruff_cache"}
# Directories the `@` completion never walks into. The tree above keeps a smaller
# set on purpose (it only prunes dot-directories); search prunes by *name* at any
# depth, because build output dwarfs source in almost every repository.
SEARCH_IGNORED_DIRS = IGNORED_DIRS | {
    "dist",
    "target",
    "build",
    "coverage",
    ".next",
    ".turbo",
    ".cache",
    "Library",
    ".nini",
    ".idea",
    ".mypy_cache",
    ".pytest_tmp",
}
SEARCH_MAX_DEPTH = 8
SEARCH_CACHE_TTL_S = 3.0
SEARCH_MAX_QUERY = 200


def _hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _raw_media_type(path: Path) -> str:
    return RAW_MEDIA_TYPES.get(path.suffix.lower().lstrip("."), RAW_DEFAULT_MEDIA_TYPE)


def _etag_of(stat: os.stat_result) -> str:
    """`mtime+size` hashed, first 16 hex, quoted — a strong validator (§41.3).

    `st_mtime_ns` (not the float) matters: two writes inside the same second
    would otherwise share an ETag and a `must-revalidate` client would show a
    stale image after a re-encode.
    """
    digest = hashlib.sha256(f"{stat.st_mtime_ns}:{stat.st_size}".encode()).hexdigest()[:16]
    return f'"{digest}"'


class RangeNotSatisfiable(ValueError):
    """The `Range` header asks for something this file cannot deliver (`416`)."""


def parse_byte_range(header: str | None, size: int) -> tuple[int, int] | None:
    """One satisfiable byte range as inclusive ``(start, end)``; ``None`` = whole.

    Supported forms: ``bytes=a-b``, ``bytes=a-`` (to EOF), ``bytes=-n`` (last n
    bytes). Anything else — a multi-range set (we never merge them), a reversed
    or non-numeric span, a start at/after EOF, ``-0`` — raises
    :class:`RangeNotSatisfiable` so the route answers 416 with
    ``Content-Range: bytes */<size>``. A syntactically valid end past EOF is
    clamped per RFC 9110 §14.1.2.
    """
    raw = (header or "").strip()
    if not raw:
        return None
    if not raw.lower().startswith("bytes="):
        raise RangeNotSatisfiable(f"unsupported range unit: {raw!r}")
    spec = raw[len("bytes=") :].strip()
    if not spec or "," in spec:
        raise RangeNotSatisfiable(f"only a single byte range is supported: {raw!r}")
    first, sep, last = spec.partition("-")
    if not sep:
        raise RangeNotSatisfiable(f"malformed range: {raw!r}")
    first, last = first.strip(), last.strip()
    try:
        if not first:
            # `bytes=-n`: the *last* n bytes.
            suffix = int(last)
            if suffix <= 0 or size == 0:
                raise RangeNotSatisfiable(f"empty suffix range: {raw!r}")
            start = max(0, size - suffix)
            return start, size - 1
        start = int(first)
        if start < 0 or start >= size:
            raise RangeNotSatisfiable(f"range start out of bounds: {raw!r}")
        end = size - 1 if not last else min(int(last), size - 1)
        if end < start:
            raise RangeNotSatisfiable(f"range end before start: {raw!r}")
        return start, end
    except ValueError as exc:
        if isinstance(exc, RangeNotSatisfiable):
            raise
        raise RangeNotSatisfiable(f"malformed range: {raw!r}") from None


@dataclass(frozen=True)
class RawFile:
    """One servable binary file: its metadata plus a lazy, chunked byte reader."""

    path: Path
    size: int
    etag: str
    media_type: str

    def stream(self, start: int = 0, length: int | None = None) -> Iterator[bytes]:
        """Yield ``length`` bytes from ``start``, ``RAW_CHUNK_BYTES`` at a time.

        The handle is opened here (not when `raw()` resolved the path) so the
        route holds no descriptor between requests, and closed as soon as the
        iterator is exhausted — including a client that disconnects mid-body
        (Starlette closes the generator).
        """
        remaining = self.size - start if length is None else max(0, length)
        with self.path.open("rb") as handle:
            handle.seek(start)
            while remaining > 0:
                chunk = handle.read(min(RAW_CHUNK_BYTES, remaining))
                if not chunk:
                    return
                remaining -= len(chunk)
                yield chunk


def _inside(base: Path, target: Path) -> bool:
    """`target` is *base* or below it (both already resolved)."""
    return target == base or base in target.parents


def _ignored_dir(name: str) -> bool:
    """Prune build output and dot-directories (``.git``, ``.venv``, ``.next``…)."""

    return name in SEARCH_IGNORED_DIRS or name.startswith(".")


def _is_subsequence(needle: str, haystack: str) -> bool:
    position = 0
    for char in needle:
        found = haystack.find(char, position)
        if found < 0:
            return False
        position = found + 1
    return True


def _match_rank(needle: str, segments: list[str], lower_path: str, lower_name: str) -> int | None:
    """0 = filename prefix, 1 = filename substring, 2 = filename subsequence,
    3 = path-only (segment) match. ``None`` = no match."""

    if segments:
        # `src/co` → every segment has to appear in order across the path parts.
        parts = lower_path.split("/")
        cursor = 0
        for segment in segments:
            for index in range(cursor, len(parts)):
                part = parts[index]
                if part.startswith(segment) or segment in part or _is_subsequence(segment, part):
                    cursor = index + 1
                    break
            else:
                return None
        last = segments[-1]
        if lower_name.startswith(last):
            return 0
        if last in lower_name:
            return 1
        return 3
    if lower_name.startswith(needle):
        return 0
    if needle in lower_name:
        return 1
    if _is_subsequence(needle, lower_name):
        return 2
    if needle in lower_path:
        return 3
    if _is_subsequence(needle, lower_path):
        return 3
    return None


class FileService:
    def __init__(
        self,
        root: str | Path,
        *,
        roots: Callable[[], Awaitable[RootSet]] | None = None,
        private: Sequence[str | Path] = (),
        private_allow: Sequence[str | Path] = (),
    ) -> None:
        self.root = Path(root).expanduser().resolve()
        # R2.1: the daemon's writable root set (`GET /api/workspaces`), used to
        # validate a caller-supplied `?root=`. None keeps the pre-R2 single-root
        # behaviour for a caller that builds a service directly.
        self._roots = roots
        # Contract §41.6: the daemon's own state directory (`$NINI_HOME`, plus
        # the default `~/.nini`) is never servable as bytes — it holds `token`,
        # `nini.db` and `uploads/`. Realpath-ed once here; a registered project
        # that happens to *be* the home does not lift this refusal.
        self._private = tuple(real_path(Path(item).expanduser()) for item in private)
        # T836: the one subtree carved *out* of a private root — `$NINI_HOME/echo`,
        # handed to a guest whose scope holds a visible echo session. It is a list
        # per service instance (never a global) so the host's own service keeps
        # refusing the whole home; a carve-out only ever narrows an existing
        # refusal, it can never add a root.
        self._private_allow = tuple(real_path(Path(item).expanduser()) for item in private_allow)
        # `@` completion index: relative path + kind, rebuilt at most every
        # `SEARCH_CACHE_TTL_S`. Keystrokes inside that window are free.
        self._index: list[tuple[str, str, str, str]] | None = None
        self._index_at = 0.0

    async def scoped(
        self,
        root: str | None,
        *,
        extra: Sequence[str | Path] = (),
    ) -> FileService:
        """The service for one ``?root=`` value (R2.1), ``self`` when absent.

        Absent/blank `root` is the workspace and returns **this** object, so a
        legacy client gets byte-identical paths (and the same search cache). A
        given root must be inside the writable set **or** inside one of `extra`
        (the active session's cwd — user decision 2026-12-09: the session's
        mapped directory is not a boundary). The returned service is a fresh
        instance rooted there, so relative paths resolve against it and an
        absolute path can still not climb out (existing 403 semantics).
        """
        raw = (root or "").strip()
        if not raw:
            return self
        if self._roots is None:
            raise RootNotAllowed(
                f"{raw!r} is not inside the daemon workspace; this file service has no root set",
                path=raw,
            )
        candidate = Path(raw).expanduser()
        if not candidate.is_absolute():
            candidate = self.root / candidate
        resolved = real_path(candidate)
        if self.is_private(resolved):
            # Refused *before* the writable-set check on purpose: a home that is
            # also a registered project must still not become a byte source.
            raise forbidden(
                f"{resolved} is inside the daemon's private home and is never servable",
                code="path_escape",
            )
        writable = await self._roots()
        allowed = writable.contains(resolved) or any(
            _inside(real_path(Path(item).expanduser()), resolved) for item in extra
        )
        if not allowed:
            raise RootNotAllowed(
                f"{resolved} is not inside the daemon workspace or a registered project root",
                path=resolved,
            )
        if not resolved.is_dir():
            raise unprocessable(f"root {raw!r} is not a directory")
        return FileService(resolved, private=self._private)

    def is_private(self, path: Path) -> bool:
        """``path`` is the daemon's home or below it (both already realpath-ed).

        T836 carves exactly one subtree out: a path under one of
        ``private_allow`` (realpath-ed) is servable even though a *parent* of it
        is private. The carve-out never covers the private root itself — asking
        for `$NINI_HOME` is still refused, which is what keeps `token` and
        `nini.db` unreachable while `$NINI_HOME/echo` is readable.
        """
        if not any(_inside(item, path) for item in self._private):
            return False
        return not any(_inside(item, path) for item in self._private_allow)

    def in_root(self, root: str | Path, *, private_allow: Sequence[str | Path] = ()) -> FileService:
        """A service rooted **exactly** at `root` (T803's guest file scope).

        Unlike :meth:`scoped` this does not consult the writable root set: the
        caller has already decided that `root` is one of the few directories this
        actor may address, and handing the new service the daemon-wide set would
        let a second `?root=` widen it again. The private-home refusal list is
        carried over; `private_allow` is the only way to serve bytes from inside
        it (T836: the echo bucket, and only for a guest whose scope holds a
        visible echo session).
        """
        return FileService(
            real_path(Path(root).expanduser()),
            private=self._private,
            private_allow=private_allow,
        )

    # ------------------------------------------------------------------ paths
    def resolve(
        self,
        path: str | None,
        *,
        must_exist: bool = False,
        code: str = "forbidden",
    ) -> Path:
        """The real path for ``path``, or a 403 when it leaves the service root.

        `code` lets the binary route (contract §41) document `path_escape` for
        exactly this refusal while the text routes keep sending the historical
        `forbidden` — the containment logic itself is shared, never copied.
        """
        raw = (path or ".").strip() or "."
        candidate = Path(raw)
        if not candidate.is_absolute():
            candidate = self.root / candidate
        try:
            resolved = candidate.resolve(strict=False)
        except (OSError, RuntimeError) as exc:  # symlink loops, permission errors
            raise forbidden(f"cannot resolve {raw!r}: {exc}", code=code) from None
        if resolved != self.root and self.root not in resolved.parents:
            raise forbidden(f"{raw!r} escapes the workspace", code=code)
        if must_exist and not resolved.exists():
            raise not_found(f"{raw!r} does not exist")
        return resolved

    def relative(self, path: Path) -> str:
        return "." if path == self.root else path.relative_to(self.root).as_posix()

    # ------------------------------------------------------------------ read
    def tree(self, path: str | None, depth: int = 2) -> dict[str, Any]:
        base = self.resolve(path, must_exist=True)
        if not base.is_dir():
            return {"path": self.relative(base), "children": [], "entries": []}
        depth = max(0, min(depth, 10))
        entries: list[dict[str, Any]] = []
        self._walk(base, depth, entries)
        entries.sort(key=lambda item: (item["type"] != "dir", item["path"]))
        # v1.1 §11.4: the tree keeps its own shape (`children`); `entries` stays as
        # a deprecated alias for clients written against the v1 draft.
        return {"path": self.relative(base), "children": entries, "entries": entries}

    def _walk(self, directory: Path, depth: int, out: list[dict[str, Any]]) -> None:
        if depth <= 0:
            return
        try:
            children = sorted(directory.iterdir(), key=lambda p: (p.is_file(), p.name))
        except OSError:
            return
        for child in children:
            is_dir = child.is_dir()
            if is_dir and (child.name in IGNORED_DIRS or child.name.startswith(".")):
                continue
            kind = "dir" if is_dir else "file"
            entry: dict[str, Any] = {
                "name": child.name,
                "path": self.relative(child),
                "type": kind,
            }
            if kind == "file":
                try:
                    entry["size"] = child.stat().st_size
                except OSError:
                    # T911: "unreadable" is not "empty". `size: 0` here made a
                    # stat failure indistinguishable from a 0-byte file on the
                    # wire (and a consumer's "content first" rule rewrote the
                    # chapter). Report `null` + an explicit error instead.
                    entry["size"] = None
                    entry["error"] = "unreadable"
            out.append(entry)
            if kind == "dir":
                self._walk(child, depth - 1, out)

    def read(self, path: str | None) -> dict[str, Any]:
        target = self.resolve(path, must_exist=True)
        if target.is_dir():
            raise unprocessable(f"{path!r} is a directory")
        data = target.read_bytes()
        if len(data) > MAX_FILE_BYTES:
            raise unprocessable(f"file is larger than {MAX_FILE_BYTES} bytes")
        try:
            content = data.decode("utf-8")
        except UnicodeDecodeError:
            raise unprocessable(f"{path!r} is not UTF-8 text") from None
        return {
            "path": self.relative(target),
            "content": content,
            "hash": _hash(data),
            "size": len(data),
        }

    def _resolve_link_file(
        self, path: str | None, *, allow_outside: bool = False
    ) -> tuple[Path, os.stat_result]:
        """Resolve + scope-check the target of a chat file link (T1378/T1401).

        Shared by the text (:meth:`read_link_preview`) and image
        (:meth:`read_link_media`) link previews so the two can never drift on
        containment: absolute host paths may sit outside every root
        (`allow_outside`), a guest stays inside its scoped root, the daemon's
        private home is always refused, and symlinks are resolved first.
        """
        raw = (path or "").strip()
        if not raw:
            raise bad_request("path is required", code="bad_path")
        if "\x00" in raw:
            raise bad_request("path contains a NUL byte", code="bad_path")
        if raw == "~" or raw.startswith("~/"):
            try:
                candidate = Path(raw).expanduser()
            except RuntimeError:
                raise bad_request(f"cannot expand {raw!r}", code="bad_path") from None
        else:
            candidate = Path(raw)
        from_root = not candidate.is_absolute()
        if from_root:
            candidate = self.root / candidate
        try:
            resolved = candidate.resolve(strict=False)
        except (OSError, RuntimeError) as exc:  # symlink loops, permission errors
            raise forbidden(f"cannot resolve {raw!r}: {exc}", code="path_escape") from None
        if from_root or not allow_outside:
            if resolved != self.root and self.root not in resolved.parents:
                raise forbidden(f"{raw!r} escapes the allowed file scope", code="path_escape")
        if self.is_private(resolved):
            raise forbidden(
                f"{raw!r} is inside the daemon's private home and is never servable",
                code="path_escape",
            )
        if not resolved.exists():
            raise not_found(f"{raw!r} does not exist")
        if not resolved.is_file():
            raise unprocessable(f"{raw!r} is not a regular file")
        try:
            stat = resolved.stat()
        except OSError as exc:
            raise ApiError(500, "file_unreadable", f"{raw!r} could not be read: {exc}") from None
        return resolved, stat

    def read_link_preview(self, path: str | None, *, allow_outside: bool = False) -> dict[str, Any]:
        """Read-only preview for a file link found in a conversation message.

        Unlike :meth:`read` a host user may preview an absolute path *outside*
        every registered root (a chat reply can link anywhere on the machine),
        including ``~/`` paths expanded with `~`. ``allow_outside`` is only true
        for the host: a guest stays inside its scoped root (the same containment
        as :meth:`resolve`, out of scope is `403 path_escape`).

        Symlinks are resolved before every check. The daemon's private home is
        refused through :meth:`is_private`; directories / non-regular files and
        non-UTF-8 files are `422`; a file above the text limit is an explicit
        `413` (not the historical `422` of `read`) so the client can tell
        "too big to preview" from "not text".
        """
        resolved, stat = self._resolve_link_file(path, allow_outside=allow_outside)
        raw = (path or "").strip()
        if stat.st_size > MAX_FILE_BYTES:
            raise ApiError(
                413,
                "file_too_large",
                f"{raw!r} is {stat.st_size} bytes; preview is capped at {MAX_FILE_BYTES} bytes",
                details={"size": stat.st_size, "limit": MAX_FILE_BYTES},
            )
        try:
            data = resolved.read_bytes()
        except PermissionError:
            raise ApiError(
                403,
                "forbidden_path",
                f"{raw!r} exists but is not readable by the daemon",
            ) from None
        except OSError as exc:
            raise ApiError(500, "file_unreadable", f"{raw!r} could not be read: {exc}") from None
        if len(data) > MAX_FILE_BYTES:
            raise ApiError(
                413,
                "file_too_large",
                f"{raw!r} is {len(data)} bytes; preview is capped at {MAX_FILE_BYTES} bytes",
                details={"size": len(data), "limit": MAX_FILE_BYTES},
            )
        try:
            content = data.decode("utf-8")
        except UnicodeDecodeError:
            raise unprocessable(f"{raw!r} is not UTF-8 text") from None
        return {
            "path": str(resolved),
            "content": content,
            "hash": _hash(data),
            "size": len(data),
        }

    def read_link_media(self, path: str | None, *, allow_outside: bool = False) -> dict[str, Any]:
        """Read-only *image* preview for a chat file link (T1401).

        Same containment as :meth:`read_link_preview` (the shared
        :meth:`_resolve_link_file`), but the answer carries the bytes of an image
        instead of UTF-8 text: ``{path, mime, size, hash, encoding: "base64",
        content}``. A chat link can point anywhere on the host, so no `/api/files/raw`
        token/`?root=` round trip is possible — the JSON body is the one transport
        both the web and the phone can render from.

        Only whitelisted image extensions (:data:`LINK_IMAGE_TYPES`) are bytes
        here; anything else is `422 not_media` so a client shows "unsupported"
        rather than downloading an arbitrary binary. The ceiling is
        :data:`MAX_RAW_BYTES` (10 MiB, the same as the raw pipe — base64 inflates
        it ~4/3); above it is an explicit `413 file_too_large`.
        """
        resolved, stat = self._resolve_link_file(path, allow_outside=allow_outside)
        raw = (path or "").strip()
        ext = resolved.suffix.lower().lstrip(".")
        mime = LINK_IMAGE_TYPES.get(ext)
        if mime is None:
            raise ApiError(
                422,
                "not_media",
                f"{raw!r} is not a previewable image",
                details={"extension": ext},
            )
        if stat.st_size > MAX_RAW_BYTES:
            raise ApiError(
                413,
                "file_too_large",
                f"{raw!r} is {stat.st_size} bytes; images are capped at {MAX_RAW_BYTES} bytes",
                details={"size": stat.st_size, "limit": MAX_RAW_BYTES},
            )
        try:
            data = resolved.read_bytes()
        except PermissionError:
            raise ApiError(
                403,
                "forbidden_path",
                f"{raw!r} exists but is not readable by the daemon",
            ) from None
        except OSError as exc:
            raise ApiError(500, "file_unreadable", f"{raw!r} could not be read: {exc}") from None
        if len(data) > MAX_RAW_BYTES:
            raise ApiError(
                413,
                "file_too_large",
                f"{raw!r} is {len(data)} bytes; images are capped at {MAX_RAW_BYTES} bytes",
                details={"size": len(data), "limit": MAX_RAW_BYTES},
            )
        return {
            "path": str(resolved),
            "content": base64.b64encode(data).decode("ascii"),
            "encoding": "base64",
            "mime": mime,
            "hash": _hash(data),
            "size": len(data),
        }

    def read_link_share_file(
        self,
        path: str | None,
        *,
        allow_outside: bool = False,
        max_bytes: int,
        text_max_bytes: int,
    ) -> dict[str, Any]:
        """Resolve one chat-linked file for a **public read-only share** (T1402).

        Same containment as the two link previews (shared
        :meth:`_resolve_link_file`): a host may share an absolute host path,
        a guest only inside its scoped root, the daemon's private home is never
        servable. `max_bytes` caps the whole file (the shared page embeds the
        bytes inline, so a huge file would be a huge HTML object); a text file
        larger than `text_max_bytes` is *cut* instead of refused, with
        ``truncated`` telling the page to say so.

        Answer: ``{path, name, size, kind: "image" | "text", mime, encoding,
        content, truncated}`` — ``encoding`` is ``"base64"`` for an image and
        ``"utf-8"`` for text. Anything that is neither a whitelisted image
        (:data:`LINK_IMAGE_TYPES`) nor UTF-8 text is `422 not_media`: a public
        page must not be a file drop for arbitrary binaries.
        """
        resolved, stat = self._resolve_link_file(path, allow_outside=allow_outside)
        raw = (path or "").strip()
        ext = resolved.suffix.lower().lstrip(".")
        mime = LINK_IMAGE_TYPES.get(ext)
        if stat.st_size > max_bytes:
            raise ApiError(
                413,
                "file_too_large",
                f"{raw!r} is {stat.st_size} bytes; a shared file is capped at {max_bytes} bytes",
                details={"size": stat.st_size, "limit": max_bytes},
            )
        try:
            data = resolved.read_bytes()
        except PermissionError:
            raise ApiError(
                403,
                "forbidden_path",
                f"{raw!r} exists but is not readable by the daemon",
            ) from None
        except OSError as exc:
            raise ApiError(500, "file_unreadable", f"{raw!r} could not be read: {exc}") from None
        if len(data) > max_bytes:
            raise ApiError(
                413,
                "file_too_large",
                f"{raw!r} is {len(data)} bytes; a shared file is capped at {max_bytes} bytes",
                details={"size": len(data), "limit": max_bytes},
            )
        if mime is not None:
            return {
                "path": str(resolved),
                "name": resolved.name,
                "size": len(data),
                "kind": "image",
                "mime": mime,
                "encoding": "base64",
                "content": base64.b64encode(data).decode("ascii"),
                "truncated": False,
            }
        total = len(data)
        truncated = total > text_max_bytes
        if truncated:
            data = data[:text_max_bytes]
        try:
            text = data.decode("utf-8", errors="ignore" if truncated else "strict")
        except UnicodeDecodeError:
            raise ApiError(
                422,
                "not_media",
                f"{raw!r} is neither a previewable image nor UTF-8 text",
                details={"extension": ext},
            ) from None
        guessed = mimetypes.guess_type(resolved.name)[0] or "text/plain"
        if not guessed.startswith("text/") and guessed not in (
            "application/json",
            "application/xml",
            "application/javascript",
        ):
            guessed = "text/plain"
        return {
            "path": str(resolved),
            "name": resolved.name,
            "size": total,
            "kind": "text",
            "mime": guessed,
            "encoding": "utf-8",
            "content": text,
            "truncated": truncated,
        }

    # ------------------------------------------------------------------ raw
    def raw(self, path: str | None) -> RawFile:
        """Resolve a binary file for `GET /api/files/raw` (contract §41).

        Same containment as :meth:`read` (`path_escape` instead of the text
        routes' `forbidden`), plus three refusals the text path does not need:
        the daemon's private home, a non-regular file, and the 10 MiB preview
        ceiling. Nothing is read here — the caller streams `RawFile.stream()`.
        """
        # A NUL byte cannot name anything on POSIX and would make `resolve()`/
        # `stat()` raise a raw ValueError (a 500) instead of a client error.
        if path and "\x00" in path:
            raise bad_request("path contains a NUL byte", code="bad_path")
        target = self.resolve(path, code="path_escape")
        if self.is_private(target):
            raise forbidden(
                f"{path!r} is inside the daemon's private home and is never servable",
                code="path_escape",
            )
        if not target.exists():
            raise not_found(f"{path!r} does not exist")
        if not target.is_file():
            # A directory (or a fifo/socket) is a client bug: the panel asked a
            # *preview* URL for something that has no bytes to preview.
            raise bad_request(f"{path!r} is not a file", code="not_a_file")
        stat = target.stat()
        if stat.st_size > MAX_RAW_BYTES:
            raise ApiError(
                413,
                "file_too_large",
                f"{path!r} is {stat.st_size} bytes; raw preview is capped at {MAX_RAW_BYTES} bytes",
                details={"size": stat.st_size, "limit": MAX_RAW_BYTES},
            )
        # T827: prove the file is readable *before* any response header goes out.
        # The old code answered 200 and then failed inside the streaming iterator,
        # leaving a 0-byte body that a client cannot tell from a real empty file.
        # Open once here: permission failures are 403 forbidden_path, any other
        # read failure is 500 file_unreadable. A 0-byte file stays a valid 200
        # (content-length: 0); a file whose `st_size > 0` but reads empty is not.
        try:
            with target.open("rb") as handle:
                if stat.st_size > 0 and not handle.read(1):
                    raise ApiError(
                        500,
                        "file_unreadable",
                        f"{path!r} is {stat.st_size} bytes but no bytes could be read",
                    )
        except PermissionError:
            raise ApiError(
                403,
                "forbidden_path",
                f"{path!r} exists but is not readable by the daemon",
            ) from None
        except ApiError:
            raise
        except OSError as exc:
            raise ApiError(500, "file_unreadable", f"{path!r} could not be read: {exc}") from None
        return RawFile(
            path=target,
            size=stat.st_size,
            etag=_etag_of(stat),
            media_type=_raw_media_type(target),
        )

    # ------------------------------------------------------------------ write
    def write(
        self,
        path: str,
        content: str,
        expected_hash: str | None = None,
    ) -> dict[str, Any]:
        target = self.resolve(path)
        if target == self.root or target.is_dir():
            raise unprocessable(f"{path!r} is a directory")
        current_hash: str | None = None
        if target.exists():
            current_hash = _hash(target.read_bytes())
        if expected_hash is not None and expected_hash != current_hash:
            raise conflict(
                f"{path!r} changed since it was read",
                details={"expected_hash": expected_hash, "current_hash": current_hash},
            )
        data = content.encode("utf-8")
        if len(data) > MAX_FILE_BYTES:
            raise unprocessable(f"content is larger than {MAX_FILE_BYTES} bytes")
        target.parent.mkdir(parents=True, exist_ok=True)
        created = not target.exists()
        # T882: whole-file replace, never an in-place truncate. A crash mid-write
        # leaves either the old file or the new one, never half a chapter.
        fd, temp_name = tempfile.mkstemp(
            dir=str(target.parent), prefix=".nini-write-", suffix=".tmp"
        )
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp_name, target)
        except BaseException:
            try:
                os.unlink(temp_name)
            except OSError:
                pass
            raise
        return {
            "path": self.relative(target),
            "hash": _hash(data),
            "size": len(data),
            "created": created,
        }

    # ----------------------------------------------------------------- search
    def search(self, query: str, limit: int = 20) -> dict[str, Any]:
        """Fuzzy path search for the composer's `@` completion.

        Ranking, best first: basename prefix, basename substring, basename
        subsequence (`mkr` → `Makefile`), then a path-only match. A query with
        `/` is matched segment by segment, so `src/co` finds `src/components`
        while `co` alone still prefers a file *named* `co…`.

        The walk never leaves the workspace, prunes build output by name
        (``SEARCH_IGNORED_DIRS``) at any depth, stops at ``SEARCH_MAX_DEPTH`` and
        returns at most ``limit`` rows. Sizes/mtimes are stat-ed only for the
        winning page, so a 100k-file tree costs one directory walk, not 100k
        ``stat`` calls.
        """
        query = (query or "").strip()
        # Null bytes would make `os.scandir`/`fnmatch` behaviour platform-specific.
        if not query or "\x00" in query or len(query) > SEARCH_MAX_QUERY:
            return {"items": []}
        try:
            limit = int(limit)
        except (TypeError, ValueError):
            limit = 20
        limit = max(1, min(limit, 100))
        entries = self._search_index()

        needle = query.lower().replace("\\", "/")
        segments = [part for part in needle.split("/") if part]
        ranked: list[tuple[int, int, str, str]] = []
        for path, kind, lower_path, lower_name in entries:
            rank = _match_rank(needle, segments, lower_path, lower_name)
            if rank is None:
                continue
            ranked.append((rank, len(path), path, kind))
        ranked.sort(key=lambda row: (row[0], row[1], row[2]))
        items: list[dict[str, Any]] = []
        for _rank, _length, path, kind in ranked[:limit]:
            item: dict[str, Any] = {"path": path, "kind": kind}
            if kind == "file":
                try:
                    stat = (self.root / path).stat()
                    item["size"] = stat.st_size
                    item["mtime"] = int(stat.st_mtime)
                except OSError:
                    pass
            items.append(item)
        return {"items": items}

    def _search_index(self) -> list[tuple[str, str, str, str]]:
        now = time.monotonic()
        if self._index is not None and now - self._index_at < SEARCH_CACHE_TTL_S:
            return self._index
        entries: list[tuple[str, str, str, str]] = []
        for current, dirs, files in os.walk(self.root, topdown=True, followlinks=False):
            base = os.path.relpath(current, self.root)
            depth = 0 if base == "." else base.count(os.sep) + 1
            if depth >= SEARCH_MAX_DEPTH:
                dirs[:] = []
            else:
                dirs[:] = [name for name in dirs if not _ignored_dir(name)]
            prefix = "" if base == "." else base.replace(os.sep, "/") + "/"
            for name in dirs:
                path = prefix + name
                entries.append((path, "dir", path.lower(), name.lower()))
            for name in files:
                path = prefix + name
                entries.append((path, "file", path.lower(), name.lower()))
        entries.sort()
        self._index = entries
        self._index_at = now
        return entries

    # ------------------------------------------------------------------ diff
    def diff(self, path: str | None) -> dict[str, Any]:
        target = self.resolve(path or ".")
        git = shutil.which("git")
        result: dict[str, Any] = {"path": self.relative(target), "diff": "", "is_git": False}
        if git is None:
            return result
        check = subprocess.run(  # noqa: S603 - fixed argv, no shell
            [git, "-C", str(self.root), "rev-parse", "--is-inside-work-tree"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if check.returncode != 0 or check.stdout.strip() != "true":
            return result
        result["is_git"] = True
        argv = [git, "-C", str(self.root), "diff", "--no-color"]
        if target != self.root:
            argv.extend(["--", self.relative(target)])
        proc = subprocess.run(  # noqa: S603 - fixed argv, no shell
            argv, capture_output=True, text=True, timeout=30, check=False
        )
        result["diff"] = proc.stdout
        return result
