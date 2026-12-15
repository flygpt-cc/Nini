"""Identity files over HTTP (web parity with the desktop identity editor).

The desktop edits `IDENTITY.md` / `SOUL.md` / `USER.md` / `MEMORY.md` inside its
active `NINI_HOME` workspace through native commands. A browser has no such
access, so the daemon serves the same four files here; the desktop commands and
this route read/write the same directory, one workspace per daemon.
"""

from __future__ import annotations

import logging
import os
import sqlite3
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel

from nini_service import guest_policy as gp
from nini_service.errors import ApiError, unprocessable

log = logging.getLogger("nini_service.identity_api")

router = APIRouter(prefix="/api/identity")

IDENTITY_FILES = ("IDENTITY.md", "SOUL.md", "USER.md", "MEMORY.md")
MAX_IDENTITY_BYTES = 256 * 1024


def _home(request: Request) -> Path:
    return Path(request.app.state.settings.home).expanduser()


def _require_host(request: Request) -> None:
    """T829/T1301: deleting identity is super-admin only (host or admin guest).

    The route-level admin gate (T1301) already answers `403 admin_required` for
    a member; this handler check stays as the second lock and keeps the legacy
    `guest_forbidden / host_only` shape for a raw un-resolved guest caller.
    """
    actor = getattr(request.state, "actor", None)
    state = getattr(getattr(request, "app", None), "state", None)
    resolved = gp.resolve_actor(state, actor) if state is not None else actor
    if not gp.is_super_admin(resolved):
        raise ApiError(
            403,
            "guest_forbidden",
            "only the host or an admin guest may delete the workspace identity files",
            extra={"reason": "host_only"},
        )


def _refresh_runtime_identity(request: Request) -> None:
    """Drop any in-process identity cache so the next read is the new truth.

    `SqliteRuntime.refresh_identity()` reloads the four files and rewrites the
    agent's system prompt; the stub has no such cache. A router keeps the core
    runtime behind `core_runtime`, so try each shape that declares the hook.
    """
    runtime = getattr(request.app.state, "runtime", None)
    candidates = [
        runtime,
        getattr(runtime, "core_runtime", None),
        getattr(runtime, "agent", None),
    ]
    seen: set[int] = set()
    for candidate in candidates:
        if candidate is None or id(candidate) in seen:
            continue
        seen.add(id(candidate))
        refresh = getattr(candidate, "refresh_identity", None)
        if not callable(refresh):
            continue
        try:
            refresh()
        except (OSError, ValueError, RuntimeError, AttributeError):
            # A cache refresh must never block the delete itself.
            log.warning("could not refresh identity cache", exc_info=True)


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


@router.delete("")
async def delete_identity(request: Request) -> dict[str, Any]:
    """T829: **really** delete the four workspace identity files (host-only).

    Before this the web "delete identity" action PUT empty content into each
    file: the files stayed on disk, their mtime changed and an in-process cache
    could keep serving the old prompt. DELETE removes the files, refreshes the
    runtime's identity cache and publishes the existing `file.changed` event so
    every connected client re-reads. Idempotent: nothing to delete answers
    `200 {"ok": true, "removed": 0}`.

    The machine identity (`user_id`, docs/IDENTITY.md) is a host+OS-account
    fingerprint cached in `~/.nini/identity.json`; deleting workspace files does
    **not** change it — that is by design, and `/api/info.identity` changes
    immediately to show every file `skipped_missing`.
    """
    _require_host(request)
    home = _home(request)
    removed: list[str] = []
    for name in IDENTITY_FILES:
        path = home / name
        try:
            path.unlink()
        except FileNotFoundError:
            continue
        except OSError as exc:
            raise ApiError(500, "identity_unreadable", f"{name}: {exc}") from None
        removed.append(name)
    _refresh_runtime_identity(request)
    stream = getattr(request.app.state, "stream", None)
    publish = getattr(stream, "publish", None)
    if callable(publish):
        for name in removed:
            try:
                await publish("file.changed", None, {"path": name, "kind": "deleted"})
            except (OSError, RuntimeError, ValueError, sqlite3.Error):
                # The delete itself already succeeded; the event is best-effort.
                log.warning("could not publish file.changed for %s", name, exc_info=True)
    if removed:
        log.info("deleted workspace identity file(s): %s", ", ".join(removed))
    return {"ok": True, "removed": len(removed), "files": removed}


__all__ = ["IDENTITY_FILES", "router"]
