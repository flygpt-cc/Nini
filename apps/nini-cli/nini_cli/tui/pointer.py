"""Mouse-pointer shape through OSC 22, written only on state *changes*.

Terminals do not let Textual draw a cursor shape, but most modern ones accept
OSC 22::

    ESC ] 22 ; pointer ESC \\      # hand / "this is clickable"
    ESC ] 22 ; text    ESC \\      # I-beam / "you can type here"
    ESC ] 22 ; default ESC \\      # restore the usual arrow

Supported by iTerm2 3.5+, Ghostty, kitty, foot, WezTerm and xterm 367+;
Apple Terminal and Alacritty ignore the sequence (no side effects).  It is
written through Textual's driver, never ``print`` — a headless or redirected
driver simply swallows it.

The state machine is process-wide (one :class:`PointerCursor` per app): moving
inside the same *kind* of target must not write anything, and leaving a
clickable / editable thing (or losing focus, opening a modal, exiting) always
restores ``default``.

**Invariant:** a text input is ``text`` (I-beam), never ``pointer``.  A hand on
an input reads as "this will open something", which is a lie: a click puts a
caret in it.
"""

from __future__ import annotations

from typing import Any

POINTER_SEQUENCE = "\x1b]22;pointer\x1b\\"
TEXT_SEQUENCE = "\x1b]22;text\x1b\\"
DEFAULT_SEQUENCE = "\x1b]22;default\x1b\\"

SHAPES: tuple[str, ...] = ("default", "pointer", "text")
_SEQUENCES = {
    "default": DEFAULT_SEQUENCE,
    "pointer": POINTER_SEQUENCE,
    "text": TEXT_SEQUENCE,
}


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
        self.shape = "default"
        """The shape currently requested from the terminal."""
        self.writes: list[str] = []
        """Every escape actually attempted (tests read this)."""

    @property
    def on(self) -> bool:
        """True while any non-default shape (pointer or text) is active."""

        return self.shape != "default"

    def set_shape(self, app: Any, shape: str) -> bool:
        """Ask for ``shape``; returns True when it changed."""

        if shape not in _SEQUENCES:
            shape = "default"
        if shape == self.shape:
            return False
        self.shape = shape
        sequence = _SEQUENCES[shape]
        self.writes.append(sequence)
        _write(app, sequence)
        return True

    def set(self, app: Any, on: bool) -> bool:
        """Back-compat helper: pointer (``on``) / default."""

        return self.set_shape(app, "pointer" if on else "default")

    def set_text(self, app: Any) -> bool:
        """I-beam for a text input."""

        return self.set_shape(app, "text")

    def reset(self, app: Any) -> bool:
        """Restore the default shape (idempotent)."""

        return self.set_shape(app, "default")

    @property
    def last(self) -> str | None:
        return self.writes[-1] if self.writes else None


__all__ = [
    "DEFAULT_SEQUENCE",
    "POINTER_SEQUENCE",
    "SHAPES",
    "TEXT_SEQUENCE",
    "PointerCursor",
]
