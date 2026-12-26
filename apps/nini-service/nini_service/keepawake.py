"""Hold an OS sleep assertion while the routine scheduler has work to do.

`docs/ROUTINES.md`: a routine only fires if the machine is awake at its slot.
The daemon cannot make a sleeping laptop run code, but it can refuse to *offer*
to sleep while at least one routine is enabled — that is the 24H contract, and
the assertion is dropped again the moment the last routine is disabled or
deleted, so a daemon with no routines costs no battery.

The guard is a child process the OS already understands:

* macOS — `caffeinate -i -w <our pid>` (`PreventUserIdleSystemSleep`, dies with
  us; we also terminate it explicitly to release).
* Linux — `systemd-inhibit --what=idle:sleep --mode=block sleep infinity`.
* anywhere else (or when the binary is missing) — a no-op that logs once. A
  missing back-end must never stop the daemon from booting.
"""

from __future__ import annotations

import contextlib
import logging
import os
import shutil
import subprocess
import sys
from collections.abc import Callable
from typing import Any

log = logging.getLogger("nini.routines")

Spawn = Callable[[list[str]], Any]


def _platform_command() -> list[str] | None:
    """The platform's "stay awake" command, or None when there is none."""
    if sys.platform == "darwin":
        exe = shutil.which("caffeinate")
        return [exe, "-i", "-w", str(os.getpid())] if exe else None
    if sys.platform.startswith("linux"):
        exe = shutil.which("systemd-inhibit")
        if exe is None:
            return None
        return [
            exe,
            "--what=idle:sleep",
            "--who=nini",
            "--why=enabled routines",
            "--mode=block",
            "sleep",
            "infinity",
        ]
    return None


def _default_command() -> list[str] | None:
    """The command lookup `SleepGuard` uses; the test suite replaces this hook."""
    return _platform_command()


def _spawn_detached(cmd: list[str]) -> Any:
    """Start the assertion holder outside our process group and stdout."""
    return subprocess.Popen(  # noqa: S603 - argv is built here, never from input
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )


class SleepGuard:
    """One sleep assertion, ref-counted by *state* rather than by callers.

    `sync(enabled)` is the only knob: the scheduler calls it on every tick with
    "are there enabled routines?", so a routine created in the console or
    disabled in the CLI raises/drops the assertion within one tick and no route
    has to remember to tell us. `acquire`/`release` stay idempotent.
    """

    def __init__(
        self,
        *,
        spawn: Spawn | None = None,
        command: Callable[[], list[str] | None] | None = None,
    ) -> None:
        self._spawn: Spawn = spawn or _spawn_detached
        # Chosen lazily through the module-level lookup (not a bound default):
        # the test suite replaces `_default_command` so no run spawns a holder.
        self._command = command
        self._proc: Any | None = None
        self._held = False
        self._warned = False

    @property
    def held(self) -> bool:
        return self._held

    def sync(self, enabled: bool) -> None:
        if enabled:
            self.acquire()
        else:
            self.release()

    def acquire(self) -> bool:
        """Hold the assertion. True when it is (now) held."""
        if self._held:
            poll = getattr(self._proc, "poll", None)
            if poll is None or poll() is None:
                return True
            # The holder died under us (`caffeinate` killed, systemd gone):
            # re-arm instead of believing an assertion we no longer have.
            log.warning("routines: sleep assertion holder exited; re-arming")
            self._proc, self._held = None, False
        cmd = (self._command or _default_command)()
        if cmd is None:
            if not self._warned:
                self._warned = True
                log.info(
                    "routines: no sleep-assertion backend on this platform; "
                    "24H firing is not guaranteed while the machine sleeps"
                )
            return False
        try:
            self._proc = self._spawn(cmd)
        except Exception as exc:  # noqa: BLE001 - a busy box must still boot
            log.warning(
                "routines: sleep assertion failed to start (%s); "
                "24H firing is not guaranteed while the machine sleeps",
                exc,
            )
            return False
        self._held = True
        log.info("routines: sleep assertion held (%s)", " ".join(cmd))
        return True

    def release(self) -> None:
        if not self._held and self._proc is None:
            return
        proc, self._proc = self._proc, None
        self._held = False
        if proc is not None:
            with contextlib.suppress(Exception):
                proc.terminate()
        log.info("routines: sleep assertion released")
