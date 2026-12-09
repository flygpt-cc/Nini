"""Server-side directory browser for the "add project" picker.

A browser cannot hand the daemon an absolute path from a native folder dialog
(the File System Access API only yields a handle), and the desktop's native
picker opens a *new* host window instead of registering a root on this daemon.
So the daemon lists its own filesystem here: names only, read-only, one level at
a time. It is authenticated like every other route; it deliberately browses
outside the workspace because adding a *new* project root is exactly that.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request

from nini_service.errors import unprocessable

router = APIRouter(prefix="/api/browse")

MAX_ENTRIES = 300


def _entry(child: Path) -> dict[str, str] | None:
    try:
        if not child.is_dir():
            return None
    except OSError:
        return None
    return {"name": child.name, "path": str(child)}


@router.get("")
async def browse(request: Request, path: str | None = None) -> dict[str, Any]:
    """One directory level: `{path, parent, home, dirs}`.

    `path` defaults to `$HOME`. A missing / non-directory path is a 422; an
    unreadable directory answers with an empty list, not an error (the picker
    can still go up).
    """
    home = Path.home().expanduser().resolve()
    raw = (path or "").strip()
    target = Path(raw).expanduser() if raw else home
    try:
        target = target.resolve()
    except (OSError, RuntimeError) as exc:
        raise unprocessable(f"cannot resolve {raw!r}: {exc}") from None
    if not target.is_dir():
        raise unprocessable(f"{str(target)!r} is not a directory")
    dirs: list[dict[str, str]] = []
    try:
        children = sorted(target.iterdir(), key=lambda child: child.name.lower())
    except OSError:
        children = []
    for child in children:
        if child.name.startswith("."):
            continue
        entry = _entry(child)
        if entry is not None:
            dirs.append(entry)
        if len(dirs) >= MAX_ENTRIES:
            break
    parent = str(target.parent) if target.parent != target else None
    return {"path": str(target), "parent": parent, "home": str(home), "dirs": dirs}


__all__ = ["router"]
