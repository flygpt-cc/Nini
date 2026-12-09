"""Workspace-scoped file access: tree, read, optimistic write, git diff, search.

Every path is resolved (symlinks included) and must stay under the workspace
root; anything else is a 403. Reads/writes are UTF-8 text with a sha256 hash that
doubles as the optimistic-lock token (`expected_hash`).
"""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import time
from collections.abc import Awaitable, Callable, Sequence
from pathlib import Path
from typing import Any

from nini_core.roots import RootNotAllowed, RootSet, real_path

from nini_service.errors import conflict, forbidden, not_found, unprocessable

MAX_FILE_BYTES = 4 * 1024 * 1024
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
    ) -> None:
        self.root = Path(root).expanduser().resolve()
        # R2.1: the daemon's writable root set (`GET /api/workspaces`), used to
        # validate a caller-supplied `?root=`. None keeps the pre-R2 single-root
        # behaviour for a caller that builds a service directly.
        self._roots = roots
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
        return FileService(resolved)

    # ------------------------------------------------------------------ paths
    def resolve(self, path: str | None, *, must_exist: bool = False) -> Path:
        raw = (path or ".").strip() or "."
        candidate = Path(raw)
        if not candidate.is_absolute():
            candidate = self.root / candidate
        try:
            resolved = candidate.resolve(strict=False)
        except (OSError, RuntimeError) as exc:  # symlink loops, permission errors
            raise forbidden(f"cannot resolve {raw!r}: {exc}") from None
        if resolved != self.root and self.root not in resolved.parents:
            raise forbidden(f"{raw!r} escapes the workspace")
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
                    entry["size"] = 0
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
        target.write_bytes(data)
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
