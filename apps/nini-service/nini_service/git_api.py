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

import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from nini_service.errors import ApiError, unprocessable
from nini_service.models import iso, now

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
#: Creating/removing a worktree checks out or deletes a whole tree; bounded so a
#: stuck filesystem cannot hold the panel forever.
WORKTREE_TIMEOUT = 30.0
#: nini-managed worktrees live under `<home>/worktrees/<repo>/<id>` — never
#: inside or beside the repository (Cursor keeps `~/.cursor/worktrees/...` for
#: the same reason: a repository must not see its own clones).
WORKTREES_DIRNAME = "worktrees"
#: The sidecar ledger of nini-created worktrees (Cursor: `worktree.metadata`).
WORKTREE_LEDGER_FILE = "worktrees.json"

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


# ---------------------------------------------------------------- worktrees
#
# `git worktree` is git's own feature — `.git/worktrees/<id>`, branches and the
# object store all stay in git's hands. What git does not keep is *where* a
# worktree came from and whether it is ours to delete, so nini adds the same
# thin sidecar layer Cursor does: its own worktrees live under
# `<home>/worktrees/<repo>/<id>` and are recorded in a small JSON ledger
# (`<home>/worktrees.json`, keyed by absolute path). Worktrees created by hand
# are listed (git is the truth) but marked `managed: false`; nini never deletes
# what it did not create.


def _parse_worktree_list(out: str) -> list[dict[str, Any]]:
    """`git worktree list --porcelain` → one record per worktree, in git's order.

    The first record is the main working tree; every later one is a linked
    worktree. `branch` is the short name (`refs/heads/` stripped) and is empty
    for a detached or bare entry.
    """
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
            current = {
                "path": value.strip(),
                "head": "",
                "branch": "",
                "detached": False,
                "bare": False,
                "locked": "",
                "prunable": "",
            }
            continue
        if current is None:
            continue
        if key == "HEAD":
            current["head"] = value.strip()
        elif key == "branch":
            ref = value.strip()
            current["branch"] = ref[len("refs/heads/") :] if ref.startswith("refs/heads/") else ref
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


def _ledger_path(request: Request) -> Path:
    return Path(request.app.state.settings.home) / WORKTREE_LEDGER_FILE


def _worktrees_root(request: Request) -> Path:
    return Path(request.app.state.settings.home) / WORKTREES_DIRNAME


