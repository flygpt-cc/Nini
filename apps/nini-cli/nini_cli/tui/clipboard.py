"""Copying text out of the TUI, the way the terminal actually allows it.

There are two channels, and neither can report success:

* **OSC 52** (``App.copy_to_clipboard``) — the *only* one that works when the
  TUI runs over ssh on a terminal that implements the sequence (iTerm2,
  Ghostty, kitty, foot, WezTerm, xterm 367+).  Textual writes it through the
  driver and returns even when the terminal silently ignores it, so a caller
  cannot tell whether it landed.
* **A native helper** — ``pbcopy`` (macOS), ``wl-copy`` (Wayland), ``xclip``
  (X11).  This is what makes ``pbpaste`` show the text in a local terminal and
  in our pty acceptance runs.

So the policy is a *ladder*: always ask for OSC 52 first (it survives ssh),
then also hand the text to a native helper when one exists.  A caller that got
``None`` back can honestly say the copy failed.
"""

from __future__ import annotations

import shutil
import subprocess
from typing import Any

#: ``(binary, argv)`` in preference order.  ``argv`` receives the text on stdin.
_NATIVE: tuple[tuple[str, list[str]], ...] = (
    ("pbcopy", ["pbcopy"]),
    ("wl-copy", ["wl-copy", "--type", "text/plain"]),
    ("xclip", ["xclip", "-selection", "clipboard"]),
)


def native_copy(text: str) -> str | None:
    """Hand ``text`` to the first available OS clipboard helper.

    Returns the helper's name, or ``None`` when none is installed / all fail.
    A missing helper is normal (a pure remote session); it must never raise
    into the event loop.
    """

    for name, argv in _NATIVE:
        if shutil.which(name) is None:
            continue
        try:
            subprocess.run(
                argv,
                input=text.encode("utf-8"),
                check=True,
                timeout=5,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except Exception:  # noqa: BLE001 — a clipboard is a convenience, not a contract
            continue
        return name
    return None


def copy_text(app: Any, text: str) -> str | None:
    """Copy through OSC 52 *and* the OS helper; return how (``None`` = failed).

    ``"osc52"`` means only the escape was written (fine over ssh, invisible to
    ``pbpaste``); ``"pbcopy"`` / ``"wl-copy"`` / ``"xclip"`` means the local
    clipboard was updated as well.
    """

    if not text:
        return None
    escaped = False
    try:
        app.copy_to_clipboard(text)
        escaped = True
    except Exception:  # noqa: BLE001 — headless drivers have no clipboard
        escaped = False
    # Under Textual's headless driver (tests, screenshots) there is no terminal
    # to receive OSC 52 and no user clipboard to update: doing either would
    # clobber the developer's pasteboard on every test run.
    if not getattr(app, "is_headless", False):
        native = native_copy(text)
        if native is not None:
            return native
    return "osc52" if escaped else None


__all__ = ["copy_text", "native_copy"]
