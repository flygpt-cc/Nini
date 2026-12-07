"""Where the TUI's file and shell features start: the session's project path.

One rule, shared by `!cmd` (blocking and background), the one-shot PTY behind it,
`@` completion and `/files`:

* the start directory is ``session.cwd`` — the path the session is bound to;
* with no session (or a session without ``cwd``) it is the workspace the TUI is
  pointed at, exactly like before this rule existed.

Nothing here decides *authorization*: a start directory outside the writable
root set is still refused by the daemon (R1/R4), and the TUI shows the hint
instead of silently falling back to a parent directory.

``cwd_label`` is the display half: a shell header shows the directory relative
to the project root (``src/api``), the project name on the root itself, and the
absolute path when the directory sits outside the root, so two panes can never
look like they run in the same place when they do not.
"""

from __future__ import annotations

import os


def _norm(path: str | None) -> str:
    """``~`` expanded, trailing separators dropped; "" for a blank path."""

    text = str(path or "").strip()
    if not text:
        return ""
    return os.path.normpath(os.path.expanduser(text))


def cwd_label(cwd: str | None, root: str | None) -> str:
    """A short, unambiguous label for a shell header.

    * on the root → the project name (``nini`` for ``/repo/nini``);
    * below it → the relative posix path (``src/api``);
    * outside it → the absolute path (never a ``../..`` chain);
    * unknown → "" (the header then omits the segment entirely).
    """

    directory = _norm(cwd)
    if not directory:
        return ""
    base = _norm(root)
    if not base:
        return directory
    if directory == base:
        return os.path.basename(base.rstrip(os.sep)) or base
    try:
        relative = os.path.relpath(directory, base)
    except ValueError:  # different drives on Windows
        return directory
    if relative == os.curdir:
        return os.path.basename(base.rstrip(os.sep)) or base
    if relative == os.pardir or relative.startswith(os.pardir + os.sep):
        return directory
    return relative.replace(os.sep, "/")


__all__ = ["cwd_label"]
