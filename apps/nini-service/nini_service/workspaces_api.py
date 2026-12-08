"""Writable roots: ``GET/POST /api/workspaces`` (R1).

One daemon serves one machine (docs/IDENTITY.md), so "the workspace" is not the
only tree a client may start a session or a terminal in. The writable set is

    workspace ∪ {row.path for row in projects}

which the runtime builds into a :class:`nini_core.roots.RootSet`. This module is
the HTTP/registry layer around it:

* ``GET  /api/workspaces``            — the registered roots + the workspace
* ``POST /api/workspaces {"path", "name"?}`` — register a directory (loopback only)

Registration is deliberately local-only: an unauthenticated relay peer must not
be able to widen what the daemon writes. It is idempotent — the same real path
never forks a second ``projects`` row, a repeat POST only refreshes
``last_used`` (and the display ``name`` when one is sent).

The registry is also the PTY's root provider, so ``POST /api/pty {"cwd"}`` can
open a shell in any registered project root while still refusing ``/``.
"""

from __future__ import annotations

import inspect
import logging
import unicodedata
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from nini_core.roots import RootSet, is_filesystem_root, project_row
from pydantic import BaseModel, field_validator

from nini_service.errors import ApiError, unprocessable
from nini_service.models import iso, now

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api")

#: Hosts that mean "this machine". A unix-socket peer has ``client=None``.
LOCAL_HOSTS = frozenset({"127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"})

#: Upper bound for the optional display name (characters, after trimming).
WORKSPACE_NAME_MAX = 64


class RegisterWorkspaceIn(BaseModel):
    """``POST /api/workspaces`` body.

    ``path`` is the only required field. ``name`` is the optional label the
    client typed; it is trimmed, a blank one means "not provided" (the service
    keeps/derives the default ``<basename>-<id[:8]>``) and a control character
    is refused rather than stored (it would corrupt one-line surfaces: the
    switcher, a `ps`-like listing, a log line).
    """

    path: str
    name: str | None = None

    @field_validator("name")
    @classmethod
    def _clean_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        if any(unicodedata.category(char) == "Cc" for char in cleaned):
            raise ValueError("must not contain control characters")
        if len(cleaned) > WORKSPACE_NAME_MAX:
            raise ValueError(f"must be 1..{WORKSPACE_NAME_MAX} characters after trimming")
        return cleaned


