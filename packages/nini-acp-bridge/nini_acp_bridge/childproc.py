"""Track and reap the ACP child process so no agent survives its bridge.

The bridge owns exactly one ACP agent process (and, for CLI agents, whatever that
process spawned: a WorkBuddy/CodeBuddy login helper, an opencode subagent, ...).
Two failures used to leave those behind:

* a bridge killed with ``SIGTERM``/``SIGINT`` never ran its shutdown path, so a
  ``codebuddy --acp`` child kept running with ``PPID=1`` and kept re-initiating a
  browser login every few minutes;
* the pid was not written anywhere, so the next bridge (or an operator) had no
  way to find the orphan.

This module is the small, side-effect-free half of the fix:

* :func:`write_child_pid` / :func:`read_child_pid` / :func:`clear_child_pid`
  maintain ``<state-dir>/child.pid`` (JSON: ``pid``, ``cmdline``, ``at``);
* :func:`kill_stale_child` reaps an orphan recorded by a previous bridge — but
  **only** when ``ps`` says that pid really is the same ``--acp`` command, so a
  recycled pid can never make the bridge kill an innocent process.

The actual "SIGTERM the group, then SIGKILL" during a live shutdown lives in
:mod:`nini_acp_bridge.transport` (it needs the asyncio child handle).
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import shlex
import signal
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger("nini_acp_bridge.childproc")

CHILD_PID_FILE = "child.pid"
"""``<state-dir>/child.pid``: the ACP child this bridge last spawned."""

CHILD_TERM_GRACE = 3.0
"""SIGTERM → SIGKILL budget while reaping an orphan at startup."""

ACP_MARKER = "--acp"
"""Every CLI ACP agent is started with this flag; the orphan check requires it."""


@dataclass(frozen=True)
class ChildRecord:
    """One ``child.pid`` entry: sufficiently identified to be killed safely."""

    pid: int
    cmdline: str
    at: float

    @property
    def started_at(self) -> str:
        return time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(self.at))


def child_pid_path(state_dir: str | Path) -> Path:
    return Path(state_dir).expanduser() / CHILD_PID_FILE


def write_child_pid(state_dir: str | Path, pid: int, cmdline: str) -> None:
    """Record the ACP child (atomic replace: a crash never leaves half a JSON)."""
    path = child_pid_path(state_dir)
    payload = {"pid": int(pid), "cmdline": cmdline, "at": time.time()}
    target = path.with_suffix(".tmp")
    with contextlib.suppress(OSError):
        path.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(target, path)


def read_child_pid(state_dir: str | Path) -> ChildRecord | None:
    """The recorded child, or ``None`` (missing / unreadable / legacy plain int)."""
    path = child_pid_path(state_dir)
    try:
        raw = path.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        with contextlib.suppress(ValueError):
            return ChildRecord(pid=int(raw), cmdline="", at=0.0)
        return None
    if isinstance(data, int):
        return ChildRecord(pid=data, cmdline="", at=0.0)
    if not isinstance(data, dict):
        return None
    try:
        pid = int(data.get("pid"))
    except (TypeError, ValueError):
        return None
    cmdline = str(data.get("cmdline") or "")
    try:
        at = float(data.get("at") or 0.0)
    except (TypeError, ValueError):
        at = 0.0
    return ChildRecord(pid=pid, cmdline=cmdline, at=at)


def clear_child_pid(state_dir: str | Path, *, pid: int | None = None) -> None:
    """Drop the record — but only if it still points at *pid* (when given).

    A guarded clear keeps a slow shutdown from deleting the record of a child
    that was spawned in the meantime by a restart.
    """
    path = child_pid_path(state_dir)
    if pid is not None:
        record = read_child_pid(state_dir)
        if record is not None and record.pid != pid:
            return
    with contextlib.suppress(OSError):
        path.unlink()


# --------------------------------------------------------------------- process
def process_alive(pid: int) -> bool:
    if pid <= 1:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True  # someone else's process: alive, but not ours to touch
    state = _process_state(pid)
    return state is None or not state.startswith("Z")


def process_command(pid: int) -> str | None:
    """``ps -o command= -p <pid>`` (``None`` when the pid is gone)."""
    try:
        done = subprocess.run(
            ["ps", "-ww", "-o", "command=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):  # pragma: no cover - no ps
        return None
    text = (done.stdout or "").strip()
    return text or None


def _process_state(pid: int) -> str | None:
    try:
        done = subprocess.run(
            ["ps", "-ww", "-o", "stat=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):  # pragma: no cover - no ps
        return None
    text = (done.stdout or "").strip()
    return text or None


def _basenames(tokens: list[str]) -> set[str]:
    return {Path(token).name for token in tokens if token and not token.startswith("-")}


def same_acp_command(expected: str, actual: str) -> bool:
    """True when the running *actual* command line is the agent we recorded.

    Compared against the ``ps`` line observed at spawn time, not against the
    configured command: ``workbuddy-cli.sh --acp`` ``exec``s the real binary, so
    the child's ``ps`` line is ``codebuddy --acp`` while our command is the
    wrapper. A recycled pid (``sleep 30``, ``node server.js``) has no ``--acp``
    token, which is what keeps this from killing an innocent process.
    """
    try:
        expected_parts = shlex.split(expected or "")
        actual_parts = shlex.split(actual or "")
    except ValueError:
        return False
    if not expected_parts or not actual_parts:
        return False
    if ACP_MARKER not in actual_parts:
        return False
    if " ".join(expected_parts) == " ".join(actual_parts):
        return True  # the same command line as when it was spawned
    # A wrapper that exec'd a binary (or a new argv[0] path): the program name is
    # still a shared, non-flag token.
    return bool(_basenames(expected_parts) & _basenames(actual_parts))


def signal_group(pid: int, sig: int) -> bool:
    """Signal the child's own process group (it is a session leader)."""
    try:
        pgid = os.getpgid(pid)
    except (ProcessLookupError, PermissionError):
        return False
    if pgid == os.getpgrp():
        # Not a group leader after all: never signal our *own* group.
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.kill(pid, sig)
            return True
        return False
    try:
        os.killpg(pgid, sig)
    except (ProcessLookupError, PermissionError):
        return False
    return True


