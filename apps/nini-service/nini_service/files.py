"""Workspace-scoped file access: tree, read, optimistic write, git diff.

Every path is resolved (symlinks included) and must stay under the workspace
root; anything else is a 403. Reads/writes are UTF-8 text with a sha256 hash that
doubles as the optimistic-lock token (`expected_hash`).
"""

from __future__ import annotations

import hashlib
import shutil
import subprocess
from pathlib import Path
from typing import Any

from nini_service.errors import conflict, forbidden, not_found, unprocessable

MAX_FILE_BYTES = 4 * 1024 * 1024
IGNORED_DIRS = {".git", ".venv", "node_modules", "__pycache__", ".pytest_cache", ".ruff_cache"}


def _hash(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class FileService:
    def __init__(self, root: str | Path) -> None:
        self.root = Path(root).expanduser().resolve()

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
