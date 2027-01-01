"""Git worktree coordination for the Nini Agent Workstation (infra.git-worktree).

Reference: architecture doc §5.3 / §5.4.9 / §5.7; naming rules live in
:mod:`nini_core.workstation.isolation`.

Layout (fixed by the design)::

    <home>/worktrees.json                     ledger (version 1, keyed by abs path)
    <home>/worktrees/<repo>/<task_id>         task integration worktree (branch nini/task/<task_id>)
    <home>/worktrees/<repo>/<task_id>/<sub>   worker worktree (branch nini/task/<task_id>/sub/<sub>)
    <home>/worktrees.lock.<task_id>           per-task merge / write mutex (flock)
    <home>/delivery-locks/<hash(repo)>.lock   workspace-level delivery lock

Two git constraints shape the implementation and are documented limitations:

1. git refs are files, so ``refs/heads/nini/task/<id>`` and
   ``refs/heads/nini/task/<id>/sub/<sub>`` cannot coexist. When the task branch
   exists, a worker branch falls back to ``nini/task/<id>--sub/<sub>`` (same
   prefix, non-conflicting namespace) and the ledger records the real branch.
2. a worker worktree lives *inside* the task worktree directory, which makes the
   outer worktree show ``?? <sub_id>/``. Every status/add call here filters
   nested managed worktrees out, so the task worktree stays "clean" for the
   merge gate and snapshot code.

Every git call has a timeout, raises on failure (never silently swallows) and
never touches the user's main working tree except through
:meth:`WorktreeManager.apply_task_to_workspace` (which is gated by a clean-tree
check, a delivery lock and a verified-tree comparison).
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import inspect
import json
import os
import shutil
import subprocess
import time
import uuid
from collections.abc import Callable, Iterable, Mapping
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from .isolation import (
    BRANCH_PREFIX,
    safe_id,
    task_branch,
    task_worktree_path,
    worker_branch,
    worker_worktree_path,
)
from .models import iso_now, utc_now

try:  # pragma: no cover - fcntl is always present on macOS/Linux
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None  # type: ignore[assignment]

LEDGER_FILE = "worktrees.json"
LEDGER_VERSION = 1
DEFAULT_TIMEOUT_S = 60.0
DEFAULT_KEEP_HOURS = 24
DEFAULT_MAX_BYTES = 10 * 1024**3
#: identity used only when the repo has no git user configured (fresh tmp repos).
FALLBACK_AUTHOR_NAME = "Nini Agent"
FALLBACK_AUTHOR_EMAIL = "nini-agent@localhost"


# ---------------------------------------------------------------------------
# errors
# ---------------------------------------------------------------------------


class WorktreeError(RuntimeError):
    """Base class for worktree coordination failures."""


class WorktreeGitError(WorktreeError):
    """A ``git`` invocation exited non-zero (or timed out)."""

    def __init__(
        self,
        message: str,
        *,
        argv: list[str] | None = None,
        returncode: int | None = None,
        stderr: str = "",
    ) -> None:
        super().__init__(message)
        self.argv = list(argv or [])
        self.returncode = returncode
        self.stderr = stderr


class WorktreeDirtyError(WorktreeError):
    """A worktree had uncommitted changes where a clean tree was required."""

    def __init__(
        self,
        message: str,
        *,
        paths: list[str] | None = None,
        archive_path: str | None = None,
    ):
        super().__init__(message)
        self.paths = list(paths or [])
        self.archive_path = archive_path


class PatchScopeError(WorktreeError):
    """A worker patch touched paths outside ``allowed_paths``."""

    def __init__(self, message: str, *, paths: list[str] | None = None):
        super().__init__(message)
        self.paths = list(paths or [])


class MergeConflict(WorktreeError):
    """``git apply --3way`` conflicted (the tree was rolled back, evidence kept)."""

    def __init__(
        self,
        message: str,
        *,
        conflicts: list[str] | None = None,
        evidence_path: str | None = None,
        stderr: str = "",
    ) -> None:
        super().__init__(message)
        self.conflicts = list(conflicts or [])
        self.evidence_path = evidence_path
        self.stderr = stderr


class TreeMismatch(WorktreeError):
    """The tree / patch about to be delivered is not the verified one."""

    def __init__(self, message: str, *, expected: str | None = None, actual: str | None = None):
        super().__init__(message)
        self.expected = expected
        self.actual = actual


class WorkspaceDirty(WorktreeError):
    """The delivery target workspace has uncommitted changes."""

    def __init__(self, message: str, *, paths: list[str] | None = None):
        super().__init__(message)
        self.paths = list(paths or [])


# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _stable_worktree_id(path: str) -> str:
    return "wt_" + hashlib.sha1(path.encode("utf-8")).hexdigest()[:12]


def _as_now(value: Any) -> datetime:
    if value is None:
        return utc_now()
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=UTC)
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return datetime.fromtimestamp(float(value), tz=UTC)
    text = str(value).strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return utc_now()
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _parse_iso(value: Any) -> datetime | None:
    if not value:
        return None
    text = str(value).strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _dir_bytes(path: Path) -> int:
    total = 0
    if path.is_file():
        with contextlib.suppress(OSError):
            return path.stat().st_size
    for root, _dirs, files in os.walk(path):
        for name in files:
            with contextlib.suppress(OSError):
                total += (Path(root) / name).stat().st_size
    return total


def _parse_worktree_list(out: str) -> list[dict[str, Any]]:
    """``git worktree list --porcelain`` → one record per worktree (git's order)."""
    records: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    for line in out.splitlines():
        if not line.strip():
            if current is not None:
                records.append(current)
                current = None
            continue
        key, _, value = line.partition(" ")
        if key == "worktree":
            if current is not None:
                records.append(current)
            current = {"path": value.strip(), "head": "", "branch": "", "detached": False,
                       "bare": False, "locked": "", "prunable": ""}
            continue
        if current is None:
            continue
        if key == "HEAD":
            current["head"] = value.strip()
        elif key == "branch":
            ref = value.strip()
            current["branch"] = ref[len("refs/heads/"):] if ref.startswith("refs/heads/") else ref
        elif key == "detached":
            current["detached"] = True
        elif key == "bare":
            current["bare"] = True
        elif key == "locked":
            current["locked"] = value.strip()
        elif key == "prunable":
            current["prunable"] = value.strip()
    if current is not None:
        records.append(current)
    return records


# ---------------------------------------------------------------------------
# locking primitives
# ---------------------------------------------------------------------------


def _lock_file_acquire(path: Path, *, timeout: float = 30.0) -> int:
    """Acquire an exclusive ``flock`` on ``path``; returns the fd (``-1`` if no fcntl)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(path), os.O_RDWR | os.O_CREAT, 0o644)
    if fcntl is None:  # pragma: no cover - non-posix fallback
        return fd
    deadline = time.monotonic() + max(0.0, float(timeout))
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return fd
            except (BlockingIOError, InterruptedError):
                if time.monotonic() >= deadline:
                    raise WorktreeError(f"timed out acquiring lock {path}") from None
                time.sleep(0.02)
    except BaseException:
        with contextlib.suppress(OSError):
            os.close(fd)
        raise


def _lock_file_release(fd: int) -> None:
    if fd < 0:
        return
    if fcntl is not None:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)
    with contextlib.suppress(OSError):
        os.close(fd)


@contextlib.contextmanager
def _file_lock(path: Path, *, timeout: float = 30.0):
    fd = _lock_file_acquire(path, timeout=timeout)
    try:
        yield
    finally:
        _lock_file_release(fd)


# ---------------------------------------------------------------------------
# WorktreeManager
# ---------------------------------------------------------------------------


class WorktreeManager:
    """Owner of the worktree ledger + all git worktree mutations.

    ``home`` is the workstation home (``<home>/worktrees`` holds every managed
    worktree; ``<home>/worktrees.json`` is the single source of truth).
    """

    def __init__(self, home: str | Path, git_bin: str = "git", *, timeout_s: float = 60.0):
        self.home = Path(home).expanduser().resolve()
        self.git_bin = git_bin
        self.timeout_s = float(timeout_s)
        self._async_locks: dict[str, asyncio.Lock] = {}

    # -- paths / ledger -----------------------------------------------------

    @property
    def ledger_path(self) -> Path:
        return self.home / LEDGER_FILE

    @property
    def worktrees_root(self) -> Path:
        return self.home / "worktrees"

    @property
    def ledger_lock_path(self) -> Path:
        return self.home / "worktrees.json.lock"

    @property
    def delivery_locks_dir(self) -> Path:
        return self.home / "delivery-locks"

    def _task_lock_path(self, task_id: str) -> Path:
        return self.home / f"worktrees.lock.{safe_id(task_id, kind='task_id')}"

    def delivery_lock_path(self, repo_root: str | Path) -> Path:
        key = hashlib.sha256(str(Path(repo_root).expanduser().resolve()).encode("utf-8"))
        return self.delivery_locks_dir / f"{key.hexdigest()[:16]}.lock"

    def ledger_load(self) -> dict[str, dict[str, Any]]:
        """``{abs_path: record}``; missing/corrupt ledger is an empty dict."""
        try:
            raw = json.loads(self.ledger_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        items = raw.get("items") if isinstance(raw, dict) else None
        if not isinstance(items, dict):
            return {}
        return {str(key): dict(value) for key, value in items.items() if isinstance(value, dict)}

    def _write_ledger_unlocked(self, items: Mapping[str, Mapping[str, Any]]) -> None:
        payload = {
            "version": LEDGER_VERSION,
            "items": {str(k): dict(v) for k, v in items.items()},
        }
        body = json.dumps(payload, ensure_ascii=False, indent=1, sort_keys=True) + "\n"
        self.ledger_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.ledger_path.with_name(
            f"{self.ledger_path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
        )
        tmp.write_text(body, encoding="utf-8")
        os.replace(tmp, self.ledger_path)

    def ledger_save(self, items: Mapping[str, Mapping[str, Any]] | None = None) -> None:
        """Atomic ledger write (``os.replace``) with a short cross-process lock."""
        with _file_lock(self.ledger_lock_path, timeout=self.timeout_s):
            data = dict(items) if items is not None else self.ledger_load()
            self._write_ledger_unlocked(data)

    #: alias used by callers that speak of "writing the tree/ledger".
    write_tree = ledger_save

    def _mutate_ledger(self, mutate: Callable[[dict[str, dict[str, Any]]], Any]) -> Any:
        with _file_lock(self.ledger_lock_path, timeout=self.timeout_s):
            items = self.ledger_load()
            result = mutate(items)
            self._write_ledger_unlocked(items)
            return result

    def _update_ledger_entry(self, path_key: str, **fields: Any) -> dict[str, Any] | None:
        def _apply(items: dict[str, dict[str, Any]]) -> dict[str, Any] | None:
            record = items.get(path_key)
            if record is None:
                return None
            record.update(fields)
            return dict(record)

        return self._mutate_ledger(_apply)

    def records_for_task(self, task_id: str, *, role: str | None = None) -> list[dict[str, Any]]:
        out = []
        for record in self.ledger_load().values():
            if str(record.get("task_id") or "") != task_id:
                continue
            if role is not None and (record.get("role") or "task") != role:
                continue
            out.append(record)
        return out

    def find_task_worktree(self, task_id: str) -> dict[str, Any] | None:
        for record in self.records_for_task(task_id, role="task"):
            if (record.get("status") or "active") != "abandoned":
                return record
        records = self.records_for_task(task_id, role="task")
        return records[0] if records else None

    # -- low-level git ------------------------------------------------------

    def _git(
        self,
        args: list[str],
        cwd: str | Path,
        *,
        input_bytes: bytes | None = None,
        check: bool = True,
        timeout: float | None = None,
    ) -> tuple[int, bytes, bytes]:
        git = self.git_bin or shutil.which("git") or ""
        if not git or (shutil.which(git) is None and not Path(git).exists()):
            raise WorktreeError("git is not installed")
        try:
            proc = subprocess.run(  # noqa: S603 - fixed argv, no shell
                [git, "-C", str(cwd), *args],
                input=input_bytes,
                capture_output=True,
                timeout=float(timeout or self.timeout_s),
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise WorktreeGitError(
                f"git {' '.join(args[:2])} timed out after {timeout or self.timeout_s}s",
                argv=args,
            ) from exc
        if check and proc.returncode != 0:
            stderr = proc.stderr.decode("utf-8", errors="replace").strip()
            raise WorktreeGitError(
                f"git {' '.join(args[:2])} failed (exit {proc.returncode}): {stderr[:400]}",
                argv=args,
                returncode=proc.returncode,
                stderr=stderr,
            )
        return proc.returncode, proc.stdout, proc.stderr

    def _git_text(self, args: list[str], cwd: str | Path, **kwargs: Any) -> str:
        _code, out, _err = self._git(args, cwd, **kwargs)
        return out.decode("utf-8", errors="replace").strip()

    def _rev_parse(self, cwd: str | Path, ref: str) -> str:
        return self._git_text(["rev-parse", "--verify", "--quiet", ref], cwd)

    def _is_git_worktree(self, path: str | Path) -> bool:
        p = Path(path)
        if not p.is_dir():
            return False
        try:
            code, out, _ = self._git(["rev-parse", "--is-inside-work-tree"], p, check=False)
        except WorktreeError:
            return False
        return code == 0 and out.decode("utf-8", errors="replace").strip() == "true"

    def _current_branch(self, path: str | Path) -> str:
        try:
            code, out, _ = self._git(["symbolic-ref", "--short", "-q", "HEAD"], path, check=False)
        except WorktreeError:
            return ""
        return out.decode("utf-8", errors="replace").strip() if code == 0 else ""

    def _branch_exists(self, cwd: str | Path, branch: str) -> bool:
        code, out, _ = self._git(
            ["rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"], cwd, check=False
        )
        return code == 0 and bool(out.strip())

    def _validate_repo(self, repo_root: str | Path) -> Path:
        root = Path(repo_root).expanduser()
        if not root.exists():
            raise WorktreeError(f"repository path does not exist: {root}")
        if not root.is_dir():
            raise WorktreeError(f"repository path is not a directory: {root}")
        code, out, err = self._git(["rev-parse", "--is-inside-work-tree"], root, check=False)
        if code != 0 or out.decode("utf-8", errors="replace").strip() != "true":
            code_bare, bare_out, _ = self._git(
                ["rev-parse", "--is-bare-repository"], root, check=False
            )
            if code_bare == 0 and bare_out.decode("utf-8", errors="replace").strip() == "true":
                raise WorktreeError(
                    f"repository {root} is a bare repository (core.bare=true): no work tree to "
                    "create a worktree from"
                )
            detail = err.decode("utf-8", errors="replace").strip() or "not a git work tree"
            raise WorktreeError(f"{root} is not a git working tree: {detail}")
        top = self._git_text(["rev-parse", "--show-toplevel"], root)
        return Path(top).resolve()

    def _nested_rels(self, path: str | Path) -> list[str]:
        """Relative paths of managed worktrees nested *inside* ``path``."""
        root = Path(path).expanduser().resolve()
        rels: set[str] = set()
        for rec_path in self.ledger_load():
            try:
                rel = Path(rec_path).expanduser().resolve().relative_to(root)
            except (OSError, ValueError):
                continue
            if rel.parts:
                rels.add(rel.as_posix())
        return sorted(rels)

    def _exclude_specs(self, path: str | Path) -> list[str]:
        return [f":(exclude){rel}" for rel in self._nested_rels(path)]

    def _dirty_paths(self, path: str | Path) -> list[str]:
        """Uncommitted/untracked paths, ignoring nested managed worktrees."""
        p = Path(path)
        code, out, _ = self._git(["status", "--porcelain"], p, check=False)
        if code != 0:
            return []
        nested = self._nested_rels(p)
        dirty: list[str] = []
        for line in out.decode("utf-8", errors="replace").splitlines():
            if not line.strip():
                continue
            name = line[3:].strip() if len(line) > 3 else line.strip()
            if " -> " in name:
                name = name.split(" -> ", 1)[1].strip()
            name = name.strip('"')
            if any(name == rel or name.startswith(rel + "/") for rel in nested):
                continue
            dirty.append(name)
        return dirty

    # -- task / worker worktree creation ------------------------------------

    def _record_for_git(
        self,
        *,
        path: Path,
        task_id: str,
        role: str,
        repo_root: Path,
        branch: str,
        base_sha: str,
        head_sha: str,
        extra: Mapping[str, Any] | None = None,
        created_at: str | None = None,
    ) -> dict[str, Any]:
        stamp = iso_now()
        record: dict[str, Any] = {
            "path": str(path),
            "task_id": task_id,
            "role": role,
            "repo_root": str(repo_root),
            "branch": branch,
            "base_sha": base_sha,
            "head_sha": head_sha,
            "status": "active",
            "created_at": created_at or stamp,
            "last_used_at": stamp,
            "retained_until": None,
            "pinned": False,
            "managed": True,
        }
        if extra:
            record.update(dict(extra))
        return record

    def create_task_worktree(
        self, task_id: str, repo_root: str | Path, base_ref: str = "HEAD"
    ) -> dict[str, Any]:
        """Create (or idempotently reuse) the task integration worktree.

        ``git worktree add -b nini/task/<id> <home>/worktrees/<repo>/<id> <base_ref>``.
        An existing valid worktree on the task branch is reused (ledger record
        refreshed); a path that exists but is not a worktree or is on another
        branch raises :class:`WorktreeError`. Non-repo / bare repos raise a
        clear :class:`WorktreeError` — never a silent fallback to the shared cwd.
        """
        root = self._validate_repo(repo_root)
        path = task_worktree_path(self.home, root, task_id)
        branch = task_branch(task_id)
        task_id_text = str(task_id)

        with _file_lock(self._task_lock_path(task_id), timeout=self.timeout_s):
            items = self.ledger_load()
            existing = items.get(str(path))

            if path.exists():
                if not self._is_git_worktree(path):
                    raise WorktreeError(
                        f"worktree path already exists and is not a git worktree: {path}"
                    )
                current_branch = self._current_branch(path)
                if current_branch and current_branch != branch:
                    raise WorktreeError(
                        f"worktree path {path} is on branch {current_branch!r}, expected {branch!r}"
                    )
                base_sha = (existing or {}).get("base_sha")
                if not base_sha:
                    with contextlib.suppress(WorktreeGitError):
                        base_sha = self._git_text(["merge-base", "HEAD", base_ref], root)
                if not base_sha:
                    base_sha = self._rev_parse(root, base_ref)
                head_sha = self._rev_parse(path, "HEAD")
                record = self._record_for_git(
                    path=path,
                    task_id=task_id_text,
                    role="task",
                    repo_root=root,
                    branch=branch,
                    base_sha=base_sha,
                    head_sha=head_sha,
                    created_at=(existing or {}).get("created_at"),
                )
                record["reused"] = True
                items[str(path)] = record
                self.ledger_save(items)
                return dict(record)

            # Resolve the base commit first so a bad base_ref fails with a clear message.
            try:
                base_sha = self._rev_parse(root, base_ref or "HEAD")
            except WorktreeGitError as exc:
                raise WorktreeError(
                    f"cannot resolve base_ref {base_ref!r} in {root}: {exc}"
                ) from exc

            path.parent.mkdir(parents=True, exist_ok=True)
            # ``git worktree add`` refuses a pre-existing directory (even empty).
            if path.is_dir() and not any(path.iterdir()):
                path.rmdir()
            add_timeout = max(self.timeout_s, 120.0)
            if self._branch_exists(root, branch):
                self._git(["worktree", "add", str(path), branch], root, timeout=add_timeout)
            else:
                self._git(
                    ["worktree", "add", "-b", branch, str(path), base_ref or "HEAD"],
                    root,
                    timeout=add_timeout,
                )
            head_sha = self._rev_parse(path, "HEAD")
            record = self._record_for_git(
                path=path,
                task_id=task_id_text,
                role="task",
                repo_root=root,
                branch=branch,
                base_sha=base_sha,
                head_sha=head_sha,
            )
            record["reused"] = False
            items[str(path)] = record
            self.ledger_save(items)
            return dict(record)

    def create_worker_worktree(
        self,
        task_id: str,
        sub_id: str,
        repo_root: str | Path,
        *,
        base_ref: str | None = None,
    ) -> dict[str, Any]:
        """Create the nested worker worktree based on the task branch HEAD.

        Branch is ``nini/task/<task_id>/sub/<sub_id>`` when git allows it; when
        the task branch already occupies that ref namespace the branch falls
        back to ``nini/task/<task_id>--sub/<sub_id>`` (see module docstring).
        """
        root = self._validate_repo(repo_root)
        sub_safe = safe_id(sub_id, kind="sub_id")
        path = worker_worktree_path(self.home, root, task_id, sub_id)
        task_id_text = str(task_id)
        task_path = task_worktree_path(self.home, root, task_id)
        canonical = worker_branch(task_id, sub_id)
        fallback = f"{BRANCH_PREFIX}/{safe_id(task_id, kind='task_id')}--sub/{sub_safe}"

        with _file_lock(self._task_lock_path(task_id), timeout=self.timeout_s):
            items = self.ledger_load()
            existing = items.get(str(path))
            if path.exists():
                if not self._is_git_worktree(path):
                    raise WorktreeError(
                        f"worker worktree path exists and is not a git worktree: {path}"
                    )
                head_sha = self._rev_parse(path, "HEAD")
                branch = self._current_branch(path) or (existing or {}).get("branch") or canonical
                base_sha = (existing or {}).get("base_sha")
                if not base_sha:
                    code, out, _err = self._git(
                        ["merge-base", "HEAD", "HEAD~1"], path, check=False
                    )
                    base_sha = out.decode("utf-8", errors="replace").strip() if code == 0 else ""
                if not base_sha:
                    base_sha = head_sha
                record = self._record_for_git(
                    path=path,
                    task_id=task_id_text,
                    role="worker",
                    repo_root=root,
                    branch=branch,
                    base_sha=base_sha,
                    head_sha=head_sha,
                    extra={"sub_id": sub_safe, "parent_path": str(task_path)},
                    created_at=(existing or {}).get("created_at"),
                )
                record["reused"] = True
                items[str(path)] = record
                self.ledger_save(items)
                return dict(record)

            task_record = items.get(str(task_path)) or None
            if task_record is None:
                for record in items.values():
                    if record.get("task_id") == task_id_text and record.get("role") == "task":
                        task_record = record
                        break
            task_branch_name = task_branch(task_id)
            if task_record and (task_record.get("status") or "active") == "active":
                base = task_record.get("branch") or task_branch_name
            elif self._branch_exists(root, task_branch_name):
                base = task_branch_name
            else:
                base = base_ref or "HEAD"
            try:
                base_sha = self._rev_parse(root, base)
            except WorktreeGitError as exc:
                raise WorktreeError(
                    f"cannot resolve worker base {base!r} in {root}: {exc}"
                ) from exc

            path.parent.mkdir(parents=True, exist_ok=True)
            if path.is_dir() and not any(path.iterdir()):
                path.rmdir()
            add_timeout = max(self.timeout_s, 120.0)
            branch = canonical
            try:
                if self._branch_exists(root, canonical):
                    self._git(["worktree", "add", str(path), canonical], root, timeout=add_timeout)
                else:
                    self._git(
                        ["worktree", "add", "-b", canonical, str(path), base],
                        root,
                        timeout=add_timeout,
                    )
            except WorktreeGitError as exc:
                conflict = "cannot lock ref" in exc.stderr or "already exists" in exc.stderr
                if not conflict:
                    raise WorktreeError(
                        f"git worktree add failed for worker {task_id}/{sub_id}: {exc}"
                    ) from exc
                # git refs are files: nini/task/<id> blocks nini/task/<id>/sub/<sub>.
                branch = fallback
                if self._branch_exists(root, fallback):
                    self._git(["worktree", "add", str(path), fallback], root, timeout=add_timeout)
                else:
                    self._git(
                        ["worktree", "add", "-b", fallback, str(path), base],
                        root,
                        timeout=add_timeout,
                    )
            head_sha = self._rev_parse(path, "HEAD")
            record = self._record_for_git(
                path=path,
                task_id=task_id_text,
                role="worker",
                repo_root=root,
                branch=branch,
                base_sha=base_sha,
                head_sha=head_sha,
                extra={
                    "sub_id": sub_safe,
                    "parent_path": str(task_path),
                    "branch_fallback": branch != canonical,
                },
            )
            record["reused"] = False
            items[str(path)] = record
            self.ledger_save(items)
            return dict(record)

    # -- snapshots / commits ------------------------------------------------

    async def snapshot_tree(self, path: str | Path, base_ref: str | None = None) -> dict[str, Any]:
        """Snapshot a worktree (delegates to :func:`probes.snapshot_tree`)."""
        from . import probes  # local import keeps module import cheap

        return await asyncio.to_thread(probes.snapshot_tree, path, base_ref or "HEAD")

    def _ident_configured(self, path: str | Path) -> bool:
        for key in ("user.email", "user.name"):
            code, out, _ = self._git(["config", "--get", key], path, check=False)
            if code != 0 or not out.strip():
                return False
        return True

    def _commit_all_sync(self, path: str | Path, message: str) -> str:
        p = Path(path)
        excludes = self._exclude_specs(p)
        self._git(["add", "-A", "--", ".", *excludes], p, timeout=max(self.timeout_s, 120.0))
        code, _out, _err = self._git(["diff", "--cached", "--quiet"], p, check=False)
        if code == 0:
            return self._rev_parse(p, "HEAD")
        args = ["commit", "-m", message or "nini: task worktree checkpoint"]
        if not self._ident_configured(p):
            args = [
                "-c", f"user.name={FALLBACK_AUTHOR_NAME}",
                "-c", f"user.email={FALLBACK_AUTHOR_EMAIL}",
                *args,
            ]
        self._git(args, p, timeout=max(self.timeout_s, 120.0))
        sha = self._rev_parse(p, "HEAD")
        key = str(p.resolve())
        self._update_ledger_entry(key, head_sha=sha, last_used_at=iso_now())
        return sha

    async def commit_all(self, path: str | Path, message: str) -> str:
        """``git add -A`` (minus nested worktrees) + commit; no changes → HEAD."""
        return await asyncio.to_thread(self._commit_all_sync, path, message)

    # -- merge gate / worker patch -------------------------------------------

    def _archive_worker_changes(self, worker_path: Path, dirty: list[str]) -> str:
        archive_dir = self.home / "worktrees-artifacts"
        archive_dir.mkdir(parents=True, exist_ok=True)
        stamp = utc_now().strftime("%Y%m%dT%H%M%S")
        archive = archive_dir / f"worker-uncommitted-{worker_path.name}-{stamp}.patch"
        code, diff, _ = self._git(["diff", "--binary", "HEAD"], worker_path, check=False)
        text = diff.decode("utf-8", errors="replace") if code == 0 else ""
        text += "\n# uncommitted paths:\n" + "\n".join(dirty)
        archive.write_text(text, encoding="utf-8")
        return str(archive)

    def _write_conflict_evidence(self, patch: bytes, stderr: str) -> str:
        evidence_dir = self.home / "worktrees-artifacts"
        evidence_dir.mkdir(parents=True, exist_ok=True)
        stamp = utc_now().strftime("%Y%m%dT%H%M%S")
        stem = f"conflict-{_sha256_hex(patch)[:12]}-{stamp}"
        patch_path = evidence_dir / f"{stem}.patch"
        patch_path.write_bytes(patch)
        with contextlib.suppress(OSError):
            (evidence_dir / f"{stem}.stderr.txt").write_text(stderr, encoding="utf-8")
        return str(patch_path)

    def _prepare_worker_patch(
        self,
        worker_path: Path,
        base_sha: str | None,
        allowed_paths: Iterable[str] | None,
    ) -> dict[str, Any]:
        if not self._is_git_worktree(worker_path):
            raise WorktreeError(f"worker worktree is not a git work tree: {worker_path}")
        dirty = self._dirty_paths(worker_path)
        if dirty:
            archive = self._archive_worker_changes(worker_path, dirty)
            raise WorktreeDirtyError(
                f"worker worktree has uncommitted changes: {dirty[:5]} (archived to {archive})",
                paths=dirty,
                archive_path=archive,
            )
        worker_head = self._rev_parse(worker_path, "HEAD")
        base = base_sha
        if not base:
            key = str(worker_path.resolve())
            record = self.ledger_load().get(key) or {}
            base = record.get("base_sha") or worker_head
        try:
            base_sha_resolved = self._rev_parse(worker_path, base)
        except WorktreeGitError as exc:
            raise WorktreeError(f"cannot resolve worker base_sha {base!r}: {exc}") from exc
        code, patch, err = self._git(
            ["diff", "--binary", base_sha_resolved, worker_head],
            worker_path,
            check=False,
            timeout=max(self.timeout_s, 120.0),
        )
        if code != 0:
            raise WorktreeError(
                f"git diff {base_sha_resolved[:8]}..{worker_head[:8]} failed: "
                f"{err.decode('utf-8', errors='replace').strip()}"
            )
        changed = [
            line.strip()
            for line in self._git_text(
                ["diff", "--name-only", "--no-renames", base_sha_resolved, worker_head], worker_path
            ).splitlines()
            if line.strip()
        ]
        if allowed_paths:
            from .probes import glob_match

            patterns = [str(p) for p in allowed_paths if str(p).strip()]
            outside = [p for p in changed if not any(glob_match(p, pat) for pat in patterns)]
            if outside:
                raise PatchScopeError(
                    f"worker patch touches paths outside allowed_paths: {outside[:5]}",
                    paths=outside,
                )
        return {
            "patch": patch,
            "patch_sha256": _sha256_hex(patch),
            "changed_files": changed,
            "base_sha": base_sha_resolved,
            "worker_head": worker_head,
        }

    def _rollback_apply(self, path: Path, pre_head: str, paths: Iterable[str]) -> None:
        """Hard-reset a worktree back to ``pre_head`` and drop patch-added files."""
        self._git(["reset", "--hard", pre_head], path, check=False)
        for rel in paths:
            code, _out, _err = self._git(["cat-file", "-e", f"{pre_head}:{rel}"], path, check=False)
            if code != 0:
                target = path / rel
                with contextlib.suppress(OSError):
                    if target.is_symlink() or target.is_file():
                        target.unlink()

    def _apply_patch_and_commit(
        self, task_path: Path, prepared: dict[str, Any], commit_message: str | None
    ) -> dict[str, Any]:
        dirty = self._dirty_paths(task_path)
        if dirty:
            raise WorktreeDirtyError(
                f"task worktree has uncommitted changes: {dirty[:5]}", paths=dirty
            )
        pre_head = self._rev_parse(task_path, "HEAD")
        patch: bytes = prepared["patch"]
        changed: list[str] = prepared["changed_files"]
        if not patch.strip():
            return {
                "ok": True,
                "noop": True,
                "merged_sha": pre_head,
                "previous_sha": pre_head,
                "changed_files": [],
                "patch_sha256": prepared["patch_sha256"],
            }
        code, _out, err = self._git(
            ["apply", "--3way", "--index", "-"],
            task_path,
            input_bytes=patch,
            check=False,
            timeout=max(self.timeout_s, 120.0),
        )
        if code != 0:
            stderr = err.decode("utf-8", errors="replace").strip()
            self._rollback_apply(task_path, pre_head, changed)
            evidence = self._write_conflict_evidence(patch, stderr)
            raise MergeConflict(
                f"git apply --3way failed on {task_path}: {stderr[:300]} (evidence: {evidence})",
                conflicts=changed,
                evidence_path=evidence,
                stderr=stderr,
            )
        sha = self._commit_all_sync(task_path, commit_message or "nini: merge worker patch")
        return {
            "ok": True,
            "noop": False,
            "merged_sha": sha,
            "previous_sha": pre_head,
            "changed_files": changed,
            "patch_sha256": prepared["patch_sha256"],
        }

    @contextlib.asynccontextmanager
    async def task_write_lock(self, task_id: str):
        """Per-task merge mutex: in-process ``asyncio.Lock`` + cross-process flock."""
        lock = self._async_locks.setdefault(task_id, asyncio.Lock())
        async with lock:
            fd = await asyncio.to_thread(
                _lock_file_acquire, self._task_lock_path(task_id), timeout=self.timeout_s
            )
            try:
                yield
            finally:
                await asyncio.to_thread(_lock_file_release, fd)

    @contextlib.asynccontextmanager
    async def delivery_lock(self, repo_root: str | Path):
        """Workspace-level delivery mutex (serialises task deliveries per repo)."""
        fd = await asyncio.to_thread(
            _lock_file_acquire,
            self.delivery_lock_path(repo_root),
            timeout=max(self.timeout_s, 120.0),
        )
        try:
            yield
        finally:
            await asyncio.to_thread(_lock_file_release, fd)

    @staticmethod
    def _gate_passed(gate: Any) -> bool:
        if gate is None:
            return True
        if isinstance(gate, Mapping):
            return bool(gate.get("passed", True))
        if isinstance(gate, bool):
            return gate
        return bool(getattr(gate, "passed", True))

    async def apply_worker_patch(
        self,
        task_worktree: str | Path,
        worker_worktree: str | Path,
        *,
        base_sha: str,
        allowed_paths: Iterable[str] | None = None,
        commit_message: str | None = None,
        merge_gate: Callable[[str], Any] | None = None,
    ) -> dict[str, Any]:
        """Apply a worker patch onto the task integration worktree (serialised).

        1. reject uncommitted worker changes (the diff is archived to
           ``<home>/worktrees-artifacts/`` first);
        2. build ``git diff --binary <base_sha> <worker HEAD>`` and enforce
           ``allowed_paths`` when given;
        3. ``git apply --3way --index`` on the task worktree; on conflict roll
           back the attempted apply, keep the patch as evidence and raise
           :class:`MergeConflict`;
        4. commit onto the task branch, then run the optional ``merge_gate``
           callback with the new commit sha; a failing gate rolls the commit back.
        """
        task_path = Path(task_worktree).expanduser().resolve()
        worker_path = Path(worker_worktree).expanduser().resolve()
        task_id = self._task_id_for_path(task_path)
        async with self.task_write_lock(task_id):
            try:
                prepared = await asyncio.to_thread(
                    self._prepare_worker_patch, worker_path, base_sha, allowed_paths
                )
            except WorktreeDirtyError:
                raise
            applied = await asyncio.to_thread(
                self._apply_patch_and_commit, task_path, prepared, commit_message
            )
            result: dict[str, Any] = {
                "ok": True,
                "merged_sha": applied["merged_sha"],
                "previous_sha": applied["previous_sha"],
                "changed_files": applied["changed_files"],
                "patch_sha256": applied["patch_sha256"],
                "conflict": None,
                "noop": applied.get("noop", False),
                "gate": None,
            }
            if merge_gate is not None and not applied.get("noop", False):
                gate_result = merge_gate(applied["merged_sha"])
                if inspect.isawaitable(gate_result):
                    gate_result = await gate_result
                result["gate"] = gate_result
                if not self._gate_passed(gate_result):
                    await asyncio.to_thread(
                        self._rollback_apply,
                        task_path,
                        applied["previous_sha"],
                        prepared["changed_files"],
                    )
                    self._update_ledger_entry(
                        str(task_path), head_sha=applied["previous_sha"], last_used_at=iso_now()
                    )
                    return {
                        "ok": False,
                        "error": "merge_gate_failed",
                        "merged_sha": applied["previous_sha"],
                        "previous_sha": applied["previous_sha"],
                        "changed_files": [],
                        "patch_sha256": prepared["patch_sha256"],
                        "conflict": None,
                        "gate": gate_result,
                    }
            self._update_ledger_entry(
                str(task_path), head_sha=applied["merged_sha"], last_used_at=iso_now()
            )
            return result

    def _task_id_for_path(self, path: Path) -> str:
        record = self.ledger_load().get(str(path))
        if record and record.get("task_id"):
            return str(record["task_id"])
        for candidate in self.ledger_load().values():
            with contextlib.suppress(OSError, ValueError):
                if Path(str(candidate.get("path"))).resolve() == path:
                    return str(candidate.get("task_id") or path.name)
        return path.name

    # -- delivery into the user workspace ------------------------------------

    def _apply_task_to_workspace_sync(
        self,
        task_path: Path,
        target_path: Path,
        *,
        verified_tree_sha: str | None,
        verified_patch_sha256: str | None,
        dry_run: bool,
    ) -> dict[str, Any]:
        record = None
        for candidate in self.ledger_load().values():
            with contextlib.suppress(OSError, ValueError):
                if Path(str(candidate.get("path"))).resolve() == task_path:
                    record = candidate
                    break
        if record is None:
            raise WorktreeError(f"no worktree ledger record for {task_path}")
        base_sha = record.get("base_sha")
        if not base_sha:
            raise WorktreeError(f"worktree ledger record for {task_path} has no base_sha")

        dirty_source = self._dirty_paths(task_path)
        if dirty_source:
            raise TreeMismatch(
                f"task worktree has uncommitted changes after verification: {dirty_source[:5]}"
            )
        head_sha = self._rev_parse(task_path, "HEAD")
        tree_sha = self._rev_parse(task_path, "HEAD^{tree}")
        if verified_tree_sha and tree_sha != verified_tree_sha:
            raise TreeMismatch(
                f"verified_tree_sha mismatch: task branch tree is {tree_sha}, verified was "
                f"{verified_tree_sha}",
                expected=verified_tree_sha,
                actual=tree_sha,
            )
        code, patch, err = self._git(
            ["diff", "--binary", base_sha, head_sha],
            task_path,
            check=False,
            timeout=max(self.timeout_s, 120.0),
        )
        if code != 0:
            raise WorktreeError(
                f"cannot build delivery patch: {err.decode('utf-8', errors='replace').strip()}"
            )
        patch_sha = _sha256_hex(patch)
        if verified_patch_sha256 and patch_sha != verified_patch_sha256:
            raise TreeMismatch(
                f"verified_patch_sha256 mismatch: delivery patch is {patch_sha}, verified was "
                f"{verified_patch_sha256}",
                expected=verified_patch_sha256,
                actual=patch_sha,
            )
        changed = [
            line.strip()
            for line in self._git_text(
                ["diff", "--name-only", "--no-renames", base_sha, head_sha], task_path
            ).splitlines()
            if line.strip()
        ]

        if not self._is_git_worktree(target_path):
            raise WorktreeError(f"delivery target is not a git work tree: {target_path}")
        dirty_target = self._dirty_paths(target_path)
        if dirty_target:
            raise WorkspaceDirty(
                f"delivery target workspace is dirty: {dirty_target[:5]}", paths=dirty_target
            )
        target_head = self._rev_parse(target_path, "HEAD")
        anc_code, _out, _err = self._git(
            ["merge-base", "--is-ancestor", base_sha, target_head], target_path, check=False
        )
        if anc_code != 0:
            raise TreeMismatch(
                f"target HEAD {target_head[:12]} does not contain base {base_sha[:12]}",
                expected=base_sha,
                actual=target_head,
            )
        if dry_run:
            check_code, _out, check_err = self._git(
                ["apply", "--check", "--3way", "-"],
                target_path,
                input_bytes=patch,
                check=False,
                timeout=max(self.timeout_s, 120.0),
            )
            if check_code != 0:
                raise MergeConflict(
                    "dry-run git apply --check --3way failed: "
                    f"{check_err.decode('utf-8', errors='replace').strip()[:300]}",
                    conflicts=changed,
                    stderr=check_err.decode("utf-8", errors="replace"),
                )
            return {
                "ok": True,
                "dry_run": True,
                "applied_sha": head_sha,
                "files": changed,
                "patch_sha256": patch_sha,
                "tree_sha": tree_sha,
                "target_head": target_head,
                "target_tree": None,
            }

        apply_code, _out, apply_err = self._git(
            ["apply", "--3way", "--index", "-"],
            target_path,
            input_bytes=patch,
            check=False,
            timeout=max(self.timeout_s, 120.0),
        )
        if apply_code != 0:
            stderr = apply_err.decode("utf-8", errors="replace").strip()
            self._rollback_apply(target_path, target_head, changed)
            evidence = self._write_conflict_evidence(patch, stderr)
            raise MergeConflict(
                f"git apply --3way failed on target {target_path}: {stderr[:300]} "
                f"(evidence: {evidence})",
                conflicts=changed,
                evidence_path=evidence,
                stderr=stderr,
            )
        target_tree = self._git_text(["write-tree"], target_path).strip()
        if target_head == base_sha and verified_tree_sha and target_tree != verified_tree_sha:
            self._rollback_apply(target_path, target_head, changed)
            raise TreeMismatch(
                f"delivered tree {target_tree} does not match verified_tree_sha "
                f"{verified_tree_sha}",
                expected=verified_tree_sha,
                actual=target_tree,
            )
        return {
            "ok": True,
            "dry_run": False,
            "applied_sha": head_sha,
            "files": changed,
            "patch_sha256": patch_sha,
            "tree_sha": tree_sha,
            "target_head": target_head,
            "target_tree": target_tree,
            "tree_matches_verified": bool(
                verified_tree_sha and target_tree == verified_tree_sha
            ),
        }

    async def apply_task_to_workspace(
        self,
        task_worktree: str | Path,
        target_root: str | Path,
        *,
        verified_tree_sha: str | None,
        verified_patch_sha256: str | None,
        dry_run: bool = False,
    ) -> dict[str, Any]:
        """Apply the verified task-branch patch to the user workspace.

        Holds the workspace-level delivery lock, refuses a dirty target
        (:class:`WorkspaceDirty`), refuses a tree/patch that differs from the
        verified snapshot (:class:`TreeMismatch`) and refuses a conflicting
        apply (:class:`MergeConflict`, target rolled back). It never overwrites
        uncommitted user changes and never pushes/commits on the user's branch.
        """
        task_path = Path(task_worktree).expanduser().resolve()
        target_path = Path(target_root).expanduser().resolve()
        record = next(
            (
                rec
                for rec in self.ledger_load().values()
                if _same_path(rec.get("path"), task_path)
            ),
            None,
        )
        repo_root = Path(str((record or {}).get("repo_root") or target_path))
        async with self.delivery_lock(repo_root):
            return await asyncio.to_thread(
                self._apply_task_to_workspace_sync,
                task_path,
                target_path,
                verified_tree_sha=verified_tree_sha,
                verified_patch_sha256=verified_patch_sha256,
                dry_run=dry_run,
            )

    # -- projection / status -------------------------------------------------

    async def reconcile_projection(
        self, store: Any, task_id: str | None = None
    ) -> dict[str, Any]:
        """Rebuild the read-only ``task_worktrees`` projection from ledger + git."""
        items = self.ledger_load()
        by_task: dict[str, list[dict[str, Any]]] = {}
        for record in items.values():
            tid = str(record.get("task_id") or "")
            if not tid:
                continue
            if task_id is not None and tid != task_id:
                continue
            by_task.setdefault(tid, []).append(record)
        if task_id is not None and task_id not in by_task:
            by_task[task_id] = []
        total = 0
        for tid, records in by_task.items():
            rows: list[dict[str, Any]] = []
            for record in records:
                path_text = str(record.get("path") or "")
                head_sha = record.get("head_sha")
                if path_text and Path(path_text).is_dir():
                    with contextlib.suppress(WorktreeError):
                        head_sha = self._rev_parse(path_text, "HEAD")
                rows.append(
                    {
                        "id": _stable_worktree_id(path_text),
                        "task_id": tid,
                        "session_id": record.get("session_id"),
                        "role": record.get("role") or "task",
                        "repo_root": record.get("repo_root"),
                        "path": path_text,
                        "branch": record.get("branch"),
                        "base_sha": record.get("base_sha"),
                        "head_sha": head_sha,
                        "status": record.get("status") or "active",
                        "retained_until": record.get("retained_until"),
                        "created_at": record.get("created_at"),
                        "last_used_at": record.get("last_used_at"),
                    }
                )
            try:
                await store.set_worktree_projection(tid, rows)
            except LookupError:
                continue  # the task row no longer exists (ledger kept for audit)
            total += len(rows)
        return {"tasks": len(by_task), "records": total}

    def list_git_worktrees(self, repo_root: str | Path) -> list[dict[str, Any]]:
        """``git worktree list --porcelain`` for ``repo_root`` (empty on failure)."""
        code, out, _ = self._git(["worktree", "list", "--porcelain"], repo_root, check=False)
        if code != 0:
            return []
        return _parse_worktree_list(out.decode("utf-8", errors="replace"))

    def mark_merged(self, path: str | Path, head_sha: str | None = None) -> dict[str, Any] | None:
        key = str(Path(path).expanduser().resolve())
        fields: dict[str, Any] = {"status": "merged", "last_used_at": iso_now()}
        if head_sha:
            fields["head_sha"] = head_sha
        return self._update_ledger_entry(key, **fields)

    # -- discard / cleanup ----------------------------------------------------

    async def discard(self, record: Mapping[str, Any] | str, reason: str = "") -> dict[str, Any]:
        """Mark a worktree abandoned and remove its directory + branch."""
        if isinstance(record, Mapping):
            key = str(Path(str(record.get("path") or "")).expanduser().resolve())
        else:
            key = str(Path(str(record)).expanduser().resolve())
        return await asyncio.to_thread(self._discard_sync, key, reason)

    def _discard_sync(self, key: str, reason: str) -> dict[str, Any]:
        with _file_lock(self.ledger_lock_path, timeout=self.timeout_s):
            items = self.ledger_load()
            entry = dict(items.get(key) or {"path": key})
            repo_root = entry.get("repo_root")
            branch = entry.get("branch")
            if Path(key).is_dir() and repo_root and Path(str(repo_root)).is_dir():
                code, _out, err = self._git(
                    ["worktree", "remove", "--force", key], str(repo_root), check=False
                )
                if code != 0:
                    detail = err.decode("utf-8", errors="replace").strip()[:200]
                    # fall back to a plain delete only inside the managed root
                    if _is_under(Path(key), self.worktrees_root):
                        shutil.rmtree(key, ignore_errors=True)
                    else:
                        raise WorktreeError(f"git worktree remove failed for {key}: {detail}")
            elif Path(key).is_dir() and _is_under(Path(key), self.worktrees_root):
                shutil.rmtree(key, ignore_errors=True)
            if branch and repo_root and Path(str(repo_root)).is_dir():
                self._git(["branch", "-D", str(branch)], str(repo_root), check=False)
            entry["path"] = key
            entry["status"] = "abandoned"
            entry["discard_reason"] = reason or ""
            entry["last_used_at"] = iso_now()
            entry["role"] = entry.get("role") or "task"
            entry.setdefault("managed", True)
            items[key] = entry
            self._write_ledger_unlocked(items)
            return dict(entry)

    async def cleanup(
        self,
        task_id: str | None = None,
        *,
        active_sessions: Iterable[str] = (),
        active_paths: Iterable[str] = (),
        now: Any = None,
        keep_hours: float = DEFAULT_KEEP_HOURS,
        max_bytes: int = DEFAULT_MAX_BYTES,
    ) -> dict[str, Any]:
        """Remove managed worktrees that are finished or past retention.

        Only ledger-owned directories under ``<home>/worktrees`` are ever
        deleted; pinned entries, entries referenced by ``active_sessions`` /
        ``active_paths``, and the process cwd are protected. Unknown directories
        are registered as orphans (``managed=False``) and never deleted.
        After the retention pass, the global quota is enforced oldest-first.
        """
        return await asyncio.to_thread(
            self._cleanup_sync,
            task_id,
            tuple(str(s) for s in active_sessions),
            tuple(str(p) for p in active_paths),
            now,
            float(keep_hours),
            int(max_bytes),
        )

    async def gc(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
        """Alias of :meth:`cleanup` (periodic GC entry point)."""
        return await self.cleanup(*args, **kwargs)

    def _cleanup_sync(
        self,
        task_id: str | None,
        active_sessions: tuple[str, ...],
        active_paths: tuple[str, ...],
        now: Any,
        keep_hours: float,
        max_bytes: int,
    ) -> dict[str, Any]:
        now_dt = _as_now(now)
        resolved_active = tuple(
            str(Path(p).expanduser().resolve()) for p in active_paths if str(p).strip()
        )
        try:
            cwd = str(Path.cwd().resolve())
        except OSError:  # pragma: no cover
            cwd = ""
        removed: list[str] = []
        skipped: list[dict[str, Any]] = []
        bytes_freed = 0

        with _file_lock(self.ledger_lock_path, timeout=self.timeout_s):
            items = self.ledger_load()

            def _protected(key: str, rec: Mapping[str, Any]) -> str | None:
                if rec.get("pinned"):
                    return "pinned"
                if not rec.get("managed", True):
                    return "unmanaged"
                if str(rec.get("session_id") or "") in active_sessions:
                    return "active_session"
                if str(rec.get("task_id") or "") in active_sessions:
                    return "active_session"
                if key in resolved_active:
                    return "active_path"
                if cwd and (cwd == key or cwd.startswith(key + os.sep)):
                    return "cwd"
                return None

            def _eligible(key: str, rec: Mapping[str, Any]) -> bool:
                status = str(rec.get("status") or "active")
                if status in {"merged", "abandoned", "stale"}:
                    return True
                retained = _parse_iso(rec.get("retained_until"))
                if retained is not None and retained <= now_dt:
                    return True
                stamp = _parse_iso(rec.get("last_used_at") or rec.get("created_at"))
                if stamp is not None and (now_dt - stamp) > timedelta(hours=keep_hours):
                    return True
                return False

            def _remove_record(key: str, rec: dict[str, Any]) -> bool:
                nonlocal bytes_freed
                path = Path(key)
                if not _is_under(path, self.worktrees_root):
                    skipped.append({"path": key, "reason": "outside_managed_root"})
                    return False
                size = _dir_bytes(path) if path.exists() else 0
                repo_root = rec.get("repo_root")
                if path.exists():
                    if repo_root and Path(str(repo_root)).is_dir():
                        code, _out, _err = self._git(
                            ["worktree", "remove", "--force", key], str(repo_root), check=False
                        )
                        if code != 0 and path.exists():
                            # repo itself may be gone; only delete inside managed root
                            if Path(str(repo_root)).is_dir():
                                skipped.append(
                                    {"path": key, "reason": "remove_failed"}
                                )
                                return False
                            shutil.rmtree(path, ignore_errors=True)
                    else:
                        shutil.rmtree(path, ignore_errors=True)
                branch = rec.get("branch")
                if branch and repo_root and Path(str(repo_root)).is_dir():
                    self._git(["branch", "-D", str(branch)], str(repo_root), check=False)
                bytes_freed += size
                removed.append(key)
                items.pop(key, None)
                return True

            # deepest paths first so nested worker worktrees go before their task dir
            ordered = sorted(items.items(), key=lambda kv: kv[0].count(os.sep), reverse=True)
            for key, rec in ordered:
                if task_id is not None and str(rec.get("task_id") or "") != task_id:
                    continue
                if str(rec.get("task_id") or "") == "" and rec.get("orphan"):
                    continue  # unknown dirs are only registered, never deleted
                path = Path(key)
                if not path.exists():
                    items.pop(key, None)
                    skipped.append({"path": key, "reason": "missing_path"})
                    continue
                reason = _protected(key, rec)
                if reason is not None:
                    skipped.append({"path": key, "reason": reason})
                    continue
                if not _eligible(key, rec):
                    skipped.append({"path": key, "reason": "not_eligible"})
                    continue
                _remove_record(key, rec)

            # global quota: evict oldest eligible managed worktrees until under budget
            def _remaining() -> list[tuple[str, dict[str, Any], int]]:
                rows = []
                for key, rec in items.items():
                    if not rec.get("managed", True) or rec.get("orphan"):
                        continue
                    if task_id is not None and str(rec.get("task_id") or "") != task_id:
                        continue
                    path = Path(key)
                    if not path.exists():
                        continue
                    rows.append((key, rec, _dir_bytes(path)))
                return rows

            rows = _remaining()
            total = sum(size for _key, _rec, size in rows)
            if max_bytes > 0 and total > max_bytes:
                rows.sort(
                    key=lambda row: str(
                        row[1].get("last_used_at") or row[1].get("created_at") or ""
                    )
                )
                for key, rec, size in rows:
                    if total <= max_bytes:
                        break
                    reason = _protected(key, rec)
                    if reason is not None:
                        skipped.append({"path": key, "reason": f"quota:{reason}"})
                        continue
                    if _remove_record(key, rec):
                        total -= size

            # orphan scan: directories under <home>/worktrees not in the ledger
            orphan_dirs: list[str] = []
            root = self.worktrees_root
            if root.is_dir():
                for dirpath, dirnames, _files in os.walk(root):
                    dirnames[:] = [name for name in dirnames if not name.startswith(".git")]
                    current = Path(dirpath)
                    if current == root:
                        continue
                    try:
                        prefix = os.listdir(current)
                    except OSError:
                        continue
                    if ".git" not in prefix:
                        continue
                    key = str(current.resolve())
                    if key in items:
                        continue
                    orphan_dirs.append(key)
                    items[key] = {
                        "path": key,
                        "task_id": "",
                        "role": "task",
                        "repo_root": None,
                        "branch": "",
                        "base_sha": None,
                        "head_sha": None,
                        "status": "stale",
                        "created_at": iso_now(),
                        "last_used_at": iso_now(),
                        "retained_until": None,
                        "pinned": False,
                        "managed": False,
                        "orphan": True,
                    }
            self._write_ledger_unlocked(items)

        kept_bytes = sum(_dir_bytes(Path(key)) for key in items if Path(key).exists())
        return {
            "removed": removed,
            "skipped": skipped,
            "bytes_freed": int(bytes_freed),
            "orphan_dirs": orphan_dirs,
            "kept": len(items),
            "remaining_bytes": int(kept_bytes),
        }


def _same_path(a: Any, b: Path) -> bool:
    if not a:
        return False
    try:
        return Path(str(a)).expanduser().resolve() == b
    except (OSError, ValueError):
        return False


def _is_under(path: Path, root: Path) -> bool:
    try:
        return path == root or root in path.parents
    except (OSError, ValueError):
        return False


__all__ = [
    "DEFAULT_KEEP_HOURS",
    "DEFAULT_MAX_BYTES",
    "DEFAULT_TIMEOUT_S",
    "LEDGER_FILE",
    "LEDGER_VERSION",
    "MergeConflict",
    "PatchScopeError",
    "TreeMismatch",
    "WorkspaceDirty",
    "WorktreeDirtyError",
    "WorktreeError",
    "WorktreeGitError",
    "WorktreeManager",
]
