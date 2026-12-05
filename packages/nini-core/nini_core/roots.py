"""Writable roots for one daemon: ``workspace`` ∪ registered project roots.

The daemon used to accept exactly one writable tree (``serve --workspace``), so
``cd ~/other-repo && nini`` produced a session whose ``cwd`` was silently the
workspace, and ``POST /api/sessions {"cwd": "/tmp"}`` answered
``403 escapes the workspace``. The data model has been multi-root since v5 —
``projects.path`` holds one row per project — so only the *write* permission was
single-rooted.

:class:`RootSet` is the whole fix: an ordered, de-duplicated allow-list of real
paths, one ``resolve()`` that normalises a caller-supplied ``cwd`` and rejects
anything outside every root with :class:`RootNotAllowed` (``403
root_not_allowed``). Every path is ``realpath``-ed first, so ``..`` and symlinks
cannot be used to step outside a root.

The project row helpers (:func:`project_id`, :func:`project_name`,
:func:`project_row`) keep the identity that ``nini_core.migrate`` and
``nini_cli.projects`` already use — a 12-hex ``sha256(realpath)`` and
``"<basename>-<first 8 of id>"`` — so a root registered at runtime lands in the
same row a migrated project would.
"""

from __future__ import annotations

import hashlib
import os
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from .errors import NiniError

__all__ = [
    "RootNotAllowed",
    "RootSet",
    "git_metadata",
    "is_filesystem_root",
    "project_id",
    "project_name",
    "project_row",
    "real_path",
]


class RootNotAllowed(NiniError):
    """``cwd`` is outside the workspace and every registered project root.

    ``path`` is the rejected real path and ``hint`` the one-line fix; the HTTP
    layer copies both into the 403 body (R4.2: a client shows the hint instead
    of "HTTP 403"), and an older daemon that only sends ``message`` still works
    because the message teaches the same thing.
    """

    code = "root_not_allowed"
    http_status = 403

    def __init__(self, message: str = "", *, path: str | Path | None = None) -> None:
        super().__init__(message)
        self.path = str(path) if path is not None else None

    @property
    def hint(self) -> str:
        return f"nini workspace add {self.path}" if self.path else "nini workspace add <path>"


def real_path(path: str | Path) -> Path:
    """``realpath`` that tolerates a path which does not exist yet."""
    try:
        return Path(os.path.realpath(os.path.expanduser(str(path))))
    except OSError:  # pragma: no cover - os.path.realpath does not raise on POSIX
        return Path(path).expanduser().absolute()


def is_filesystem_root(path: str | Path) -> bool:
    """Whether ``path`` is a filesystem root (``/``, ``C:\\``, ``\\\\host\\share``).

    A root contains *every* path on the machine, so making one writable is the
    same as having no allow-list at all. ``parent == self`` is the portable
    test: it holds for ``/`` on POSIX and for a drive/UNC anchor on Windows,
    and for nothing else. POSIX keeps a leading ``//`` distinct from ``/`` in
    ``realpath`` on some systems, so a path that *is* its own anchor counts too.
    """
    resolved = real_path(path)
    if resolved.parent == resolved:
        return True
    return bool(resolved.anchor) and str(resolved) == resolved.anchor


def _inside(path: Path, root: Path) -> bool:
    return path == root or root in path.parents


def _refuse_filesystem_root(path: Path) -> Path:
    """``path`` unchanged, or ``ValueError`` when it is a filesystem root."""
    if is_filesystem_root(path):
        raise ValueError(
            f"{path} is a filesystem root: a writable root must be a concrete "
            f"project directory, not the whole machine"
        )
    return path