def terminate_group(pid: int, *, grace: float = CHILD_TERM_GRACE) -> bool:
    """SIGTERM the group, wait *grace* seconds, then SIGKILL. Blocking (startup)."""
    if not signal_group(pid, signal.SIGTERM):
        return False
    deadline = time.monotonic() + max(0.0, grace)
    while time.monotonic() < deadline:
        if not process_alive(pid):
            break
        time.sleep(0.05)
    if process_alive(pid):
        log.warning("ACP child pid=%s ignored SIGTERM for %.0fs; sending SIGKILL", pid, grace)
        signal_group(pid, signal.SIGKILL)
    return True


def kill_stale_child(
    state_dir: str | Path,
    expected_cmdline: str | None = None,
    *,
    grace: float = CHILD_TERM_GRACE,
) -> int | None:
    """Reap the child recorded by a previous bridge, if it really is our agent.

    Returns the pid that was killed (``None`` when there was nothing to do).
    The record is always dropped: a pid that is gone, that belongs to someone
    else, or that no longer matches the ACP command is useless to the next run.
    """
    record = read_child_pid(state_dir)
    if record is None:
        return None
    if record.pid == os.getpid() or not process_alive(record.pid):
        clear_child_pid(state_dir, pid=record.pid)
        return None
    actual = process_command(record.pid)
    candidates = [item for item in (record.cmdline, expected_cmdline or "") if item.strip()]
    if actual is None or not any(same_acp_command(item, actual) for item in candidates):
        log.info(
            "not reaping pid %s left in %s: %r is not the recorded ACP agent",
            record.pid,
            child_pid_path(state_dir),
            actual,
        )
        clear_child_pid(state_dir, pid=record.pid)
        return None
    log.warning(
        "reaping orphaned ACP child pid=%s started %s (%s)",
        record.pid,
        record.started_at,
        actual,
    )
    terminate_group(record.pid, grace=grace)
    clear_child_pid(state_dir, pid=record.pid)
    return record.pid


__all__ = [
    "ACP_MARKER",
    "CHILD_PID_FILE",
    "CHILD_TERM_GRACE",
    "ChildRecord",
    "child_pid_path",
    "clear_child_pid",
    "kill_stale_child",
    "process_alive",
    "process_command",
    "read_child_pid",
    "same_acp_command",
    "signal_group",
    "terminate_group",
    "write_child_pid",
]