def _ledger_load(path: Path) -> dict[str, dict[str, Any]]:
    """`{path: entry}`; a missing or unreadable file is an empty ledger, never an error."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    items = data.get("items") if isinstance(data, dict) else None
    if not isinstance(items, dict):
        return {}
    return {str(key): dict(value) for key, value in items.items() if isinstance(value, dict)}


def _ledger_save(path: Path, items: dict[str, dict[str, Any]]) -> None:
    """Atomic replace so a crash mid-write never truncates the ledger."""
    path.parent.mkdir(parents=True, exist_ok=True)
    body = json.dumps({"version": 1, "items": items}, ensure_ascii=False, indent=1, sort_keys=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(body + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _is_under(path: Path, root: Path) -> bool:
    try:
        return path == root or root in path.parents
    except (OSError, ValueError):
        return False


def _repo_anchor(git: str, directory: Path) -> Path | None:
    """Where repo-wide `git worktree` commands run for `directory`.

    The working-tree root when there is one; otherwise the git directory. The
    second branch is the `~/nini` case (`core.bare=true`): `rev-parse
    --show-toplevel` fails there, yet `git worktree list` / `git worktree add`
    still work.
    """
    top = _repo_root(git, directory)
    if top is not None:
        return top
    code, out, _ = _run(
        [git, "rev-parse", "--absolute-git-dir"], timeout=STATUS_TIMEOUT, cwd=directory
    )
    git_dir = out.strip() if code == 0 else ""
    return Path(git_dir) if git_dir else None


def _git_dirs(git: str, cwd: Path) -> tuple[Path, Path] | None:
    """`(git_dir, common_dir)`, both resolved; `None` outside a repository."""
    code, out, _ = _run(
        [git, "rev-parse", "--absolute-git-dir", "--git-common-dir"],
        timeout=STATUS_TIMEOUT,
        cwd=cwd,
    )
    lines = out.splitlines()
    if code != 0 or len(lines) < 2:
        return None
    git_dir = Path(lines[0].strip())
    common = Path(lines[1].strip())
    if not common.is_absolute():
        common = cwd / common
    try:
        return git_dir.resolve(), common.resolve()
    except (OSError, RuntimeError):
        return None


def _worktree_state(git: str, top: Path) -> dict[str, Any]:
    """`{is_worktree, main_root}` for the working tree at `top`.

    A linked worktree has its own git dir (`.git/worktrees/<id>`) but shares the
    repository's common dir; a submodule or a plain clone has both equal, which
    is why the comparison — not "is `.git` a file" — decides.
    """
    state: dict[str, Any] = {"is_worktree": False, "main_root": str(top)}
    dirs = _git_dirs(git, top)
    if dirs is None or dirs[0] == dirs[1]:
        return state
    state["is_worktree"] = True
    code, out, _ = _run([git, "worktree", "list", "--porcelain"], timeout=WORKTREE_TIMEOUT, cwd=top)
    if code == 0:
        records = _parse_worktree_list(out)
        if records:
            state["main_root"] = records[0]["path"]
    return state


def _repository_error(git: str, directory: Path) -> str:
    """Why no work tree was found although git sees a repository.

    `~/nini` with `core.bare=true` is the real case: `rev-parse --show-toplevel`
    exits 128 and the old probe answered `is_git:false`, so the ball vanished
    with no explanation. An empty answer means "not a repository".
    """
    code, out, _ = _run(
        [git, "rev-parse", "--absolute-git-dir"], timeout=STATUS_TIMEOUT, cwd=directory
    )
    if code != 0 or not out.strip():
        return ""
    code, out, _ = _run(
        [git, "rev-parse", "--is-bare-repository"], timeout=STATUS_TIMEOUT, cwd=directory
    )
    return "bare_repository" if code == 0 and out.strip() == "true" else "no_worktree"


def _worktree_rows(
    git: str,
    anchor: Path,
    current: str,
    ledger: dict[str, dict[str, Any]],
    owned_root: Path,
) -> list[dict[str, Any]]:
    """The wire rows of `GET /api/git/worktrees` (git's truth + ledger overlay)."""
    code, out, _ = _run(
        [git, "worktree", "list", "--porcelain"], timeout=WORKTREE_TIMEOUT, cwd=anchor
    )
    records = _parse_worktree_list(out) if code == 0 else []
    rows: list[dict[str, Any]] = []
    for index, record in enumerate(records):
        path = record["path"]
        owned = _is_under(Path(path), owned_root)
        meta = ledger.get(path) if owned else None
        if not isinstance(meta, dict):
            meta = {}
        rows.append(
            {
                "path": path,
                "name": Path(path).name or path,
                "branch": record["branch"],
                "head": record["head"][:8],
                "detached": record["detached"],
                "bare": record["bare"],
                "is_main": index == 0,
                "is_current": bool(current) and path == current,
                "locked": record["locked"],
                "prunable": record["prunable"],
                "managed": owned,
                "retention": str(meta.get("retention") or "") if owned else "",
                "created_at": str(meta.get("created_at") or ""),
                "last_accessed_at": str(meta.get("last_accessed_at") or ""),
                "session_id": str(meta.get("session_id") or ""),
            }
        )
    return rows


def _worktree_payload(request: Request, git: str, directory: Path, anchor: Path) -> dict[str, Any]:
    top = _repo_root(git, directory)
    current = str(top) if top is not None else ""
    rows = _worktree_rows(
        git, anchor, current, _ledger_load(_ledger_path(request)), _worktrees_root(request)
    )
    main_root = rows[0]["path"] if rows else ""
    return {
        "is_git": True,
        "root": current or str(directory),
        "main_root": main_root,
        "is_worktree": bool(current) and bool(main_root) and current != main_root,
        "current": current,
        "items": rows,
    }


def _branch_exists(git: str, cwd: Path, branch: str) -> bool:
    code, out, _ = _run(
        [git, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"],
        timeout=BRANCH_TIMEOUT,
        cwd=cwd,
    )
    return code == 0 and bool(out.strip())


def _slug(value: str) -> str:
    """A directory-safe leaf for `<home>/worktrees/<repo>/<id>` (`feat/x` → `feat-x`)."""
    leaf = re.sub(r"[^A-Za-z0-9._-]+", "-", value).strip("-.")
    return leaf or "worktree"


@router.get("/worktrees")
async def git_worktrees(
    request: Request, root: str | None = None, session: str | None = None
) -> dict[str, Any]:
    """Every worktree of the repository this session/root sits in.

    `items` is git's own truth (`git worktree list --porcelain`) with the nini
    ledger laid over it: `managed` means the directory lives under
    `<home>/worktrees` (created by the panel), `is_main` / `is_current` tell the
    UI which rows are protected. A directory that is not a repository answers
    `is_git:false` with an empty list (200), like `/status`.
    """
    directory = await _root(request, root, session)
    git = _git()
    if git is None:
        raise ApiError(501, "git_not_installed", "git is not available on this machine")
    payload: dict[str, Any] = {
        "is_git": False,
        "root": str(directory),
        "main_root": "",
        "is_worktree": False,
        "current": "",
        "items": [],
    }
    anchor = _repo_anchor(git, directory)
    if anchor is None:
        return payload
    payload.update(_worktree_payload(request, git, directory, anchor))
    return payload


class GitWorktreeCreateIn(BaseModel):
    branch: str = ""
    base: str = ""


class GitWorktreeRemoveIn(BaseModel):
    path: str = ""
    force: bool = False


@router.post("/worktrees")
async def git_create_worktree(
    request: Request,
    body: GitWorktreeCreateIn,
    root: str | None = None,
    session: str | None = None,
) -> dict[str, Any]:
    """Create a worktree under `<home>/worktrees/<repo>/<id>` and register it as a project.

    * a branch name that does not exist yet → `git worktree add -b <branch> <path> <base|HEAD>`;
    * an existing branch → `git worktree add <path> <branch>` (the same thing
      `git worktree add` itself does when handed a branch);
    * the new directory is registered as a writable root (a nini project), so a
      session can start in it straight away;
    * the ledger records it as `managed` / `taskScoped` (Cursor's default: a
      disposable sandbox), the only ownership nini's own cleanup may touch.
    """
    directory = await _root(request, root, session)
    git = _git() or ""
    anchor = _repo_anchor(git, directory)
    if anchor is None:
        raise ApiError(422, "not_a_repository", f"{directory} is not inside a git repository")
    branch = (body.branch or "").strip()
    if not branch or branch.startswith("-"):
        raise unprocessable("branch: a branch name is required")
    code, _, _ = _run(
        [git, "check-ref-format", "--branch", branch], timeout=BRANCH_TIMEOUT, cwd=anchor
    )
    if code != 0:
        raise unprocessable(f"branch {branch!r} is not a valid branch name")
    base = (body.base or "").strip()
    if base.startswith("-"):
        raise unprocessable("base: a git ref is required, not an option")

    rows = _worktree_rows(git, anchor, "", {}, _worktrees_root(request))
    main_root = rows[0]["path"] if rows else str(anchor)
    parent = _worktrees_root(request) / _slug(Path(main_root).name or "repo")
    target = parent / _slug(branch)
    suffix = 2
    while target.exists():
        target = parent / f"{_slug(branch)}-{suffix}"
        suffix += 1
    parent.mkdir(parents=True, exist_ok=True)
    if _branch_exists(git, anchor, branch):
        argv = [git, "worktree", "add", str(target), branch]
    else:
        argv = [git, "worktree", "add", "-b", branch, str(target), base or "HEAD"]
    code, out, err = _run(argv, timeout=WORKTREE_TIMEOUT, cwd=anchor)
    if code != 0:
        raise ApiError(422, "git_failed", (err or out or "git worktree add failed").strip())

    stamp = iso(now())
    ledger_path = _ledger_path(request)
    ledger = _ledger_load(ledger_path)
    ledger[str(target)] = {
        "managed": True,
        "retention": "taskScoped",
        "branch": branch,
        "base_ref": base or "HEAD",
        "created_at": stamp,
        "last_accessed_at": stamp,
        "session_id": session or "",
    }
    _ledger_save(ledger_path, ledger)

    # A worktree nobody can open a session in is a dead end: register it as a
    # project root (the same row `POST /api/workspaces` writes).
    registered = False
    registry = getattr(request.app.state, "workspaces", None)
    if registry is not None:
        try:
            await registry.register(target)
            registered = True
        except Exception:  # noqa: BLE001 - the worktree exists; only the registration failed
            registered = False
    payload = _worktree_payload(request, git, directory, anchor)
    payload.update({"ok": True, "created": str(target), "registered": registered})
    return payload


@router.post("/worktrees/remove")
async def git_remove_worktree(
    request: Request,
    body: GitWorktreeRemoveIn,
    root: str | None = None,
    session: str | None = None,
) -> dict[str, Any]:
    """`git worktree remove [--force] <path>` — only worktrees of this repository.

    * `path` must be one of the repository's own worktrees (git's list): a client
      can never point `git worktree remove` at an arbitrary directory;
    * the main working tree and the worktree the session sits in are refused;
    * a dirty worktree answers `409 worktree_dirty` (git's own refusal) and the
      UI asks once more with `force: true`;
    * the ledger entry and the project registration are dropped with it.
    """
    directory = await _root(request, root, session)
    git = _git() or ""
    anchor = _repo_anchor(git, directory)
    if anchor is None:
        raise ApiError(422, "not_a_repository", f"{directory} is not inside a git repository")
    requested = (body.path or "").strip()
    if not requested:
        raise unprocessable("path: a worktree path is required")
    top = _repo_root(git, directory)
    current = str(top) if top is not None else ""
    ledger_path = _ledger_path(request)
    ledger = _ledger_load(ledger_path)
    rows = _worktree_rows(git, anchor, current, ledger, _worktrees_root(request))
    wanted = Path(requested).expanduser()
    try:
        wanted = wanted.resolve()
    except (OSError, RuntimeError):
        pass
    match = next(
        (row for row in rows if row["path"] == requested or Path(row["path"]) == wanted), None
    )
    if match is None:
        raise ApiError(404, "worktree_not_found", f"{requested!r} is not a worktree of {anchor}")
    if match["is_main"]:
        raise ApiError(422, "worktree_is_main", "the main working tree cannot be removed")
    if match["is_current"]:
        raise ApiError(
            422, "worktree_is_current", "the worktree this session is in cannot be removed"
        )
    path = match["path"]
    if match["prunable"]:
        # The directory is already gone; `git worktree remove` refuses a missing
        # path, so drop the stale admin record with `prune` instead.
        argv = [git, "worktree", "prune"]
    else:
        argv = [git, "worktree", "remove"]
        if body.force:
            argv.append("--force")
        argv.append(path)
    code, out, err = _run(argv, timeout=WORKTREE_TIMEOUT, cwd=anchor)
    if code != 0:
        detail = (err or out or "git worktree remove failed").strip()
        if not body.force and ("--force" in detail or "modified or untracked" in detail):
            raise ApiError(409, "worktree_dirty", detail)
        raise ApiError(422, "git_failed", detail)
    if path in ledger:
        ledger.pop(path, None)
        _ledger_save(ledger_path, ledger)
    registry = getattr(request.app.state, "workspaces", None)
    unregister = getattr(registry, "remove", None)
    if callable(unregister):
        try:
            await unregister(path, force=True)
        except Exception:  # noqa: BLE001 - the worktree is gone; only the project row remains
            pass
    payload = _worktree_payload(request, git, directory, anchor)
    payload.update({"ok": True, "removed": path})
    return payload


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
        "is_worktree": False,
        "main_root": "",
        "error": "",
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
        payload["error"] = _repository_error(git, directory)
        return payload
    payload["is_git"] = True
    payload["is_root"] = top == directory
    payload["root"] = str(top)
    payload.update(_worktree_state(git, top))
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
        "is_worktree": False,
        "main_root": "",
        "error": "",
    }
    git = _git()
    if git is None:
        return payload
    top = _repo_root(git, directory)
    if top is None:
        payload["error"] = _repository_error(git, directory)
        return payload
    payload["is_git"] = True
    payload["root"] = str(top)
    payload["is_root"] = top == directory
    if not payload["is_root"]:
        return payload
    payload.update(_worktree_state(git, top))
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
