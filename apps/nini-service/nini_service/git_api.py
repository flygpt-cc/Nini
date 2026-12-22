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

import re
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
LOG_TIMEOUT = 10.0
#: One page of branches/commits is plenty for a floating panel.
MAX_BRANCHES = 200
MAX_COMMITS = 20
#: History page size: the route clamps `limit` into 1..MAX_LOG_LIMIT.
DEFAULT_LOG_LIMIT = 30
MAX_LOG_LIMIT = 100
#: `git show --patch` can print a huge diff for a vendored/generated file; a
#: floating window is not a file viewer, so the text is cut at a bounded size
#: and flagged `truncated: true` instead of shipping megabytes over the wire.
MAX_COMMIT_DIFF = 200_000

_SHA_RE = re.compile(r"^[0-9a-fA-F]{4,40}$")

#: `git diff-tree --name-status` letters → the same words `/status` uses.
_COMMIT_STATUS_WORDS = {
    "A": "added",
    "D": "deleted",
    "M": "modified",
    "R": "renamed",
    "C": "copied",
    "T": "typechange",
    "U": "conflict",
    "X": "unknown",
}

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


# ----------------------------------------------------------------- read: log
#
# `git log` answers history in one bounded read; every argv is fixed (no shell)
# and file names travel NUL-separated (`-z`) so spaces, CJK and renames survive.
# Output is split on the ASCII record separator we put in `--format`; both
# `--name-status` and `--numstat` emit one NUL-separated record per commit, which
# are then joined by sha. A repository without commits (`HEAD` unresolved) simply
# has no entries — that is not an error.


def _run_log(argv: list[str], *, cwd: Path) -> tuple[int, str, str]:
    """Bounded `git` call for history/detail; a timeout is a soft failure."""
    try:
        return _run(argv, timeout=LOG_TIMEOUT, cwd=cwd)
    except subprocess.TimeoutExpired:
        return 124, "", "git timed out"


def _split_records(out: str) -> list[tuple[str, str]]:
    """`<header>\\0<body>` records, separated by the `%x1e` marker we put in `--format`."""
    records: list[tuple[str, str]] = []
    for chunk in out.split("\x1e"):
        if not chunk:
            continue
        header, sep, rest = chunk.partition("\0")
        records.append((header.strip("\n"), rest if sep else ""))
    return records


def _stat_number(raw: str) -> int | None:
    """`-` is binary (no line counts); anything non-numeric is also unknown."""
    return int(raw) if raw.isdigit() else None


def _parse_numstat(rest: str) -> list[dict[str, Any]]:
    """Rows of `--numstat -z`: `add\\tdel\\tpath\\0` or `add\\tdel\\t\\0old\\0new\\0`."""
    tokens = rest.split("\0")
    rows: list[dict[str, Any]] = []
    index = 0
    while index < len(tokens):
        token = tokens[index].lstrip("\n") if index == 0 else tokens[index]
        index += 1
        if not token:
            continue
        parts = token.split("\t")
        if len(parts) < 2:
            continue
        path = parts[2] if len(parts) >= 3 else ""
        old_path: str | None = None
        if not path:
            if index + 1 >= len(tokens):
                break
            old_path = tokens[index]
            path = tokens[index + 1]
            index += 2
        rows.append(
            {
                "path": path,
                "old_path": old_path,
                "additions": _stat_number(parts[0].strip()),
                "deletions": _stat_number(parts[1].strip()),
            }
        )
    return rows


def _parse_name_status(rest: str) -> list[dict[str, Any]]:
    """Rows of `--name-status -z`: `A\\0path\\0` or `R100\\0old\\0new\\0`."""
    tokens = rest.split("\0")
    rows: list[dict[str, Any]] = []
    index = 0
    while index < len(tokens):
        token = tokens[index].lstrip("\n") if index == 0 else tokens[index]
        index += 1
        if not token:
            continue
        code = token.strip()[:1].upper()
        word = _COMMIT_STATUS_WORDS.get(code, "modified")
        if code in {"R", "C"}:
            if index + 1 >= len(tokens):
                break
            old_path = tokens[index]
            path = tokens[index + 1]
            index += 2
        else:
            if index >= len(tokens):
                break
            old_path = None
            path = tokens[index]
            index += 1
        rows.append({"path": path, "status": word, "old_path": old_path})
    return rows


