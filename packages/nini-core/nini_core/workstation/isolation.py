"""Workspace isolation rules for the Nini Agent Workstation (core.workspace.isolation).

Reference: architecture doc §5.3.

* branch + worktree naming is fixed:
  - task integration worktree: ``<home>/worktrees/<repo>/<task_id>`` on branch
    ``nini/task/<task_id>``;
  - worker worktree: ``<home>/worktrees/<repo>/<task_id>/<sub_id>`` on branch
    ``nini/task/<task_id>/sub/<sub_id>``;
* :class:`WorkspaceScope` confines writes to a resolved root: relative paths
  resolve under the root, symlinks are followed before the check, and anything
  escaping the root raises :class:`PermissionError`.
"""

from __future__ import annotations

import re
from pathlib import Path

BRANCH_PREFIX = "nini/task"

_SAFE_CHARS_RE = re.compile(r"[^A-Za-z0-9._-]+")
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def _safe_id(value: str, *, kind: str = "id") -> str:
    """Validate/sanitise a path/branch segment (task_id, sub_id).

    Rejects anything that could escape a directory or break git ref rules
    (empty, ``.``, ``..``, path separators); other unsafe characters become
    ``-``.
    """
    raw = str(value).strip()
    if not raw or raw in {".", ".."}:
        raise ValueError(f"invalid {kind}: {value!r}")
    if "/" in raw or "\\" in raw or ".." in raw:
        raise ValueError(f"invalid {kind}: {value!r}")
    cleaned = _SAFE_CHARS_RE.sub("-", raw).strip(".-")
    if not cleaned:
        raise ValueError(f"invalid {kind}: {value!r}")
    return cleaned[:120]


def safe_id(value: str, *, kind: str = "id") -> str:
    """Public alias of :func:`_safe_id` for callers building their own paths."""
    return _safe_id(value, kind=kind)


def repo_leaf(repo: str | Path) -> str:
    """Directory-safe leaf name for a repository root or repo name.

    ``/Users/x/projects/nini`` -> ``nini``; ``.hidden`` -> ``hidden``;
    ``acme/web.app`` -> ``web.app``; anything that sanitises to nothing ->
    ``repo``.
    """
    text = str(repo).replace("\\", "/").rstrip("/")
    leaf = text.split("/")[-1] if text else ""
    if leaf in {"", ".", ".."}:
        return "repo"
    if ".." in leaf:
        leaf = leaf.replace("..", "-")
    cleaned = _SAFE_CHARS_RE.sub("-", leaf).strip(".-")
    return cleaned[:80] or "repo"


def task_branch(task_id: str) -> str:
    """Branch of the task integration worktree: ``nini/task/<task_id>``."""
    return f"{BRANCH_PREFIX}/{_safe_id(task_id, kind='task_id')}"


def worker_branch(task_id: str, sub_id: str) -> str:
    """Branch of a write-capable subagent worktree."""
    task = _safe_id(task_id, kind="task_id")
    sub = _safe_id(sub_id, kind="sub_id")
    return f"{BRANCH_PREFIX}/{task}/sub/{sub}"


def worktrees_root(home: str | Path) -> Path:
    """``<home>/worktrees`` — the only root worktrees may live under."""
    return Path(home).expanduser() / "worktrees"


def task_worktree_path(home: str | Path, repo: str | Path, task_id: str) -> Path:
    """``<home>/worktrees/<repo>/<task_id>``."""
    return worktrees_root(home) / repo_leaf(repo) / _safe_id(task_id, kind="task_id")


def worker_worktree_path(
    home: str | Path, repo: str | Path, task_id: str, sub_id: str
) -> Path:
    """``<home>/worktrees/<repo>/<task_id>/<sub_id>``."""
    task = _safe_id(task_id, kind="task_id")
    sub = _safe_id(sub_id, kind="sub_id")
    return worktrees_root(home) / repo_leaf(repo) / task / sub


class WorkspaceScope:
    """Write root of one session/turn (task cwd or an assigned worktree).

    ``resolve(path)`` returns the real path (symlinks followed, relative paths
    anchored at the root) and raises :class:`PermissionError` when the result
    escapes ``root``. Use it in every write tool and for shell absolute paths.
    """

    def __init__(self, root: str | Path) -> None:
        if root is None or str(root).strip() == "":
            raise ValueError("workspace scope root is required")
        self.root: Path = Path(root).expanduser().resolve()

    def candidate(self, path: str | Path) -> Path:
        """Resolve ``path`` relative to the root without checking containment."""
        target = Path(path).expanduser()
        if not target.is_absolute():
            target = self.root / target
        return target.resolve()

    def contains(self, path: str | Path) -> bool:
        """True when ``path`` (after resolution) stays inside the root."""
        try:
            target = self.candidate(path)
        except (OSError, RuntimeError):
            return False
        return target == self.root or target.is_relative_to(self.root)

    def resolve(self, path: str | Path) -> Path:
        """Resolve ``path`` inside the scope, raising ``PermissionError`` if it escapes."""
        target = self.candidate(path)
        if not (target == self.root or target.is_relative_to(self.root)):
            raise PermissionError(f"path escapes workspace scope {self.root}: {path!r} -> {target}")
        return target

    #: explicit aliases used by permission gates / write tools
    check_write = resolve
    assert_within = resolve
    check = resolve
    validate = resolve

    def relative(self, path: str | Path) -> str:
        """POSIX path of ``path`` relative to the root (raises if it escapes)."""
        return self.resolve(path).relative_to(self.root).as_posix()

    def __contains__(self, path: object) -> bool:
        if not isinstance(path, (str, Path)):
            return False
        return self.contains(path)

    def __repr__(self) -> str:  # pragma: no cover - debug helper
        return f"WorkspaceScope(root={str(self.root)!r})"


__all__ = [
    "BRANCH_PREFIX",
    "WorkspaceScope",
    "repo_leaf",
    "safe_id",
    "task_branch",
    "task_worktree_path",
    "worker_branch",
    "worker_worktree_path",
    "worktrees_root",
]
