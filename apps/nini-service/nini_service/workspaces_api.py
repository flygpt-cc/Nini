"""Writable roots: ``GET/POST /api/workspaces`` (R1).

One daemon serves one machine (docs/IDENTITY.md), so "the workspace" is not the
only tree a client may start a session or a terminal in. The writable set is

    workspace ∪ {row.path for row in projects}

which the runtime builds into a :class:`nini_core.roots.RootSet`. This module is
the HTTP/registry layer around it:

* ``GET  /api/workspaces``            — the registered roots + the workspace
* ``POST /api/workspaces {"path"}``   — register a directory (loopback only)

Registration is deliberately local-only: an unauthenticated relay peer must not
be able to widen what the daemon writes. It is idempotent — the same real path
never forks a second ``projects`` row, a repeat POST only refreshes
``last_used``.

The registry is also the PTY's root provider, so ``POST /api/pty {"cwd"}`` can
open a shell in any registered project root while still refusing ``/``.
"""

from __future__ import annotations

import inspect
import logging
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from nini_core.roots import RootSet, project_row
from pydantic import BaseModel

from nini_service.errors import ApiError, unprocessable
from nini_service.models import iso, now

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api")

#: Hosts that mean "this machine". A unix-socket peer has ``client=None``.
LOCAL_HOSTS = frozenset({"127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"})


class RegisterWorkspaceIn(BaseModel):
    path: str


def is_loopback(request: Request) -> bool:
    """Whether the request came from this machine (no relay, no LAN)."""
    client = request.client
    return client is not None and client.host in LOCAL_HOSTS


class WorkspaceRegistry:
    """The daemon's writable roots, read through the runtime when it supports it.

    ``runtime.workspace_roots()`` / ``runtime.register_workspace(path)`` are the
    core contract (R1); a runtime without them (a remote adapter) keeps the
    registrations in memory for this process only, so the feature degrades to
    "allowed until restart" instead of 501-ing the session route.
    """

    def __init__(self, workspace: str | Path, runtime: Any | None = None) -> None:
        self.workspace = Path(workspace).expanduser().resolve()
        self.runtime = runtime
        self._fallback: dict[str, dict[str, Any]] = {}

    # ------------------------------------------------------------------ reads
    async def rows(self) -> list[dict[str, Any]]:
        """Registered project roots, most recently used first."""
        rows = self._runtime_rows()
        rows = await rows if inspect.isawaitable(rows) else rows
        merged: dict[str, dict[str, Any]] = {str(row.get("path")): dict(row) for row in rows}
        for path, row in self._fallback.items():
            merged.setdefault(path, dict(row))
        return sorted(
            merged.values(),
            key=lambda row: (str(row.get("last_used") or row.get("created_at") or ""), row["path"]),
            reverse=True,
        )

    async def root_set(self) -> RootSet:
        """A fresh :class:`RootSet` — call per request, roots can grow."""
        return RootSet(
            self.workspace, [row["path"] for row in await self.rows() if row.get("path")]
        )

    async def resolve(self, cwd: str | None) -> Path:
        """``cwd`` normalised inside the writable set; raises ``root_not_allowed``."""
        return (await self.root_set()).resolve(cwd)

    # ----------------------------------------------------------------- writes
    async def register(self, path: str | Path) -> dict[str, Any]:
        resolved = Path(path).expanduser()
        try:
            resolved = resolved.resolve()
        except (OSError, RuntimeError) as exc:
            raise unprocessable(f"cannot resolve {path!r}: {exc}") from None
        if not resolved.is_dir():
            raise unprocessable(f"path {path!r} is not an existing directory")
        register = getattr(self.runtime, "register_workspace", None)
        if callable(register):
            result = register(resolved)
            row = await result if inspect.isawaitable(result) else result
            if isinstance(row, dict) and row.get("path"):
                return row
        row = self._fallback.get(str(resolved)) or project_row(resolved)
        row["last_used"] = _now()
        row.setdefault("created_at", row["last_used"])
        self._fallback[str(resolved)] = row
        return row

    # ----------------------------------------------------------------- helpers
    def _runtime_rows(self) -> Any:
        lister = getattr(self.runtime, "workspace_roots", None)
        if not callable(lister):
            return []
        try:
            return lister()
        except Exception:  # noqa: BLE001 - roots are best effort, never a 500
            log.warning("runtime.workspace_roots failed", exc_info=True)
            return []


def _now() -> str:
    return iso(now())


# --------------------------------------------------------------------- routes
@router.get("/workspaces")
async def list_workspaces(request: Request) -> dict[str, Any]:
    registry: WorkspaceRegistry = request.app.state.workspaces
    return {"roots": await registry.rows(), "workspace": str(registry.workspace)}


@router.post("/workspaces")
async def register_workspace(
    request: Request, body: RegisterWorkspaceIn | None = None
) -> dict[str, Any]:
    if not is_loopback(request):
        raise ApiError(
            403,
            "local_only",
            "registering a workspace writes to this machine: send it over loopback",
        )
    raw = (body.path if body else "").strip()
    if not raw:
        raise unprocessable("path: a directory is required")
    registry: WorkspaceRegistry = request.app.state.workspaces
    return {"root": await registry.register(raw)}


__all__ = ["LOCAL_HOSTS", "RegisterWorkspaceIn", "WorkspaceRegistry", "is_loopback", "router"]
