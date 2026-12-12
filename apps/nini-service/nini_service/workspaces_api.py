"""Writable roots: ``GET/POST /api/workspaces`` (R1).

One daemon serves one machine (docs/IDENTITY.md), so "the workspace" is not the
only tree a client may start a session or a terminal in. The writable set is

    workspace ∪ {row.path for row in projects}

which the runtime builds into a :class:`nini_core.roots.RootSet`. This module is
the HTTP/registry layer around it:

* ``GET  /api/workspaces``            — the registered roots + the workspace
* ``POST /api/workspaces {"path", "name"?}`` — register a directory

Registration is authorised by **the channel that carried the request**, not by
the peer's IP: a relay channel already proved its pairing code to
``e2e.server_handshake`` before any frame reaches a route, and a direct HTTP/WS
peer proved its bearer token to ``security.TokenAuthMiddleware``. What stops a
paired peer from widening the daemon to the whole machine is the path guard
(:func:`_too_broad`), which applies identically to the phone, the LAN client and
the local CLI. It is idempotent — the same real path never forks a second
``projects`` row, a repeat POST only refreshes ``last_used`` (and the display
``name`` when one is sent).

The registry is also the PTY's root provider, so ``POST /api/pty {"cwd"}`` can
open a shell in any registered project root while still refusing ``/``.
"""

from __future__ import annotations

import inspect
import logging
import os
import unicodedata
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from nini_core.roots import RootSet, is_filesystem_root, project_row
from pydantic import BaseModel, field_validator

from nini_service.errors import ApiError, unprocessable
from nini_service.models import ECHO_ENGINE, iso, now

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api")

#: Top-level system trees: neither they nor anything below them is a project.
#: Every entry is compared against the **realpath**, which is why the macOS
#: symlink targets (``/etc`` -> ``/private/etc``) are listed explicitly instead
#: of a bare ``/private``: temp/repo trees legitimately live under
#: ``/private/var/folders`` and ``/private/tmp`` (see ``TOO_BROAD_EXACT``).
TOO_BROAD_PREFIXES = (
    "/System",
    "/Library",
    "/Applications",
    "/usr",
    "/bin",
    "/sbin",
    "/dev",
    "/cores",
    "/Network",
    "/etc",
    "/private/etc",
    "/private/var/db",
    "/private/var/root",
    "/boot",
    "/proc",
    "/sys",
)

#: Broad anchors whose *children* can be projects (``/Volumes/SSD/repo``,
#: ``/tmp/scratch``): only the anchor itself is refused.
TOO_BROAD_EXACT = (
    "/",
    "/Users",
    "/home",
    "/Volumes",
    "/tmp",
    "/private/tmp",
    "/var",
    "/private/var",
    "/opt",
    "/mnt",
    "/media",
)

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


def _too_broad(resolved: Path, *, workspace: Path, home: Path) -> str | None:
    """Why registering ``resolved`` would be too broad; ``None`` = acceptable.

    Order is semantics: first the trees that can never hold a project, then the
    anchors that are themselves too wide, then a filesystem root (Windows drive /
    UNC), then ``$HOME`` (and its parents), then *anybody's* home directory, and
    finally the daemon workspace's ancestors (a root above the workspace would
    swallow it, since ``RootSet`` archives "deepest root wins").

    Only realpaths are compared (the caller has already ``.resolve()``d), so a
    symlink is judged by its **target**: ``~/proj/out -> /etc`` is refused as
    ``/private/etc`` while ``~/link -> ~/other`` is accepted as ``~/other``.
    """
    text = str(resolved)
    for prefix in TOO_BROAD_PREFIXES:
        if text == prefix or text.startswith(prefix + os.sep):
            return f"{text} is a system directory"
    if text in TOO_BROAD_EXACT:
        return f"{text} is too broad"
    if is_filesystem_root(resolved):  # C:\  \\host\share  //x
        return f"{text} is a filesystem root"
    if resolved == home or resolved in home.parents:  # /Users, /Users/me, /home
        return f"{text} is the home directory or one of its parents"
    if resolved.parent in (Path("/Users"), Path("/home")):
        return f"{text} is a user home directory"  # anybody's home is that wide
    if resolved in workspace.parents:  # /Users/me/code when ws=.../code/app
        return f"{text} contains the daemon workspace ({workspace})"
    return None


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
    rows = await registry.rows()
    # T812: `$NINI_HOME/echo` is the private echo bucket, never a workspace a
    # client may pick or read. Filter it even if some older registry row holds it.
    home = Path(request.app.state.settings.home).expanduser().resolve()
    echo_root = home / ECHO_ENGINE
    rows = [
        row
        for row in rows
        if not _is_under(Path(str(row.get("path") or "")).expanduser().resolve(), echo_root)
    ]
    return {"roots": rows, "workspace": str(registry.workspace)}


def _is_under(path: Path, root: Path) -> bool:
    return path == root or root in path.parents


@router.post("/workspaces")
async def register_workspace(
    request: Request, body: RegisterWorkspaceIn | None = None
) -> dict[str, Any]:
    """Register an existing directory as a writable root.

    Authorisation is the channel, never ``request.client`` (see the module
    docstring); the path guard below is what keeps this narrow. Nothing is
    written until every check has passed.
    """
    raw = (body.path if body else "").strip()
    if not raw:
        raise unprocessable("path: a directory is required")
    name = body.name if body else None

    registry: WorkspaceRegistry = request.app.state.workspaces
    try:
        resolved = Path(raw).expanduser().resolve()  # realpath: symlinks judged by target
    except (OSError, RuntimeError) as exc:
        raise unprocessable(f"cannot resolve {raw!r}: {exc}") from None

    reason = _too_broad(resolved, workspace=registry.workspace, home=Path.home())
    if reason:
        raise ApiError(
            422,
            "path_too_broad",
            f"{reason}; register a concrete project directory instead",
        )

    # The write still goes through `registry.register`: it resolves again,
    # re-refuses a filesystem root (defence in depth), checks `is_dir()` and
    # upserts by path, so a repeat POST only refreshes `last_used`.
    row = await registry.register(resolved, name)
    log.info("workspace registered path=%s name=%s", row.get("path"), row.get("name"))
    return {"root": row}


@router.delete("/workspaces")
async def unregister_workspace(
    request: Request, path: str = "", force: bool = False
) -> dict[str, Any]:
    """Drop a root (R4.1). Same authorisation as POST; idempotent.

    → ``{"ok", "removed", "path", "root"}``. A root still holding sessions is
    ``409 root_in_use`` with ``details.sessions`` (first five) unless
    ``force=true`` — and even then no session is deleted or moved. The daemon's
    own workspace is ``409 workspace_not_removable``.
    """
    raw = (path or "").strip()
    if not raw:
        raise unprocessable("path: a directory is required")
    registry: WorkspaceRegistry = request.app.state.workspaces
    result = await registry.remove(raw, force=force)
    log.info("workspace removed path=%s force=%s", result.get("path"), force)
    return result


__all__ = [
    "RegisterWorkspaceIn",
    "TOO_BROAD_EXACT",
    "TOO_BROAD_PREFIXES",
    "WORKSPACE_NAME_MAX",
    "WorkspaceRegistry",
    "router",
]
