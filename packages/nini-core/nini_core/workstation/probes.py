"""Verification probes for the Nini Agent Workstation (infra.verification-exec).

Reference: architecture doc §5.4 (``app.verification-runner`` step 2–4).

Everything in this module produces the *evidence item* shape the store keeps
inline in ``task_verifications.evidence_json``::

    {"id", "type", "required", "status", "exit_code", "duration_ms",
     "log_digest", "excerpt", "artifact_ref", "failure_class",
     "missing_blob", "cmd", "source"}

Design points:

* command probes run in a shell subprocess with a hard timeout and a bounded
  output excerpt (the full output is hashed into ``log_digest``), a timeout or
  spawn error is classified as ``infra``;
* diff-scope probes list ``git diff --name-only base tree`` and enforce the
  glob allow/deny lists (with ``**`` support) plus a bounded file-size guard;
* :func:`snapshot_tree` freezes the tree that will be verified: linked
  worktrees use the committed ``HEAD``/index tree (``git write-tree``), the
  shared workspace uses a temporary index (``read-tree`` + ``add -A`` +
  ``write-tree``) so uncommitted executor edits are captured;
* :func:`run_probes` runs every ``required`` / ``optional`` check with a
  parallelism cap and a verification-wide timeout; unfinished checks become
  ``status=fail, failure_class=infra``;
* browser probes are optional, disabled by default, and degrade to an HTTP GET
  probe when no real browser is available (their failures never change a
  verdict because they are appended as ``optional``).
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import os
import re
import shutil
import signal
import subprocess
import tempfile
import time
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path
from typing import Any

from .policy import AcceptanceContract, Check, classify_failure

DEFAULT_COMMAND_TIMEOUT_S = 300.0
DEFAULT_MAX_OUTPUT = 20_000
#: diff-scope file-size guard (bytes); override per check via ``extra.max_file_bytes``.
DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024
#: how many changed files get an individual size probe (bounds probe cost).
MAX_SIZE_CHECK_FILES = 500
MAX_EXCERPT_CHARS = 4_000

_RESULT_KEYS: tuple[str, ...] = (
    "id",
    "type",
    "required",
    "status",
    "exit_code",
    "duration_ms",
    "log_digest",
    "excerpt",
    "artifact_ref",
    "failure_class",
    "missing_blob",
    "cmd",
    "source",
)


class ProbeError(RuntimeError):
    """A probe could not run (git missing, invalid snapshot, ...)."""


class NotGitRepository(ProbeError):
    """The directory is not a usable git work tree (plain dir, bare repo, ...)."""


# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------


def _digest(data: bytes | str) -> str:
    raw = data.encode("utf-8", errors="replace") if isinstance(data, str) else bytes(data)
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def _truncate(text: str, limit: int = DEFAULT_MAX_OUTPUT) -> str:
    if limit <= 0:
        return ""
    if len(text) <= limit:
        return text
    head = max(1, int(limit * 0.4))
    tail = max(1, limit - head - 32)
    marker = "\n... [output truncated] ...\n"
    return f"{text[:head]}{marker}{text[-tail:]}"


def _ms(started: float) -> int:
    return int(max(0.0, (time.monotonic() - started) * 1000))


def _run_git(
    cwd: str | Path,
    args: Sequence[str],
    *,
    timeout: float = 60.0,
    input_bytes: bytes | None = None,
    env: Mapping[str, str] | None = None,
) -> tuple[int, bytes, bytes]:
    """Run one ``git -C cwd`` command synchronously with a hard timeout."""
    git = shutil.which("git")
    if git is None:
        raise ProbeError("git is not installed")
    merged_env = os.environ.copy()
    if env:
        merged_env.update({str(k): str(v) for k, v in env.items()})
    try:
        proc = subprocess.run(  # noqa: S603 - fixed argv, no shell
            [git, "-C", str(cwd), *args],
            input=input_bytes,
            capture_output=True,
            timeout=float(timeout),
            env=merged_env,
            check=False,
        )
    except FileNotFoundError as exc:  # pragma: no cover - git vanished mid-run
        raise ProbeError(f"git not found: {exc}") from exc
    except subprocess.TimeoutExpired as exc:
        raise ProbeError(f"git {' '.join(args[:2])} timed out after {timeout}s") from exc
    return proc.returncode, proc.stdout, proc.stderr


def _stderr_text(raw: bytes) -> str:
    return raw.decode("utf-8", errors="replace").strip()[:500]


def git_repo_root(cwd: str | Path) -> Path:
    """Resolve the working-tree root of ``cwd`` (raises :class:`NotGitRepository`)."""
    path = Path(cwd).expanduser()
    if not path.is_dir():
        raise NotGitRepository(f"directory does not exist: {path}")
    code, out, err = _run_git(path, ["rev-parse", "--show-toplevel"])
    if code != 0 or not out.decode("utf-8", errors="replace").strip():
        detail = _stderr_text(err) or "not a git work tree"
        raise NotGitRepository(f"{path} is not inside a git work tree ({detail})")
    return Path(out.decode("utf-8", errors="replace").strip()).resolve()


def is_git_worktree(cwd: str | Path) -> bool:
    """True when ``cwd`` is inside a non-bare git working tree."""
    try:
        path = Path(cwd).expanduser()
        if not path.is_dir():
            return False
        code, out, _ = _run_git(path, ["rev-parse", "--is-inside-work-tree"], timeout=15.0)
    except ProbeError:
        return False
    return code == 0 and out.decode("utf-8", errors="replace").strip() == "true"


def _is_linked_worktree(root: Path) -> bool:
    """True when ``root`` is a linked ``git worktree`` (git dir != common dir)."""
    code_a, out_a, _ = _run_git(root, ["rev-parse", "--absolute-git-dir"])
    code_b, out_b, _ = _run_git(root, ["rev-parse", "--git-common-dir"])
    if code_a != 0 or code_b != 0:
        return False
    git_dir = Path(out_a.decode("utf-8", errors="replace").strip())
    common = Path(out_b.decode("utf-8", errors="replace").strip())
    if not common.is_absolute():
        common = root / common
    try:
        return git_dir.resolve() != common.resolve()
    except OSError:  # pragma: no cover - exotic filesystems
        return False


def _workspace_tree(root: Path, base_sha: str) -> str:
    """Tree of the working directory (incl. uncommitted edits) via a temp index."""
    fd, index_path = tempfile.mkstemp(prefix="nini-tree-", suffix=".idx")
    os.close(fd)
    # git refuses to read an empty index file; let it create a fresh one.
    with contextlib.suppress(OSError):
        os.unlink(index_path)
    env = {"GIT_INDEX_FILE": index_path}
    try:
        for args in (
            ["read-tree", base_sha],
            ["add", "-A", "--", "."],
            ["write-tree"],
        ):
            code, out, err = _run_git(root, args, env=env, timeout=180.0)
            if code != 0:
                raise ProbeError(f"git {' '.join(args)} failed: {_stderr_text(err) or code}")
            if args[0] == "write-tree":
                return out.decode("utf-8", errors="replace").strip()
    finally:
        with contextlib.suppress(OSError):
            os.unlink(index_path)
    raise ProbeError("git write-tree produced no tree")  # pragma: no cover


def snapshot_tree(cwd: str | Path, base_ref: str = "HEAD") -> dict[str, Any]:
    """Freeze the tree that verification will run against.

    * linked worktree (worktree delivery mode): ``base_sha = rev-parse base_ref``,
      ``head_sha = rev-parse HEAD`` and ``tree_sha = git write-tree`` (the
      committed task-branch tree when the index matches ``HEAD``);
    * shared workspace: ``tree_sha`` comes from a temporary index
      (``read-tree base`` + ``add -A`` + ``write-tree``) so uncommitted edits
      are part of the verified tree.

    ``patch_sha256`` is the sha256 of ``git diff --binary base_sha tree_sha`` —
    the immutable fingerprint of the change set (and the exact bytes a later
    ``git apply`` consumes). Raises :class:`NotGitRepository` for plain/bare
    directories and :class:`ProbeError` when ``base_ref`` cannot be resolved.
    """
    root = git_repo_root(cwd)
    code, out, err = _run_git(root, ["rev-parse", "--verify", "--quiet", f"{base_ref}^{{commit}}"])
    if code != 0 or not out.strip():
        raise ProbeError(f"cannot resolve base_ref {base_ref!r}: {_stderr_text(err)}")
    base_sha = out.decode("utf-8", errors="replace").strip()

    code, out, err = _run_git(root, ["rev-parse", "HEAD"])
    if code != 0 or not out.strip():
        raise ProbeError(f"cannot resolve HEAD: {_stderr_text(err)}")
    head_sha = out.decode("utf-8", errors="replace").strip()

    linked = _is_linked_worktree(root)
    if linked:
        code, out, err = _run_git(root, ["write-tree"], timeout=120.0)
        if code != 0 or not out.strip():
            raise ProbeError(f"git write-tree failed: {_stderr_text(err)}")
        tree_sha = out.decode("utf-8", errors="replace").strip()
    else:
        tree_sha = _workspace_tree(root, base_sha)

    code, patch, err = _run_git(root, ["diff", "--binary", base_sha, tree_sha], timeout=180.0)
    if code != 0:
        raise ProbeError(f"git diff {base_sha[:8]}..{tree_sha[:8]} failed: {_stderr_text(err)}")
    patch_sha256 = hashlib.sha256(patch).hexdigest()

    code, names, _ = _run_git(
        root, ["diff", "--name-only", "--no-renames", base_sha, tree_sha], timeout=60.0
    )
    changed = [
        line.strip()
        for line in names.decode("utf-8", errors="replace").splitlines()
        if line.strip()
    ]
    return {
        "base_sha": base_sha,
        "tree_sha": tree_sha,
        "patch_sha256": patch_sha256,
        "head_sha": head_sha,
        "mode": "worktree" if linked else "workspace",
        "changed_files": changed,
    }


# ---------------------------------------------------------------------------
# diff scope
# ---------------------------------------------------------------------------

_GLOB_CACHE: dict[str, re.Pattern[str]] = {}


def _normalize_rel(path: str) -> str:
    text = str(path).replace("\\", "/")
    while text.startswith("./"):
        text = text[2:]
    return text


def _glob_regex(pattern: str) -> re.Pattern[str]:
    cached = _GLOB_CACHE.get(pattern)
    if cached is not None:
        return cached
    out: list[str] = []
    i = 0
    n = len(pattern)
    while i < n:
        char = pattern[i]
        if char == "*":
            if i + 1 < n and pattern[i + 1] == "*":
                j = i + 2
                while j < n and pattern[j] == "*":
                    j += 1
                if j < n and pattern[j] == "/":
                    out.append("(?:.*/)?")
                    i = j + 1
                else:
                    out.append(".*")
                    i = j
            else:
                out.append("[^/]*")
                i += 1
        elif char == "?":
            out.append("[^/]")
            i += 1
        elif char == "[":
            end = pattern.find("]", i + 1)
            if end == -1:
                out.append(r"\[")
                i += 1
            else:
                out.append(pattern[i : end + 1])
                i = end + 1
        else:
            out.append(re.escape(char))
            i += 1
    compiled = re.compile("^" + "".join(out) + "$")
    _GLOB_CACHE[pattern] = compiled
    return compiled


def glob_match(path: str, pattern: str) -> bool:
    """Match a repo-relative POSIX path against a ``**``-aware glob pattern."""
    target = _normalize_rel(path)
    raw = _normalize_rel(pattern)
    if not raw:
        return False
    return bool(_glob_regex(raw).match(target))


def validate_diff_scope(
    paths: Iterable[str], allow: Iterable[str] | None, deny: Iterable[str] | None
) -> dict[str, Any]:
    """Check changed ``paths`` against ``allow`` / ``deny`` glob lists.

    ``deny`` wins over ``allow``; an empty ``allow`` allows everything not
    denied. Returns ``{"status": "pass"|"fail", "violations": [...]}`` where
    each violation is ``{"path", "reason": "denied"|"not_allowed", "pattern"}``.
    """
    allow_list = [str(item) for item in (allow or []) if str(item).strip()]
    deny_list = [str(item) for item in (deny or []) if str(item).strip()]
    normalized = [_normalize_rel(path) for path in (paths or [])]
    violations: list[dict[str, Any]] = []
    for path in normalized:
        denied_by = next((pat for pat in deny_list if glob_match(path, pat)), None)
        if denied_by is not None:
            violations.append({"path": path, "reason": "denied", "pattern": denied_by})
            continue
        if allow_list and not any(glob_match(path, pat) for pat in allow_list):
            violations.append({"path": path, "reason": "not_allowed", "pattern": None})
    return {
        "status": "pass" if not violations else "fail",
        "violations": violations,
        "checked": len(normalized),
        "paths": normalized,
    }


def git_changed_files(cwd: str | Path, base_sha: str, tree_sha: str) -> list[str]:
    """``git diff --name-only base tree`` (raises :class:`ProbeError` on failure)."""
    if not base_sha or not tree_sha:
        raise ProbeError("base_sha and tree_sha are required")
    code, out, err = _run_git(
        cwd, ["diff", "--name-only", "--no-renames", base_sha, tree_sha], timeout=60.0
    )
    if code != 0:
        raise ProbeError(f"git diff --name-only failed: {_stderr_text(err)}")
    text = out.decode("utf-8", errors="replace")
    return [line.strip() for line in text.splitlines() if line.strip()]


def _blob_size(cwd: str | Path, tree_sha: str, path: str) -> int | None:
    code, out, _ = _run_git(cwd, ["ls-tree", "-l", tree_sha, "--", path], timeout=30.0)
    if code != 0:
        return None
    for line in out.decode("utf-8", errors="replace").splitlines():
        left, _, _ = line.partition("\t")
        fields = left.split()
        if len(fields) >= 4 and fields[1] == "blob":
            try:
                return int(fields[3])
            except ValueError:
                return None
    return None


def run_diff_scope_probe(
    cwd: str | Path,
    check: Check | Mapping[str, Any],
    base_sha: str | None,
    tree_sha: str | None,
) -> dict[str, Any]:
    """Diff-scope + secret/large-file evidence for ``base_sha..tree_sha``."""
    started = time.monotonic()
    parsed = check if isinstance(check, Check) else Check.from_dict(check)
    base: dict[str, Any] = {
        "id": parsed.id,
        "type": "diff_scope",
        "cmd": None,
        "source": parsed.source,
        "artifact_ref": None,
        "missing_blob": False,
    }
    if not base_sha or not tree_sha:
        excerpt = "diff_scope probe skipped: no tree snapshot (non-git workspace?)"
        return {
            **base,
            "status": "fail",
            "exit_code": None,
            "duration_ms": _ms(started),
            "log_digest": _digest(excerpt),
            "excerpt": excerpt,
            "failure_class": "infra",
            "reason": "missing_snapshot",
            "violations": [],
            "changed_files": [],
        }
    try:
        changed = git_changed_files(cwd, base_sha, tree_sha)
    except ProbeError as exc:
        excerpt = f"diff_scope probe failed: {exc}"
        return {
            **base,
            "status": "fail",
            "exit_code": None,
            "duration_ms": _ms(started),
            "log_digest": _digest(excerpt),
            "excerpt": excerpt,
            "failure_class": "infra",
            "reason": "git_error",
            "violations": [],
            "changed_files": [],
        }
    scope = validate_diff_scope(changed, parsed.allow or ["**"], parsed.deny)
    violations: list[dict[str, Any]] = list(scope["violations"])
    try:
        max_bytes = int(parsed.extra.get("max_file_bytes") or DEFAULT_MAX_FILE_BYTES)
    except (TypeError, ValueError):
        max_bytes = DEFAULT_MAX_FILE_BYTES
    for path in changed[:MAX_SIZE_CHECK_FILES]:
        size = _blob_size(cwd, tree_sha, path)
        if size is not None and size > max_bytes:
            violations.append(
                {"path": path, "reason": "large_file", "bytes": size, "max_bytes": max_bytes}
            )
    lines = [
        f"diff_scope check={parsed.id} base={base_sha[:12]} tree={tree_sha[:12]}",
        f"changed_files={len(changed)}",
    ]
    for path in changed[:200]:
        lines.append(f"  changed: {path}")
    if violations:
        lines.append(f"violations={len(violations)}")
        for violation in violations:
            lines.append(f"  violation: {violation.get('reason')} {violation.get('path')}")
    log_text = "\n".join(lines)
    ok = not violations
    return {
        **base,
        "status": "pass" if ok else "fail",
        "exit_code": 0 if ok else 1,
        "duration_ms": _ms(started),
        "log_digest": _digest(log_text),
        "excerpt": _truncate(log_text, MAX_EXCERPT_CHARS),
        "failure_class": None if ok else "contract",
        "reason": None if ok else "diff_scope_violation",
        "violations": violations,
        "changed_files": changed,
    }


# ---------------------------------------------------------------------------
# command probe
# ---------------------------------------------------------------------------


def _kill_process_group(proc: asyncio.subprocess.Process) -> None:
    try:
        if proc.pid:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            return
    except (ProcessLookupError, PermissionError, OSError):
        pass
    with contextlib.suppress(ProcessLookupError, OSError):
        proc.kill()


async def run_command_probe(
    cwd: str | Path,
    check_id: str,
    cmd: str,
    timeout_s: float = DEFAULT_COMMAND_TIMEOUT_S,
    max_output: int = DEFAULT_MAX_OUTPUT,
) -> dict[str, Any]:
    """Run ``cmd`` in a shell subprocess and return a bounded evidence dict.

    ``status`` is ``pass`` (exit 0), ``fail`` (non-zero exit / spawn error) or
    ``timeout`` (killed after ``timeout_s``); timeout and spawn errors carry
    ``failure_class="infra"``. The child runs in its own process group so a
    timeout kills the whole tree, not just the shell.
    """
    started = time.monotonic()
    cmd_text = str(cmd or "")
    base: dict[str, Any] = {
        "id": check_id,
        "type": "command",
        "cmd": cmd_text,
        "source": None,
        "artifact_ref": None,
        "missing_blob": False,
    }
    if not cmd_text.strip():
        excerpt = "command probe has an empty command"
        return {
            **base,
            "status": "fail",
            "exit_code": None,
            "duration_ms": _ms(started),
            "log_digest": _digest(excerpt),
            "excerpt": excerpt,
            "failure_class": "contract",
            "reason": "empty_command",
        }
    env = os.environ.copy()
    env.setdefault("GIT_TERMINAL_PROMPT", "0")
    env["NINI_PROBE"] = "1"
    try:
        proc = await asyncio.create_subprocess_shell(
            cmd_text,
            cwd=str(cwd),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            env=env,
            start_new_session=True,
        )
    except Exception as exc:  # noqa: BLE001 - spawn failure is an infra result
        excerpt = f"spawn failed: {exc}"
        return {
            **base,
            "status": "fail",
            "exit_code": None,
            "duration_ms": _ms(started),
            "log_digest": _digest(excerpt),
            "excerpt": excerpt,
            "failure_class": "infra",
            "reason": "spawn_error",
        }
    timed_out = False
    output = b""
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=float(timeout_s))
        output = out or b""
    except TimeoutError:
        timed_out = True
        _kill_process_group(proc)
        with contextlib.suppress(Exception):
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=5.0)
            output = out or b""
    except asyncio.CancelledError:
        _kill_process_group(proc)
        raise
    except Exception as exc:  # noqa: BLE001 - unexpected exec error is infra
        _kill_process_group(proc)
        excerpt = f"probe execution error: {exc}"
        return {
            **base,
            "status": "fail",
            "exit_code": None,
            "duration_ms": _ms(started),
            "log_digest": _digest(excerpt),
            "excerpt": excerpt,
            "failure_class": "infra",
            "reason": "exec_error",
        }
    text = output.decode("utf-8", errors="replace")
    duration_ms = _ms(started)
    digest = _digest(output)
    excerpt = _truncate(text, max_output)
    if timed_out:
        return {
            **base,
            "status": "timeout",
            "exit_code": None,
            "duration_ms": duration_ms,
            "log_digest": digest,
            "excerpt": excerpt,
            "failure_class": "infra",
            "reason": f"timeout_after_{timeout_s}s",
        }
    exit_code = proc.returncode if proc.returncode is not None else -1
    if exit_code == 0:
        return {
            **base,
            "status": "pass",
            "exit_code": 0,
            "duration_ms": duration_ms,
            "log_digest": digest,
            "excerpt": excerpt,
            "failure_class": None,
            "reason": None,
        }
    check = Check(id=check_id, type="command", cmd=cmd_text)
    failure_class = classify_failure(check, {"status": "fail", "exit_code": exit_code})
    return {
        **base,
        "status": "fail",
        "exit_code": exit_code,
        "duration_ms": duration_ms,
        "log_digest": digest,
        "excerpt": excerpt,
        "failure_class": failure_class,
        "reason": f"exit_code_{exit_code}",
    }


# ---------------------------------------------------------------------------
# optional browser probe (HTTP fallback)
# ---------------------------------------------------------------------------


async def run_browser_probe(
    url: str,
    checks: Sequence[str] | None = None,
    *,
    timeout_s: float = 10.0,
    fetcher: Any | None = None,
) -> dict[str, Any]:
    """Optional HTTP GET probe standing in for a real browser.

    Without a browser only HTTP-level facts exist: a 2xx response passes,
    ``network_5xx`` fails on 5xx, ``console_error`` is recorded as unverified.
    ``fetcher`` is an injectable async/sync callable ``(url, timeout_s) -> dict``
    returning at least ``{"status": int, "text": str}`` (tests use it as a stub).
    """
    started = time.monotonic()
    wanted = [str(item) for item in (checks or [])]

    async def _fetch() -> dict[str, Any]:
        if fetcher is not None:
            result = fetcher(url, timeout_s)
            if asyncio.iscoroutine(result):
                result = await result
            if not isinstance(result, Mapping):
                raise ProbeError(f"fetcher returned {type(result).__name__}")
            return dict(result)
        try:
            import httpx
        except ImportError as exc:  # pragma: no cover - httpx is a core dependency
            raise ProbeError(f"httpx unavailable: {exc}") from exc
        async with httpx.AsyncClient(follow_redirects=True, timeout=float(timeout_s)) as client:
            response = await client.get(url)
            return {"status": response.status_code, "text": response.text[:20_000]}

    base: dict[str, Any] = {
        "id": "browser",
        "type": "browser",
        "required": False,
        "cmd": None,
        "source": "host",
        "artifact_ref": None,
        "missing_blob": False,
        "url": url,
        "checks": wanted,
    }
    try:
        fetched = await asyncio.wait_for(_fetch(), timeout=max(1.0, float(timeout_s) + 2.0))
    except TimeoutError:
        excerpt = f"browser probe timed out for {url}"
        return {
            **base,
            "status": "fail",
            "exit_code": None,
            "duration_ms": _ms(started),
            "log_digest": _digest(excerpt),
            "excerpt": excerpt,
            "failure_class": "infra",
            "reason": "timeout",
            "http_status": None,
            "warning": True,
        }
    except Exception as exc:  # noqa: BLE001 - browser unavailable is an optional warning
        excerpt = f"browser probe unavailable for {url}: {exc}"
        return {
            **base,
            "status": "fail",
            "exit_code": None,
            "duration_ms": _ms(started),
            "log_digest": _digest(excerpt),
            "excerpt": excerpt,
            "failure_class": "infra",
            "reason": "unavailable",
            "http_status": None,
            "warning": True,
        }
    status_code = int(fetched.get("status") or 0)
    body = str(fetched.get("text") or "")
    check_map: dict[str, Any] = {}
    failures: list[str] = []
    for name in wanted:
        lowered = name.lower()
        if lowered == "network_5xx":
            ok = 0 < status_code < 500
            check_map[name] = {"ok": ok, "http_status": status_code}
            if not ok:
                failures.append(name)
        elif lowered == "console_error":
            check_map[name] = {"ok": None, "reason": "no_browser_console", "unverified": True}
        else:
            check_map[name] = {"ok": None, "reason": "not_supported_by_http_probe"}
    if not (200 <= status_code < 400):
        failures.append(f"http_status_{status_code}")
    ok = not failures
    excerpt = _truncate(
        f"browser probe {url} http={status_code} checks={wanted} failures={failures}\n"
        f"{body[:1500]}",
        MAX_EXCERPT_CHARS,
    )
    return {
        **base,
        "status": "pass" if ok else "fail",
        "exit_code": None,
        "duration_ms": _ms(started),
        "log_digest": _digest(f"{status_code}:{body}"),
        "excerpt": excerpt,
        "failure_class": None if ok else "infra",
        "reason": None if ok else "http_check_failed",
        "http_status": status_code,
        "check_results": check_map,
        "warnings": failures if ok else [],
        "warning": not ok,
    }


# ---------------------------------------------------------------------------
# runner
# ---------------------------------------------------------------------------


def _infra_item(check: Check, message: str, *, duration_ms: int = 0) -> dict[str, Any]:
    excerpt = _truncate(message, MAX_EXCERPT_CHARS)
    return {
        "id": check.id,
        "type": check.type,
        "status": "fail",
        "exit_code": None,
        "duration_ms": duration_ms,
        "log_digest": _digest(excerpt),
        "excerpt": excerpt,
        "artifact_ref": None,
        "failure_class": "infra",
        "missing_blob": False,
        "cmd": check.cmd,
        "source": check.source,
        "reason": "probe_error",
    }


def _finalize_result(check: Check, required: bool, item: Mapping[str, Any]) -> dict[str, Any]:
    out = dict(item)
    out["id"] = check.id
    out["type"] = check.type if check.type in {"diff_scope", "command", "probe"} else "command"
    out["required"] = bool(required)
    out["cmd"] = None if check.type == "diff_scope" else check.cmd
    out["source"] = check.source
    out["exit_code"] = out.get("exit_code")
    out["duration_ms"] = int(out.get("duration_ms") or 0)
    excerpt = out.get("excerpt") or ""
    out["excerpt"] = str(excerpt)
    if not out.get("log_digest"):
        out["log_digest"] = _digest(str(excerpt))
    out["artifact_ref"] = out.get("artifact_ref")
    out["missing_blob"] = False
    status = str(out.get("status") or "fail").strip().lower()
    out["status"] = status
    if status != "pass" and not out.get("failure_class"):
        out["failure_class"] = classify_failure(check, out)
    if status == "pass":
        out["failure_class"] = None
    for key in _RESULT_KEYS:
        out.setdefault(key, None)
    return out


async def _run_one_check(
    cwd: str | Path,
    check: Check,
    required: bool,
    base_sha: str | None,
    tree_sha: str | None,
) -> dict[str, Any]:
    try:
        if check.type == "diff_scope":
            item = await asyncio.to_thread(run_diff_scope_probe, cwd, check, base_sha, tree_sha)
        else:
            timeout = (
                float(check.timeout_s) if check.timeout_s else DEFAULT_COMMAND_TIMEOUT_S
            )
            item = await run_command_probe(cwd, check.id, check.cmd or "", timeout_s=timeout)
            item["type"] = check.type if check.type in {"command", "probe"} else "command"
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001 - probe crash is infra evidence
        item = _infra_item(check, f"probe raised {type(exc).__name__}: {exc}")
    return _finalize_result(check, required, item)


def _browser_result_item(item: Mapping[str, Any], required: bool = False) -> dict[str, Any]:
    out = dict(item)
    out["id"] = str(out.get("id") or "browser")
    out["type"] = "browser"
    out["required"] = bool(required)
    out["cmd"] = None
    out["source"] = str(out.get("source") or "host")
    out["exit_code"] = out.get("exit_code")
    out["duration_ms"] = int(out.get("duration_ms") or 0)
    out.setdefault("log_digest", _digest(str(out.get("excerpt") or "")))
    out.setdefault("artifact_ref", None)
    out.setdefault("missing_blob", False)
    out.setdefault("status", "fail")
    out.setdefault("excerpt", "")
    for key in _RESULT_KEYS:
        out.setdefault(key, None)
    return out


async def run_probes(
    cwd: str | Path,
    contract: AcceptanceContract | Mapping[str, Any] | str,
    base_sha: str | None,
    tree_sha: str | None,
    *,
    max_parallel: int = 4,
    total_seconds: float = 600.0,
) -> list[dict[str, Any]]:
    """Run all ``required`` / ``optional`` checks of ``contract`` concurrently.

    ``max_parallel`` caps how many probes run at once; when ``total_seconds``
    elapses every unfinished check is reported as ``status=fail`` with
    ``failure_class=infra, reason=total_timeout`` (never silently dropped).
    Results keep the contract order (``required`` first, then ``optional``, then
    an optional enabled browser probe).
    """
    parsed = AcceptanceContract.from_dict(contract)
    entries: list[tuple[Check | None, bool]] = [
        *((check, True) for check in parsed.required),
        *((check, False) for check in parsed.optional),
    ]
    browser_cfg = parsed.browser or {}
    browser_enabled = bool(browser_cfg.get("enabled") and browser_cfg.get("url"))
    if browser_enabled:
        entries.append((None, False))

    semaphore = asyncio.Semaphore(max(1, int(max_parallel)))
    tasks: list[tuple[Check | None, bool, asyncio.Task[dict[str, Any]]]] = []

    async def _guarded(check: Check, required: bool) -> dict[str, Any]:
        async with semaphore:
            return await _run_one_check(cwd, check, required, base_sha, tree_sha)

    async def _guarded_browser() -> dict[str, Any]:
        async with semaphore:
            item = await run_browser_probe(
                str(browser_cfg.get("url")),
                list(browser_cfg.get("checks") or []),
                timeout_s=float(browser_cfg.get("timeout_s") or 10.0),
            )
            return _browser_result_item(item, required=False)

    try:
        for check, required in entries:
            if check is None:
                tasks.append((None, required, asyncio.create_task(_guarded_browser())))
            else:
                tasks.append((check, required, asyncio.create_task(_guarded(check, required))))
        if tasks:
            _done, pending = await asyncio.wait(
                [task for _, _, task in tasks], timeout=max(0.0, float(total_seconds))
            )
        else:
            pending = set()
        for _, _, task in tasks:
            if task in pending:
                task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        results: list[dict[str, Any]] = []
        timeout_excerpt = (
            f"verification total timeout ({total_seconds}s) exceeded; check not completed"
        )
        for check, required, task in tasks:
            if check is None:
                if task in pending:
                    results.append(
                        _browser_result_item(
                            {
                                "id": "browser",
                                "status": "fail",
                                "failure_class": "infra",
                                "reason": "total_timeout",
                                "duration_ms": int(float(total_seconds) * 1000),
                                "log_digest": _digest(timeout_excerpt),
                                "excerpt": timeout_excerpt,
                            }
                        )
                    )
                    continue
                try:
                    results.append(_browser_result_item(task.result()))
                except Exception as exc:  # noqa: BLE001 - optional probe crash never fails a verdict
                    results.append(
                        _browser_result_item(
                            {
                                "id": "browser",
                                "status": "fail",
                                "failure_class": "infra",
                                "reason": "probe_error",
                                "excerpt": f"browser probe raised {type(exc).__name__}: {exc}",
                            }
                        )
                    )
                continue
            if task in pending:
                item = {
                    "id": check.id,
                    "type": check.type,
                    "status": "fail",
                    "exit_code": None,
                    "duration_ms": int(float(total_seconds) * 1000),
                    "log_digest": _digest(timeout_excerpt),
                    "excerpt": timeout_excerpt,
                    "artifact_ref": None,
                    "failure_class": "infra",
                    "missing_blob": False,
                    "cmd": check.cmd,
                    "source": check.source,
                    "reason": "total_timeout",
                }
                results.append(_finalize_result(check, required, item))
                continue
            try:
                results.append(task.result())
            except Exception as exc:  # noqa: BLE001 - never let one check drop the batch
                results.append(
                    _finalize_result(
                        check,
                        required,
                        _infra_item(check, f"probe task raised {type(exc).__name__}: {exc}"),
                    )
                )
        return results
    finally:
        for _, _, task in tasks:
            if not task.done():
                task.cancel()


__all__ = [
    "DEFAULT_COMMAND_TIMEOUT_S",
    "DEFAULT_MAX_FILE_BYTES",
    "DEFAULT_MAX_OUTPUT",
    "NotGitRepository",
    "ProbeError",
    "git_changed_files",
    "git_repo_root",
    "glob_match",
    "is_git_worktree",
    "run_browser_probe",
    "run_command_probe",
    "run_diff_scope_probe",
    "run_probes",
    "snapshot_tree",
    "validate_diff_scope",
]