class RootSet:
    """The paths this daemon may write into, as one immutable value.

    ``workspace`` is always a root (it is the daemon's own state anchor); every
    entry of ``roots`` adds another tree. Relative paths (``""``, ``"."``) mean
    the workspace; any other relative path is resolved against it, matching what
    a client that only knows its own cwd would send. A filesystem root (``/``,
    ``C:\\``) is refused with ``ValueError`` on either argument: it contains
    everything, so it would make the allow-list meaningless.
    """

    def __init__(self, workspace: Path | str, roots: Iterable[Path | str] = ()) -> None:
        # Defence in depth: the HTTP layer already refuses to *register* a
        # filesystem root (422 `path_too_broad`), and `serve --workspace /` is
        # just as wide. A `RootSet` is the allow-list itself, so it never
        # accepts one — this also covers a `/` row persisted before the fix.
        self.workspace = _refuse_filesystem_root(real_path(workspace))
        ordered: list[Path] = [self.workspace]
        for root in roots:
            resolved = _refuse_filesystem_root(real_path(root))
            if resolved not in ordered:
                ordered.append(resolved)
        self._roots: tuple[Path, ...] = tuple(ordered)

    # ------------------------------------------------------------------ shape
    def allowed(self) -> list[Path]:
        """Every writable root, workspace first (deduplicated, real paths)."""
        return list(self._roots)

    def contains(self, path: Path | str) -> bool:
        """Whether ``path`` (or a parent) is one of the roots.

        Both sides are ``realpath``-ed, so ``<root>/../outside`` and a symlink
        pointing out of the tree are rejected like any other outside path.
        """
        resolved = real_path(path)
        return any(_inside(resolved, root) for root in self._roots)

    # ------------------------------------------------------------------ resolve
    def resolve(self, cwd: str | None) -> Path:
        """``cwd`` as an absolute real path inside a root, or ``RootNotAllowed``."""
        if cwd in (None, "", "."):
            return self.workspace
        candidate = Path(str(cwd)).expanduser()
        if not candidate.is_absolute():
            candidate = self.workspace / candidate
        resolved = real_path(candidate)
        if not self.contains(resolved):
            raise RootNotAllowed(
                f"{resolved} is not inside the daemon workspace or a registered project root; "
                f"start nini in that directory, or register it with POST /api/workspaces "
                f'{{"path": "{resolved}"}} (nini workspace add <path>)',
                path=resolved,
            )
        return resolved

    def root_for(self, path: Path | str) -> Path:
        """The most specific root holding ``path`` (the workspace when none does).

        Nested roots are legal (a repository registered under ``~``), so the
        *deepest* match wins: it is the project a session at ``path`` belongs to,
        matching what ``migrate`` files a session under. Never raises — a caller
        that needs the 403 uses :meth:`resolve` first.
        """
        resolved = real_path(path)
        best: Path | None = None
        for root in self._roots:
            if _inside(resolved, root) and (best is None or len(root.parts) > len(best.parts)):
                best = root
        return best or self.workspace

    def __len__(self) -> int:
        return len(self._roots)

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"RootSet(workspace={str(self.workspace)!r}, roots={[str(p) for p in self._roots]})"


# ------------------------------------------------------------------- projects
def project_id(root: str | Path) -> str:
    """Stable project id: ``sha256(realpath)[:12]`` (same as the v5 migration)."""
    return hashlib.sha256(str(real_path(root)).encode("utf-8")).hexdigest()[:12]


def project_name(root: str | Path, id_: str | None = None) -> str:
    """``"<basename>-<first 8 of id>"`` (same as the v5 migration)."""
    ident = id_ or project_id(root)
    base = Path(real_path(root)).name or "project"
    return f"{base}-{ident[:8]}"


def git_metadata(root: str | Path) -> tuple[str | None, str | None]:
    """``(git_common_dir, remote)`` read from ``<root>/.git/config``, no subprocess."""
    base = real_path(root)
    git_dir = os.path.join(str(base), ".git")
    if not os.path.exists(git_dir):
        return None, None
    if os.path.isfile(git_dir):  # worktree: "gitdir: /path/to/.git/worktrees/x"
        try:
            pointer = Path(git_dir).read_text(encoding="utf-8").strip()
        except OSError:
            return git_dir, None
        common = pointer.split(":", 1)[1].strip() if ":" in pointer else git_dir
        git_dir = common
    config = Path(git_dir) / "config"
    remote = None
    try:
        text = config.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return git_dir, None
    section = ""
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            section = stripped[1:-1].strip()
            continue
        if section == 'remote "origin"' and stripped.startswith("url"):
            _, _, value = stripped.partition("=")
            remote = value.strip() or None
    return git_dir, remote


def project_row(
    root: str | Path,
    *,
    created_at: str | None = None,
    last_used: str | None = None,
) -> dict[str, Any]:
    """One ``projects`` row for ``root`` (shape of the v5 table)."""
    resolved = real_path(root)
    ident = project_id(resolved)
    git_common_dir, remote = git_metadata(resolved)
    return {
        "id": ident,
        "path": str(resolved),
        "name": project_name(resolved, ident),
        "git_common_dir": git_common_dir,
        "remote": remote,
        "created_at": created_at,
        "last_used": last_used,
    }
