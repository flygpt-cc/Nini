"""One-line stderr feedback for invocations that spend noticeable time waiting.

A local ``nini`` answers in tens of milliseconds; a remote or unreachable one
takes up to :data:`nini_cli.commands.status.PROBE_TIMEOUT` per probe. Silence
for that long reads as a hang, so after :data:`DELAY` seconds a single
``正在连接…`` line is written to **stderr**:

* never to stdout, so ``nini … --json`` stays parseable and pipes keep working;
* never for ``--json`` invocations, and never when stderr is not a terminal
  (``nini status > report.txt`` / CI logs stay clean);
* ``NINI_NO_PROGRESS=1`` turns it off for scripts that want byte-identical
  stderr.

The timer is a daemon thread that is cancelled by ``ctx.call_on_close`` when
the invocation ends, so a fast command never prints it and the process is never
kept alive by it.
"""

from __future__ import annotations

import os
import sys
import threading
from typing import IO

from nini_cli.i18n import t

#: How long a command may stay silent before the line appears. Below this a
#: local daemon has already answered; above it the user starts wondering.
DELAY = 0.4

#: ``NINI_NO_PROGRESS=1`` disables the line (scripts, snapshot tests).
ENV_OFF = "NINI_NO_PROGRESS"


class Connecting:
    """Delayed ``正在连接…`` line with an explicit lifecycle."""

    def __init__(
        self,
        *,
        delay: float = DELAY,
        stream: IO[str] | None = None,
        enabled: bool | None = None,
    ) -> None:
        self.delay = delay
        self._stream = stream
        self._enabled = wanted(stream) if enabled is None else enabled
        self._timer: threading.Timer | None = None
        self.fired = False

    def start(self) -> Connecting:
        if not self._enabled or self.delay <= 0:
            return self
        timer = threading.Timer(self.delay, self._fire)
        timer.daemon = True
        timer.start()
        self._timer = timer
        return self

    def stop(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _fire(self) -> None:
        self.fired = True
        stream = self._stream if self._stream is not None else sys.stderr
        try:
            stream.write(t("cli.progress.connecting") + "\n")
            stream.flush()
        except (OSError, ValueError):  # a closed/locked stream is not fatal
            pass


def wanted(stream: IO[str] | None = None, *, argv: list[str] | None = None) -> bool:
    """True when this invocation should get the delayed line."""

    if os.environ.get(ENV_OFF):
        return False
    if "--json" in (sys.argv[1:] if argv is None else argv):
        return False
    target = stream if stream is not None else sys.stderr
    try:
        return bool(target.isatty())
    except (AttributeError, ValueError):
        return False


__all__ = ["DELAY", "ENV_OFF", "Connecting", "wanted"]