def _commit_header(header: str) -> dict[str, str] | None:
    """`%H\\x1f%an\\x1f%ae\\x1f%aI\\x1f%s` → fields; `None` when malformed."""
    parts = header.split("\x1f", 4)
    if len(parts) < 5:
        return None
    sha = parts[0].strip()
    if not sha:
        return None
    return {
        "sha": sha,
        "author": parts[1],
        "author_email": parts[2],
        "date": parts[3],
        "subject": parts[4],
    }


def _entry(header: dict[str, str], files: list[dict[str, Any]]) -> dict[str, Any]:
    sha = header["sha"]
    return {
        "sha": sha,
        "short_sha": sha[:8],
        "author": header["author"],
        "author_email": header["author_email"],
        "date": header["date"],
        "subject": header["subject"],
        "files": files,
        "additions": sum(f["additions"] or 0 for f in files),
        "deletions": sum(f["deletions"] or 0 for f in files),
        "file_count": len(files),
    }


def _merge_files(
    statuses: list[dict[str, Any]], nums: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Join name-status rows (semantic status) with numstat rows (line counts)."""
    by_pair = {(n["old_path"], n["path"]): n for n in nums}
    by_path = {n["path"]: n for n in nums}
    files: list[dict[str, Any]] = []
    for index, status in enumerate(statuses):
        stat: dict[str, Any] | None = None
        if index < len(nums) and len(statuses) == len(nums):
            candidate = nums[index]
            if candidate["path"] == status["path"] and candidate["old_path"] == status["old_path"]:
                stat = candidate
        if stat is None:
            stat = by_pair.get((status["old_path"], status["path"])) or by_path.get(status["path"])
        files.append(
            {
                "path": status["path"],
                "status": status["status"],
                "additions": stat["additions"] if stat else None,
                "deletions": stat["deletions"] if stat else None,
                "old_path": status["old_path"],
            }
        )
    return files


def _log_entries(git: str, root: Path, limit: int) -> list[dict[str, Any]]:
    # An empty repository has no HEAD; `git log` would exit 128 with a scary
    # message. That is a normal state for a freshly `git init`ed folder.
    code, head, _ = _run_log([git, "rev-parse", "--verify", "--quiet", "HEAD"], cwd=root)
    if code != 0 or not head.strip():
        return []
    meta_fields = "%x1e%H%x1f%an%x1f%ae%x1f%aI%x1f%s"
    code, meta_out, _ = _run_log(
        [git, "log", f"--max-count={limit}", "--no-color", f"--format={meta_fields}", "-z"],
        cwd=root,
    )
    if code != 0:
        return []
    code_ns, ns_out, _ = _run_log(
        [
            git,
            "log",
            f"--max-count={limit}",
            "--no-color",
            "--format=%x1e%H",
            "--name-status",
            "-z",
            "-M",
        ],
        cwd=root,
    )
    statuses: dict[str, list[dict[str, Any]]] = {}
    if code_ns == 0:
        for header, rest in _split_records(ns_out):
            statuses[header.strip()] = _parse_name_status(rest)
    code_num, num_out, _ = _run_log(
        [
            git,
            "log",
            f"--max-count={limit}",
            "--no-color",
            "--format=%x1e%H",
            "--numstat",
            "-z",
            "-M",
        ],
        cwd=root,
    )
    stats: dict[str, list[dict[str, Any]]] = {}
    if code_num == 0:
        for header, rest in _split_records(num_out):
            stats[header.strip()] = _parse_numstat(rest)
    entries: list[dict[str, Any]] = []
    for header, _rest in _split_records(meta_out):
        fields = _commit_header(header)
        if fields is None:
            continue
        sha = fields["sha"]
        files = _merge_files(statuses.get(sha, []), stats.get(sha, []))
        entries.append(_entry(fields, files))
    return entries


def _commit_files(git: str, root: Path, sha: str) -> list[dict[str, Any]]:
    """Files one commit touched: status and line counts (`--root` covers the first commit)."""
    code_ns, ns_out, _ = _run_log(
        [
            git,
            "diff-tree",
            "--no-commit-id",
            "-r",
            "-M",
            "--root",
            "--name-status",
            "-z",
            sha,
        ],
        cwd=root,
    )
    code_num, num_out, _ = _run_log(
        [git, "diff-tree", "--no-commit-id", "-r", "-M", "--root", "--numstat", "-z", sha],
        cwd=root,
    )
    statuses = _parse_name_status(ns_out) if code_ns == 0 and ns_out else []
    stats = _parse_numstat(num_out) if code_num == 0 and num_out else []
    if not statuses and stats:
        statuses = [
            {"path": item["path"], "status": "modified", "old_path": item["old_path"]}
            for item in stats
        ]
    return _merge_files(statuses, stats)


def _branch_name(git: str, root: Path) -> str:
    code, out, _ = _run(
        [git, "symbolic-ref", "--short", "-q", "HEAD"], timeout=BRANCH_TIMEOUT, cwd=root
    )
    return out.strip() if code == 0 else ""


@router.get("/log")
async def git_log(
    request: Request,
    root: str | None = None,
    session: str | None = None,
    limit: int = DEFAULT_LOG_LIMIT,
) -> dict[str, Any]:
    """Recent commit history of the current branch: time, author, subject, changed files.

    Read-only and lazy like `/status`. A directory that is not a repository (and
    an empty repository) answers `is_git: false` / `entries: []` with 200; a
    machine without `git` is the same 501 `git_not_installed` as `/diff`.
    """
    directory = await _root(request, root, session)
    git = _git()
    if git is None:
        raise ApiError(501, "git_not_installed", "git is not available on this machine")
    payload: dict[str, Any] = {
        "is_git": False,
        "root": str(directory),
        "branch": "",
        "entries": [],
    }
    top = _repo_root(git, directory)
    if top is None:
        return payload
    bounded = max(1, min(limit, MAX_LOG_LIMIT))
    payload["is_git"] = True
    payload["root"] = str(top)
    payload["branch"] = _branch_name(git, top)
    payload["entries"] = _log_entries(git, top, bounded)
    return payload


@router.get("/commit")
async def git_commit(
    request: Request,
    root: str | None = None,
    session: str | None = None,
    sha: str = "",
) -> dict[str, Any]:
    """One commit's metadata, touched files and unified patch (`truncated` when huge)."""
    directory = await _root(request, root, session)
    raw_sha = (sha or "").strip()
    if not _SHA_RE.fullmatch(raw_sha):
        raise ApiError(422, "invalid_sha", "sha must be 4..40 hexadecimal characters")
    git = _git()
    if git is None:
        raise ApiError(501, "git_not_installed", "git is not available on this machine")
    payload: dict[str, Any] = {"is_git": False, "root": str(directory), "commit": None}
    top = _repo_root(git, directory)
    if top is None:
        return payload
    payload["is_git"] = True
    payload["root"] = str(top)
    code, resolved, _ = _run_log(
        [git, "rev-parse", "--verify", "--quiet", f"{raw_sha}^{{commit}}"], cwd=top
    )
    full_sha = resolved.strip()
    if code != 0 or not full_sha:
        raise ApiError(404, "commit_not_found", f"unknown commit {raw_sha!r}")
    code, meta_out, _ = _run_log(
        [
            git,
            "show",
            "-s",
            "--no-color",
            "--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%s",
            full_sha,
        ],
        cwd=top,
    )
    fields = _commit_header(meta_out.strip("\n")) if code == 0 else None
    if fields is None:
        raise ApiError(404, "commit_not_found", f"unknown commit {raw_sha!r}")
    files = _commit_files(git, top, full_sha)
    code, diff_out, diff_err = _run_log(
        [git, "show", "--format=", "--patch", "--find-renames", "--no-color", full_sha],
        cwd=top,
    )
    if code != 0:
        raise ApiError(422, "git_failed", (diff_err or diff_out or "git show failed").strip())
    truncated = len(diff_out) > MAX_COMMIT_DIFF
    if truncated:
        cut = diff_out[:MAX_COMMIT_DIFF]
        newline = cut.rfind("\n")
        if newline > MAX_COMMIT_DIFF // 2:
            cut = cut[: newline + 1]
        diff_out = cut
    payload["commit"] = {
        **_entry(fields, files),
        "diff": diff_out,
        "truncated": truncated,
    }
    return payload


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
