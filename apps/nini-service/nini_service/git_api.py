"""Read-only git facts for the client's git panel.

The panel is **lazy**: nothing here runs until a client asks, so a daemon whose
workspace is not a repository never pays for a `git` call. Every route is
read-only (`status`/`branch`/`diff`), loopback-or-paired like the rest of the
API, and validated against the writable root set so a client cannot ask the
daemon to inspect someone else's tree.

`GET /api/git/status` answers everything the floating panel needs in one shot:

    {
      "is_git": true, "is_root": true, "root": "/abs/repo",
      "branch": "main", "detached": false, "sha": "abc1234",
      "upstream": "origin/main", "ahead": 2, "behind": 0,
      "has_remote": true,
      "changes": [{"path": "apps/web/x.ts", "index": "M", "worktree": " ",
                   "status": "modified", "staged": false, "untracked": false,
                   "rename_from": null}],
      "branches": [{"name": "main", "current": true, "upstream": "origin/main",
                    "ahead": 2, "behind": 0, "sha": "abc1234"}],
      "ahead_commits": [{"sha": "abc1234", "subject": "…"}],
      "behind_commits": [{"sha": "def5678", "subject": "…"}]
    }

A path that is not a repository answers `is_git: false` (200, not an error): the
panel's job is to say "这里不是 git 仓库", not to look broken.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from nini_service.errors import ApiError, unprocessable

router = APIRouter(prefix="/api/git")

#: `git` on a cold cache is fast, but a huge monorepo can take a moment; the
#: panel is interactive, so a hang is worse than a "could not read" line.
STATUS_TIMEOUT = 10.0
#: A fetch talks to the network; still bounded so the panel never hangs.
FETCH_TIMEOUT = 20.0
BRANCH_TIMEOUT = 6.0
LOG_TIMEOUT = 6.0
#: One page of branches/commits is plenty for a floating panel.
MAX_BRANCHES = 200
MAX_COMMITS = 20

_STATUS_WORDS = {
    "M": "modified",
    "T": "typechange",
    "A": "added",
    "D": "deleted",
    "R": "renamed",
    "C": "copied",
    "U": "conflict",
    "?": "untracked",
    "!": "ignored",
}


def _git() -> str | None:
    return shutil.which("git")


def _run(argv: list[str], *, timeout: float, cwd: Path) -> tuple[int, str, str]:
    proc = subprocess.run(  # noqa: S603 - fixed argv, no shell
        argv,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
        cwd=str(cwd),
    )
    return proc.returncode, proc.stdout, proc.stderr


async def _root(request: Request, root: str | None, session: str | None) -> Path:
    """The directory the panel was opened for.

    The panel belongs to a **session**, so `session` is the primary spelling: the
    daemon already trusts that row's `cwd` (it was validated when the session was
    created or moved), and a project that was later unregistered must not make
    the panel disappear. `root` remains as the fallback for a client that has no
    session open; it stays restricted to workspace ∪ registered roots. Neither
    spelling omitted means the daemon's own workspace.
    """
    raw = (root or "").strip()
    if session:
        runtime = getattr(request.app.state, "runtime", None)
        getter = getattr(runtime, "get_session", None)
        if not callable(getter):
            raise ApiError(501, "sessions_unsupported", "this daemon cannot look up sessions")
        try:
            row = await getter(session)
        except (LookupError, KeyError):
            raise ApiError(404, "session_not_found", f"unknown session {session!r}") from None
        cwd = getattr(row, "cwd", None)
        if cwd is None and isinstance(row, dict):
            cwd = row.get("cwd")
        if not isinstance(cwd, str) or not cwd.strip():
            raise unprocessable("session has no cwd")
        resolved = Path(cwd).expanduser().resolve()
        if not resolved.is_dir():
            raise unprocessable(f"{str(resolved)!r} is not a directory")
        return resolved
    if not raw:
        raw = str(request.app.state.settings.workspace)
    try:
        resolved = await request.app.state.workspaces.resolve(raw)
    except Exception as exc:  # noqa: BLE001 - RootNotAllowed carries its own code
        code = getattr(exc, "code", None) or "root_not_allowed"
        raise ApiError(422, code, str(exc)) from None
    if not resolved.is_dir():
        raise unprocessable(f"{str(resolved)!r} is not a directory")
    return resolved


def _repo_root(git: str, start: Path) -> Path | None:
    code, out, _ = _run([git, "rev-parse", "--show-toplevel"], timeout=STATUS_TIMEOUT, cwd=start)
    if code != 0:
        return None
    top = out.strip()
    return Path(top) if top else None


def _describe(git: str, root: Path) -> dict[str, Any]:
    """Branch / upstream / ahead-behind, all from one `status --branch` call."""
    info: dict[str, Any] = {
        "branch": "",
        "detached": False,
        "sha": "",
        "upstream": "",
        "ahead": 0,
        "behind": 0,
        "has_remote": False,
    }
    code, out, _ = _run(
        [git, "status", "--porcelain=v2", "--branch", "--untracked-files=no"],
        timeout=STATUS_TIMEOUT,
        cwd=root,
    )
    if code != 0:
        return info
    for line in out.splitlines():
        if line.startswith("# branch.oid "):
            sha = line[len("# branch.oid ") :].strip()
            info["sha"] = "" if sha == "(initial)" else sha[:8]
        elif line.startswith("# branch.head "):
            head = line[len("# branch.head ") :].strip()
            info["detached"] = head == "(detached)"
            info["branch"] = "" if head == "(detached)" else head
        elif line.startswith("# branch.upstream "):
            info["upstream"] = line[len("# branch.upstream ") :].strip()
            info["has_remote"] = True
        elif line.startswith("# branch.ab "):
            parts = line[len("# branch.ab ") :].split()
            for part in parts:
                if part.startswith("+"):
                    info["ahead"] = int(part[1:] or 0)
                elif part.startswith("-"):
                    info["behind"] = int(part[1:] or 0)
    if not info["sha"]:
        code, out, _ = _run([git, "rev-parse", "--short", "HEAD"], timeout=STATUS_TIMEOUT, cwd=root)
        if code == 0:
            info["sha"] = out.strip()
    return info


def _changes(git: str, root: Path) -> list[dict[str, Any]]:
    """Working-tree changes, staged and unstaged, one row per path.

    `--porcelain=v1 -z` keeps renames as a pair and names as raw bytes-as-text,
    so a path with spaces or non-ASCII survives without quoting games.
    """
    code, out, _ = _run(
        [git, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
        timeout=STATUS_TIMEOUT,
        cwd=root,
    )
    if code != 0:
        return []
    entries = out.split("\0")
    changes: list[dict[str, Any]] = []
    index = 0
    while index < len(entries):
        raw = entries[index]
        index += 1
        if not raw:
            continue
        status = raw[:2]
        path = raw[3:]
        rename_from = None
        if status[0] in "RC" or status[1] in "RC":
            # The next NUL-separated token is the original path.
            if index < len(entries):
                rename_from = entries[index]
                index += 1
        code_index, code_worktree = status[0], status[1]
        untracked = status == "??"
        if untracked:
            word = "untracked"
        elif "U" in status or status in {"AA", "DD"}:
            word = "conflict"
        else:
            word = _STATUS_WORDS.get(
                (code_worktree if code_worktree != " " else code_index), "modified"
            )
        changes.append(
            {
                "path": path,
                "index": "" if code_index == " " else code_index,
                "worktree": "" if code_worktree == " " else code_worktree,
                "status": word,
                "staged": code_index not in {" ", "?"},
                "untracked": untracked,
                "rename_from": rename_from,
            }
        )
    changes.sort(key=lambda item: item["path"].lower())
    return changes


def _branches(git: str, root: Path) -> list[dict[str, Any]]:
    """Local branches (newest first by committerdate) with their upstream state."""
    code, out, _ = _run(
        [
            git,
            "for-each-ref",
            "--sort=-committerdate",
            f"--count={MAX_BRANCHES}",
            "--format=%(refname:short)%09%(objectname:short)%09%(upstream:short)"
            "%09%(upstream:track,nobracket)",
            "refs/heads",
        ],
        timeout=BRANCH_TIMEOUT,
        cwd=root,
    )
    if code != 0:
        return []
    current = ""
    code, out_current, _ = _run([git, "branch", "--show-current"], timeout=BRANCH_TIMEOUT, cwd=root)
    if code == 0:
        current = out_current.strip()
    rows: list[dict[str, Any]] = []
    for line in out.splitlines():
        parts = line.split("\t")
        while len(parts) < 4:
            parts.append("")
        name, sha, upstream, track = parts[0], parts[1], parts[2], parts[3]
        ahead = behind = 0
        for token in track.replace("ahead ", "+").replace("behind ", "-").split(","):
            token = token.strip()
            if token.startswith("+"):
                ahead = int(token[1:] or 0)
            elif token.startswith("-"):
                behind = int(token[1:] or 0)
        rows.append(
            {
                "name": name,
                "sha": sha,
                "upstream": upstream,
                "ahead": ahead,
                "behind": behind,
                "current": name == current,
            }
        )
    return rows


def _commits(git: str, root: Path, rev_range: str) -> list[dict[str, str]]:
    code, out, _ = _run(
        [git, "log", f"--max-count={MAX_COMMITS}", "--format=%h%x09%s", rev_range, "--"],
        timeout=LOG_TIMEOUT,
        cwd=root,
    )
    if code != 0:
        return []
    rows = []
    for line in out.splitlines():
        sha, _, subject = line.partition("\t")
        rows.append({"sha": sha, "subject": subject})
    return rows


@router.get("/status")
async def git_status(
    request: Request, root: str | None = None, session: str | None = None
) -> dict[str, Any]:
    """Everything the git panel shows, in one read. Never caches, never writes."""
    directory = await _root(request, root, session)
    git = _git()
    payload: dict[str, Any] = {
        "is_git": False,
        "is_root": False,
        "root": str(directory),
        "branch": "",
        "detached": False,
        "sha": "",
        "upstream": "",
        "ahead": 0,
        "behind": 0,
        "has_remote": False,
        "changes": [],
        "branches": [],
        "ahead_commits": [],
        "behind_commits": [],
    }
    if git is None:
        payload["error"] = "git_not_installed"
        return payload
    top = _repo_root(git, directory)
    if top is None:
        return payload
    payload["is_git"] = True
    payload["is_root"] = top == directory
    payload["root"] = str(top)
    payload.update(_describe(git, top))
    payload["changes"] = _changes(git, top)
    payload["branches"] = _branches(git, top)
    if payload["upstream"]:
        payload["ahead_commits"] = _commits(git, top, f"{payload['upstream']}..HEAD")
        payload["behind_commits"] = _commits(git, top, f"HEAD..{payload['upstream']}")
    return payload


@router.get("/probe")
async def git_probe(
    request: Request, root: str | None = None, session: str | None = None
) -> dict[str, Any]:
    """The cheap existence check the UI makes before offering a git panel.

    Costs one ``rev-parse --show-toplevel`` plus (only inside a repository) one
    ``symbolic-ref``; it never lists changes, branches or commits. A directory
    that is not the repository *root* answers ``is_root: false`` — a subdirectory
    of a repo, or a plain folder, simply has no panel.
    """
    directory = await _root(request, root, session)
    payload: dict[str, Any] = {
        "is_git": False,
        "is_root": False,
        "root": str(directory),
        "branch": "",
        "sha": "",
    }
    git = _git()
    if git is None:
        return payload
    top = _repo_root(git, directory)
    if top is None:
        return payload
    payload["is_git"] = True
    payload["root"] = str(top)
    payload["is_root"] = top == directory
    if not payload["is_root"]:
        return payload
    code, out, _ = _run(
        [git, "symbolic-ref", "--short", "-q", "HEAD"], timeout=BRANCH_TIMEOUT, cwd=top
    )
    if code == 0:
        payload["branch"] = out.strip()
    code, out, _ = _run([git, "rev-parse", "--short", "HEAD"], timeout=STATUS_TIMEOUT, cwd=top)
    if code == 0:
        payload["sha"] = out.strip()
    return payload


# --------------------------------------------------------------- operations
#
# Everything below **writes** to the repository. Each accepts only paths inside
# the repository root (`..`/absolute paths are refused), never takes a shell, and
# reports git's own stderr instead of a generic failure, so the panel can show
# what actually went wrong (dirty tree, detached HEAD, …).


def _relative_paths(root: Path, paths: Any) -> list[str]:
    if not isinstance(paths, list) or not paths:
        raise unprocessable("paths: at least one repository-relative path is required")
    clean: list[str] = []
    for raw in paths:
        text = raw if isinstance(raw, str) else ""
        text = text.strip()
        if not text:
            continue
        candidate = Path(text)
        if candidate.is_absolute() or ".." in candidate.parts:
            raise unprocessable(f"path {text!r} must be inside the repository")
        clean.append(text)
    if not clean:
        raise unprocessable("paths: at least one repository-relative path is required")
    return clean


def _git_write(git: str, root: Path, argv: list[str]) -> dict[str, Any]:
    code, out, err = _run([git, *argv], timeout=STATUS_TIMEOUT, cwd=root)
    if code != 0:
        raise ApiError(422, "git_failed", (err or out or "git failed").strip())
    return {"ok": True, "output": (out or err).strip()}


class GitPathsIn(BaseModel):
    paths: list[str]


class GitBranchIn(BaseModel):
    branch: str = Field(min_length=1)


class GitNewBranchIn(BaseModel):
    name: str = Field(min_length=1)
    checkout: bool = True


class GitDiscardIn(BaseModel):
    paths: list[str]
    untracked: bool = False


@router.post("/fetch")
async def git_fetch(
    request: Request, root: str | None = None, session: str | None = None
) -> dict[str, Any]:
    """更新远端跟踪分支（`git fetch --prune`），让 ahead/behind 反映真实远端。

    `git status` 只读本地引用；不 fetch 的话「远程领先/落后」停留在上一次抓取的
    状态。面板打开时按仓库节流自动调一次，也允许手动触发。
    """
    directory = await _root(request, root, session)
    git = _git() or ""
    top = _repo_root(git, directory)
    if top is None:
        raise ApiError(422, "not_a_repository", f"{directory} is not inside a git repository")
    code, out, err = _run([git, "fetch", "--prune", "--quiet"], timeout=FETCH_TIMEOUT, cwd=top)
    if code != 0:
        raise ApiError(422, "git_failed", (err or out or "git fetch failed").strip())
    return {"ok": True, "root": str(top), "output": (out or err).strip()}


@router.get("/diff")
async def git_diff(
    request: Request,
    root: str | None = None,
    session: str | None = None,
    path: str = "",
    staged: bool = False,
    untracked: bool = False,
) -> dict[str, Any]:
    """One file's unified diff (working tree or index), for the panel's preview."""
    directory = await _root(request, root, session)
    git = _git()
    if git is None:
        raise ApiError(501, "git_not_installed", "git is not available on this machine")
    top = _repo_root(git, directory)
    if top is None:
        raise ApiError(422, "not_a_repository", f"{directory} is not inside a git repository")
    target = path.strip()
    if not target:
        raise unprocessable("path: a file is required")
    if Path(target).is_absolute() or ".." in Path(target).parts:
        raise unprocessable(f"path {target!r} must be inside the repository")
    if untracked:
        # `git diff` has nothing to compare for a new file; --no-index prints the
        # whole file as an addition and exits 1 (which is not a failure here).
        code, out, _ = _run(
            [git, "diff", "--no-index", "--no-color", "--", "/dev/null", target],
            timeout=STATUS_TIMEOUT,
            cwd=top,
        )
        return {"path": target, "diff": out, "staged": False, "untracked": True}
    argv = [git, "diff", "--no-color"]
    if staged:
        argv.append("--cached")
    argv.extend(["--", target])
    code, out, err = _run(argv, timeout=STATUS_TIMEOUT, cwd=top)
    if code != 0:
        raise ApiError(422, "git_failed", (err or out).strip())
    return {"path": target, "diff": out, "staged": staged, "untracked": False}


@router.post("/stage")
async def git_stage(
    request: Request, body: GitPathsIn, root: str | None = None, session: str | None = None
) -> dict[str, Any]:
    directory = await _root(request, root, session)
    git = _git() or ""
    top = _repo_root(git, directory)
    if top is None:
        raise ApiError(422, "not_a_repository", f"{directory} is not inside a git repository")
    paths = _relative_paths(top, body.paths)
    return _git_write(git, top, ["add", "--", *paths])


@router.post("/unstage")
async def git_unstage(
    request: Request, body: GitPathsIn, root: str | None = None, session: str | None = None
) -> dict[str, Any]:
    directory = await _root(request, root, session)
    git = _git() or ""
    top = _repo_root(git, directory)
    if top is None:
        raise ApiError(422, "not_a_repository", f"{directory} is not inside a git repository")
    paths = _relative_paths(top, body.paths)
    return _git_write(git, top, ["restore", "--staged", "--", *paths])


@router.post("/discard")
async def git_discard(
    request: Request, body: GitDiscardIn, root: str | None = None, session: str | None = None
) -> dict[str, Any]:
    """Throw away local changes for the given paths (the UI asks first)."""
    directory = await _root(request, root, session)
    git = _git() or ""
    top = _repo_root(git, directory)
    if top is None:
        raise ApiError(422, "not_a_repository", f"{directory} is not inside a git repository")
    paths = _relative_paths(top, body.paths)
    if body.untracked:
        return _git_write(git, top, ["clean", "-f", "--", *paths])
    return _git_write(git, top, ["restore", "--", *paths])


@router.post("/checkout")
async def git_checkout(
    request: Request,
    body: GitBranchIn,
    root: str | None = None,
    session: str | None = None,
) -> dict[str, Any]:
    directory = await _root(request, root, session)
    git = _git() or ""
    top = _repo_root(git, directory)
    if top is None:
        raise ApiError(422, "not_a_repository", f"{directory} is not inside a git repository")
    return _git_write(git, top, ["checkout", body.branch.strip()])


@router.post("/branch")
async def git_new_branch(
    request: Request,
    body: GitNewBranchIn,
    root: str | None = None,
    session: str | None = None,
) -> dict[str, Any]:
    directory = await _root(request, root, session)
    git = _git() or ""
    top = _repo_root(git, directory)
    if top is None:
        raise ApiError(422, "not_a_repository", f"{directory} is not inside a git repository")
    name = body.name.strip()
    if not name or name.startswith("-"):
        raise unprocessable("name: a valid branch name is required")
    argv = ["checkout", "-b", name] if body.checkout else ["branch", name]
    return _git_write(git, top, argv)


__all__ = ["router"]