def _params(func: Any) -> frozenset[str]:
    """Keyword names *func* accepts (empty when it cannot be inspected)."""
    try:
        return frozenset(inspect.signature(func).parameters)
    except (TypeError, ValueError):  # pragma: no cover - exotic callables
        return frozenset()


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
    async def register(self, path: str | Path, name: str | None = None) -> dict[str, Any]:
        resolved = Path(path).expanduser()
        try:
            resolved = resolved.resolve()
        except (OSError, RuntimeError) as exc:
            raise unprocessable(f"cannot resolve {path!r}: {exc}") from None
        if is_filesystem_root(resolved):
            # Registering `/` (or `C:\`) would make every file readable and
            # every directory a valid shell cwd — the daemon's allow-list is
            # then empty in effect. Only concrete project directories count.
            raise ApiError(
                422,
                "path_too_broad",
                f"{resolved} is a filesystem root; register a concrete project "
                f"directory instead of the whole machine",
            )
        if not resolved.is_dir():
            raise unprocessable(f"path {path!r} is not an existing directory")
        register = getattr(self.runtime, "register_workspace", None)
        if callable(register):
            # An older/adapter runtime may not accept `name` yet; the label is
            # a display nicety, never a reason to fail a registration.
            kwargs = {"name": name} if "name" in _params(register) else {}
            result = register(resolved, **kwargs)
            row = await result if inspect.isawaitable(result) else result
            if isinstance(row, dict) and row.get("path"):
                return row
        row = dict(self._fallback.get(str(resolved)) or project_row(resolved))
        if name:
            row["name"] = name
        row["last_used"] = _now()
        row.setdefault("created_at", row["last_used"])
        self._fallback[str(resolved)] = row
        return row

    async def remove(self, path: str | Path, *, force: bool = False) -> dict[str, Any]:
        """Drop a root from the writable set (R4.1), never touching a session.

        * the daemon's own workspace (``serve --workspace``) cannot be removed;
        * an unregistered path is a no-op (``removed: false``) — DELETE is
          idempotent, so a retried `nini workspace remove` never fails;
        * a root that still holds sessions is refused (``409 root_in_use``) with
          the first five of them, unless ``force`` is given. ``force`` only
          forgets the root: `sessions.cwd` keeps its directory and the session
          can be moved back into the set by registering the path again.
        """
        resolved = Path(path).expanduser()
        try:
            resolved = resolved.resolve()
        except (OSError, RuntimeError) as exc:
            raise unprocessable(f"cannot resolve {path!r}: {exc}") from None
        if resolved == self.workspace:
            raise ApiError(
                409,
                "workspace_not_removable",
                f"{resolved} is the daemon workspace (serve --workspace); it is always a root",
            )
        known = {str(row.get("path")): row for row in await self.rows()}
        row = known.get(str(resolved))
        if row is None:
            return {"ok": True, "removed": False, "path": str(resolved), "root": None}
        if not force:
            usage = await self.sessions_under(resolved)
            total = int(usage.get("total") or 0)
            if total:
                raise ApiError(
                    409,
                    "root_in_use",
                    f"{total} session(s) still work in {resolved}; "
                    f"move them first, or repeat with --force to leave them in place",
                    details={"total": total, "sessions": usage.get("sessions") or []},
                    extra={"hint": f"nini workspace remove {resolved} --force"},
                )
        unregister = getattr(self.runtime, "unregister_workspace", None)
        if callable(unregister):
            result = unregister(resolved)
            await result if inspect.isawaitable(result) else result  # noqa: B018 - awaited for effect
        self._fallback.pop(str(resolved), None)
        return {"ok": True, "removed": True, "path": str(resolved), "root": row}

    async def sessions_under(self, path: str | Path, limit: int = 5) -> dict[str, Any]:
        """Sessions whose cwd is ``path`` or below it (the removal guard)."""
        getter = getattr(self.runtime, "sessions_under", None)
        if not callable(getter):
            return {"total": 0, "sessions": []}
        try:
            result = getter(path, limit=limit)
            return await result if inspect.isawaitable(result) else result
        except Exception:  # noqa: BLE001 - the guard must not become a 500
            log.warning("runtime.sessions_under failed", exc_info=True)
            return {"total": 0, "sessions": []}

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
    name = body.name if body else None
    registry: WorkspaceRegistry = request.app.state.workspaces
    return {"root": await registry.register(raw, name)}


@router.delete("/workspaces")
async def unregister_workspace(
    request: Request, path: str = "", force: bool = False
) -> dict[str, Any]:
    """Drop a root (R4.1). Loopback only; idempotent.

    → ``{"ok", "removed", "path", "root"}``. A root still holding sessions is
    ``409 root_in_use`` with ``details.sessions`` (first five) unless
    ``force=true`` — and even then no session is deleted or moved. The daemon's
    own workspace is ``409 workspace_not_removable``.
    """
    if not is_loopback(request):
        raise ApiError(
            403,
            "local_only",
            "removing a workspace writes to this machine: send it over loopback",
        )
    raw = (path or "").strip()
    if not raw:
        raise unprocessable("path: a directory is required")
    registry: WorkspaceRegistry = request.app.state.workspaces
    return await registry.remove(raw, force=force)


__all__ = [
    "LOCAL_HOSTS",
    "RegisterWorkspaceIn",
    "WORKSPACE_NAME_MAX",
    "WorkspaceRegistry",
    "is_loopback",
    "router",
]
