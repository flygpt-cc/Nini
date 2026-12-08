"""The running marker: one cell that spins while something is live.

Design §4 gives the ``running`` token two shapes: ``●`` at rest and ``⠋…`` while
it moves.  This module is the single source of that animation — pure functions
of ``(tick, tty, color)`` plus a clock, so a test can advance the tick by hand
and a caller can degrade to the static dot on a pipe.

Why a separate module: the marker is painted by very different surfaces (the
turn status line, the folded run header, the subagent / background tails, the
steer chips).  They must all walk the *same* eight frames at the *same* pace,
and none of them should own a timer of its own — the app already ticks at 10
fps while a turn runs (``app._tick_turn``) and pumps a motion timer for the
loading rows (``app._tick_motion``).

The frame advances once per :data:`FRAME_MS` of wall clock, sampled by those
existing 100 ms ticks: ~8 frames a second, which is the deliberate middle
ground between "obviously moving" and "not one reflow per frame".

Degradation (§3 of the motion brief): a pipe, ``NO_COLOR`` or ``TERM=dumb``
gets the static ``●`` instead of a stream of braille — a redirected log must
never fill with control characters.  Colour is not decided here; callers paint
the glyph with ``token_ink("running")`` (brand), exactly as before.

Composer rail: **deleted, not ported** (2026-12-08, docs/brand/COMPOSER.md).
The input card no longer draws a left rail whose pulse would have lived here;
its active state is one whole-box border painted by ``PromptArea`` CSS (edge →
brand → faint), which a terminal shows as a still colour.  There is therefore
no composer animation constant in this module — do not add one back.
"""

from __future__ import annotations

import os
import sys
import time
from collections.abc import Callable

FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧"
"""Eight-frame braille spinner, one cell wide."""

STATIC = "●"
"""Design §4's resting ``running`` mark — used wherever motion is off."""

FRAME_MS = 125
"""One marker frame (~8 fps), sampled by the 100 ms UI tick."""

_CLOCK: Callable[[], float] = time.monotonic
"""Wall clock in seconds; swappable so tests drive the frame deterministically."""


def frame(tick: int) -> str:
    """``tick`` → one of :data:`FRAMES`; a negative / stale tick shows frame 0.

    The modulo is the loop (``8 → 0``); clamping the negative case keeps a
    clock that went backwards from painting a random frame.
    """

    return FRAMES[max(0, int(tick)) % len(FRAMES)]


def running_marker(tick: int, *, tty: bool, color: bool) -> str:
    """The marker for ``tick`` — the braille frame on a terminal, else ``●``.

    ``color`` is the ``NO_COLOR`` decision: the brief groups it with "not a
    terminal" because both mean "this output may end up in a log".
    """

    if not tty or not color:
        return STATIC
    return frame(tick)


def tick_at(now: float) -> int:
    """Monotonic seconds → the frame index for that instant (never negative)."""

    return int(max(0.0, float(now)) * 1000.0) // FRAME_MS


def tick(now: float | None = None) -> int:
    """The current frame index from the process clock (or ``now`` in seconds)."""

    return tick_at(_CLOCK() if now is None else now)


def tty_enabled() -> bool:
    """True only for a real terminal that is not ``TERM=dumb``."""

    try:
        if not sys.stdout.isatty():
            return False
    except (AttributeError, ValueError):  # no stdout / closed under a daemon
        return False
    return os.environ.get("TERM", "").strip().lower() != "dumb"


def color_enabled() -> bool:
    """True unless ``NO_COLOR`` is set (the same rule the rest of the CLI uses)."""

    return not os.environ.get("NO_COLOR")


def marker_at(now: float | None = None) -> str:
    """The marker for ``now`` (seconds) under the process's tty/colour settings."""

    return running_marker(tick(now), tty=tty_enabled(), color=color_enabled())


def set_clock(clock: Callable[[], float]) -> None:
    """Swap the process clock (tests only; pass ``time.monotonic`` to restore)."""

    global _CLOCK
    _CLOCK = clock


__all__ = [
    "FRAMES",
    "FRAME_MS",
    "STATIC",
    "color_enabled",
    "frame",
    "marker_at",
    "running_marker",
    "set_clock",
    "tick",
    "tick_at",
    "tty_enabled",
]
