"""Identity files over HTTP (web parity with the desktop identity editor).

The desktop edits `IDENTITY.md` / `SOUL.md` / `USER.md` / `MEMORY.md` inside its
active `NINI_HOME` workspace through native commands. A browser has no such
access, so the daemon serves the same four files here; the desktop commands and
this route read/write the same directory, one workspace per daemon.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel

from nini_service.errors import ApiError, unprocessable

router = APIRouter(prefix="/api/identity")

IDENTITY_FILES = ("IDENTITY.md", "SOUL.md", "USER.md", "MEMORY.md")
MAX_IDENTITY_BYTES = 256 * 1024


def _home(request: Request) -> Path:
    return Path(request.app.state.settings.home).expanduser()


@router.get("")
async def read_identity(request: Request) -> dict[str, Any]:
    """All four files; a missing one is an empty string, not a 404."""
    home = _home(request)
    files: dict[str, str] = {}
    for name in IDENTITY_FILES:
        path = home / name
        try:
            files[name] = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            files[name] = ""
        except OSError as exc:
            raise ApiError(500, "identity_unreadable", f"{name}: {exc}") from None
    return {"files": files, "home": str(home)}


class IdentityWrite(BaseModel):
    file: str
    content: str


@router.put("")
async def write_identity(request: Request, body: IdentityWrite) -> dict[str, Any]:
    """Write one file atomically (temp + rename), owner-only."""
    name = body.file.strip()
    if name not in IDENTITY_FILES:
        raise unprocessable(f"unknown identity file: {body.file!r}")
    data = body.content.encode("utf-8")
    if len(data) > MAX_IDENTITY_BYTES:
        raise unprocessable(f"{name} is larger than {MAX_IDENTITY_BYTES} bytes")
    home = _home(request)
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    target = home / name
    temporary = target.with_suffix(target.suffix + ".tmp")
    temporary.write_text(body.content, encoding="utf-8")
    os.replace(temporary, target)
    try:
        os.chmod(target, 0o600)
    except OSError:  # pragma: no cover - filesystems without POSIX modes
        pass
    return {"ok": True, "file": name, "bytes": len(data)}


__all__ = ["IDENTITY_FILES", "router"]
