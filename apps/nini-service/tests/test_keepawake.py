"""`keepawake.SleepGuard`: the OS sleep assertion behind the 24H routine contract.

Pure unit tests — no process is ever started: `command=` and `spawn=` are the
seams the guard exposes for exactly this reason.
"""

from __future__ import annotations

import shutil
import sys
from typing import Any

import nini_service.keepawake as keepawake
from nini_service.keepawake import SleepGuard


class FakeProc:
    """Stands in for `subprocess.Popen`: records `terminate()` and its exit."""

    def __init__(self, *, exit_code: int | None = None) -> None:
        self.exit_code = exit_code
        self.terminated = 0

    def poll(self) -> int | None:
        return self.exit_code

    def terminate(self) -> None:
        self.terminated += 1
        if self.exit_code is None:
            self.exit_code = 0


class Spawns:
    """A `spawn` seam that hands out FakeProcs and counts calls."""

    def __init__(self, *, exit_code: int | None = None) -> None:
        self.argv: list[list[str]] = []
        self.procs: list[FakeProc] = []
        self._exit_code = exit_code

    def __call__(self, cmd: list[str]) -> Any:
        self.argv.append(list(cmd))
        proc = FakeProc(exit_code=self._exit_code)
        self.procs.append(proc)
        return proc


def _guard(**kwargs: Any) -> tuple[SleepGuard, Spawns]:
    spawns = Spawns(**{k: kwargs.pop(k) for k in ("exit_code",) if k in kwargs})
    guard = SleepGuard(command=kwargs.pop("command", lambda: ["caffeinate", "-i"]), spawn=spawns)
    return guard, spawns


def test_sync_true_holds_exactly_one_assertion() -> None:
    guard, spawns = _guard()
    assert guard.held is False

    guard.sync(True)
    assert guard.held is True
    assert len(spawns.argv) == 1
    assert spawns.argv[0] == ["caffeinate", "-i"]

    # Every scheduler tick syncs again; a live holder is not replaced.
    guard.sync(True)
    guard.sync(True)
    assert len(spawns.argv) == 1
    assert guard.held is True


def test_sync_false_releases_and_is_idempotent() -> None:
    guard, spawns = _guard()
    guard.sync(True)
    proc = spawns.procs[0]

    guard.sync(False)
    assert guard.held is False
    assert proc.terminated == 1

    # A second release (already-dropped assertion) touches nothing.
    guard.sync(False)
    assert proc.terminated == 1
    assert len(spawns.argv) == 1


def test_reacquire_after_release_spawns_a_new_holder() -> None:
    guard, spawns = _guard()
    guard.sync(True)
    guard.sync(False)
    guard.sync(True)
    assert guard.held is True
    assert len(spawns.argv) == 2


def test_a_dead_holder_is_rearmed_instead_of_trusted() -> None:
    guard, spawns = _guard(exit_code=1)  # exits immediately: poll() != None
    guard.acquire()
    assert guard.held is True
    # The holder died under us; the next sync must re-arm rather than report
    # an assertion that no longer exists.
    assert guard.acquire() is True
    assert len(spawns.argv) == 2


def test_no_backend_means_no_hold_and_no_retry_spam(caplog: Any) -> None:
    spawns = Spawns()
    guard = SleepGuard(command=lambda: None, spawn=spawns)
    with caplog.at_level("INFO", logger="nini.routines"):
        assert guard.acquire() is False
        assert guard.acquire() is False
    assert guard.held is False
    assert spawns.argv == []
    # The explanation is logged once per guard, not once per tick.
    assert sum("no sleep-assertion backend" in r.message for r in caplog.records) == 1


def test_a_failing_spawn_does_not_propagate() -> None:
    def boom(cmd: list[str]) -> Any:
        raise FileNotFoundError("caffeinate vanished")

    guard = SleepGuard(command=lambda: ["caffeinate"], spawn=boom)
    assert guard.acquire() is False
    assert guard.held is False


def test_default_command_is_darwin_caffeinate_bound_to_our_pid(monkeypatch: Any) -> None:
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(shutil, "which", lambda name: f"/usr/bin/{name}")
    cmd = keepawake._platform_command()
    assert cmd == ["/usr/bin/caffeinate", "-i", "-w", str(keepawake.os.getpid())]


def test_default_command_is_linux_systemd_inhibit_block(monkeypatch: Any) -> None:
    monkeypatch.setattr(sys, "platform", "linux")
    monkeypatch.setattr(shutil, "which", lambda name: f"/usr/bin/{name}")
    cmd = keepawake._platform_command()
    assert cmd is not None
    assert cmd[0] == "/usr/bin/systemd-inhibit"
    assert "--what=idle:sleep" in cmd
    assert "--mode=block" in cmd
    assert cmd[-2:] == ["sleep", "infinity"]


def test_default_command_is_none_when_platform_or_binary_is_missing(monkeypatch: Any) -> None:
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(shutil, "which", lambda name: None)
    assert keepawake._platform_command() is None
    monkeypatch.setattr(sys, "platform", "freebsd14")
    assert keepawake._platform_command() is None
