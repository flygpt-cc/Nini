"""Mouse-pointer shape through OSC 22, written only on state *changes*.

Terminals do not let Textual draw a cursor shape, but most modern ones accept
OSC 22::

    ESC ] 22 ; pointer ESC \\      # hand / "this is clickable"
    ESC ] 22 ; default ESC \\      # restore the usual arrow

Supported by iTerm2 3.5+, Ghostty, kitty, foot, WezTerm and xterm 367+;
Apple Terminal and Alacritty ignore the sequence (no side effects).  It is
written through Textual's driver, never ``print`` — a headless or redirected
driver simply swallows it.

The state machine is process-wide (one :class:`PointerCursor` per app): moving
inside the same clickable row must not write anything, and leaving a clickable
thing (or losing focus, opening a modal, exiting) always restores ``default``.
"""

from __future__ import annotations

from typing import Any

POINTER_SEQUENCE = "\x1b]22;pointer\x1b\\"
DEFAULT_SEQUENCE = "\x1b]22;default\x1b\\"


def _write(app: Any, sequence: str) -> None:
    """Best-effort driver write; never raise into the event loop."""

    driver = getattr(app, "_driver", None) or getattr(app, "driver", None)
    write = getattr(driver, "write", None)
    if not callable(write):
        return
    try:
        write(sequence)
    except Exception:  # noqa: BLE001 — a cosmetic escape must not kill the TUI
        return


class PointerCursor:
    """Tracks the last shape we asked for and emits only on flips."""

    def __init__(self) -> None:
        self.on = False
        """True while we have asked the terminal for the pointer shape."""
        self.writes: list[str] = []
        """Every escape actually attempted (tests read this)."""

    def set(self, app: Any, on: bool) -> bool:
        """Ask for pointer (``on``) / default; returns True when it changed."""

        on = bool(on)
        if on == self.on:
            return False
        self.on = on
        sequence = POINTER_SEQUENCE if on else DEFAULT_SEQUENCE
        self.writes.append(sequence)
        _write(app, sequence)
        return True

    def reset(self, app: Any) -> bool:
        """Restore the default shape (idempotent)."""

        return self.set(app, False)

    @property
    def last(self) -> str | None:
        return self.writes[-1] if self.writes else None


__all__ = [
    "DEFAULT_SEQUENCE",
    "POINTER_SEQUENCE",
    "PointerCursor",
]
