"""T1088 / T1095 — lock table recycling and the forked claim holder.

T1088: ``_PATH_LOCKS`` kept a strong ``threading.Lock`` per path forever. It is
now a weak-value map (same lock while anyone holds it, collected once the last
reference drops), under the existing writer lock.

T1095: ``O_CLOEXEC`` only closes a claim fd across ``exec``; a bare
``os.fork()`` shares the open file description. A child that outlives the parent
would keep the ``flock`` -> the next daemon reports a zombie ``foreign_writer``.
``os.register_at_fork`` closes the inherited claim fds in the child, so the
kernel releases the lock with the parent (the liveness oracle stays flock).
"""

from __future__ import annotations

import gc
import json
import logging
import os
import signal
import subprocess
import sys
import time
import weakref
from pathlib import Path

import pytest
from nini_adapter import session_cache

_FORK_HOLDER = r"""
import os, sys, time
from pathlib import Path
from nini_adapter.session_cache import SessionMetaCache

path, child_file = sys.argv[1], Path(sys.argv[2])
cache = SessionMetaCache(path)
cache.set_pin("ses_parent", pinned_at="2026-12-14T00:00:00Z")
pid = os.fork()
if pid == 0:
    child_file.write_text(str(os.getpid()), encoding="utf-8")
    time.sleep(30)
    os._exit(0)
os._exit(0)
"""


def test_path_locks_are_recycled_once_unreferenced(tmp_path: Path) -> None:
    path = tmp_path / "agent_sessions.json"
    key = os.path.abspath(str(path))
    lock = session_cache._path_lock(path)  # noqa: SLF001 - the table under test
    ref = weakref.ref(lock)
    assert session_cache._path_lock(path) is lock  # noqa: SLF001 - same path, one lock
    del lock
    gc.collect()
    assert ref() is None, "an idle path lock must not stay in the table forever"
    assert key not in session_cache._PATH_LOCKS  # noqa: SLF001 - the table under test
    fresh = session_cache._path_lock(path)  # noqa: SLF001
    assert fresh is not None


def test_the_same_path_never_hands_out_two_live_locks(tmp_path: Path) -> None:
    path = tmp_path / "agent_sessions.json"
    first = session_cache._path_lock(path)  # noqa: SLF001
    second = session_cache._path_lock(path)  # noqa: SLF001
    assert first is second
    # ...while a reference is alive, every caller sees that same lock object.
    others = [session_cache._path_lock(path) for _ in range(5)]  # noqa: SLF001
    assert all(item is first for item in others)


def test_a_forked_child_does_not_hold_a_zombie_claim(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    path = tmp_path / "agent_sessions.json"
    child_file = tmp_path / "child.pid"
    proc = subprocess.Popen(
        [sys.executable, "-c", _FORK_HOLDER, str(path), str(child_file)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    child_pid: int | None = None
    try:
        proc.wait(timeout=20)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not child_file.exists():
            time.sleep(0.02)
        assert child_file.exists(), "the forked child never started"
        child_pid = int(child_file.read_text(encoding="utf-8"))
        assert os.kill(child_pid, 0) is None, "the forked child should still be alive"

        caplog.set_level(logging.DEBUG, logger="nini_adapter.session_cache")
        cache = session_cache.SessionMetaCache(path)
        cache.set_pin("ses_next", pinned_at="2026-12-14T00:00:09Z")
        foreign = [
            record
            for record in caplog.records
            if getattr(record, "event", None) == session_cache.FOREIGN_WRITER_EVENT
        ]
        assert foreign == [], "the parent exited; its forked child must not hold the flock"
        claim = json.loads(session_cache.claim_path(path).read_text(encoding="utf-8"))
        assert claim["pid"] == os.getpid()
        stored = json.loads(path.read_text(encoding="utf-8"))["sessions"]
        assert "ses_next" in stored and "ses_parent" in stored
    finally:
        if child_pid is not None and child_pid > 0:
            try:
                os.kill(child_pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)
