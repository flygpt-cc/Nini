"""MCP connector API (the backend of the desktop "connector market").

`nini-core` already ships a complete stdio MCP client (`McpManager`): process
lifecycle, restart budget, tool registry bridge and stderr ring buffer. This
module only *exposes* it over REST and owns the ``~/.nini/mcp.json`` file:

* ``GET  /api/mcp/config``              — current raw file + parse warnings
* ``PUT  /api/mcp/config``             — validate, write (0600) and reload
* ``GET  /api/mcp/servers``            — one row per configured connector
* ``POST /api/mcp/servers/{name}/...`` — start / stop / restart
* ``POST /api/mcp/reload``             — re-read config and restart everything
* ``GET  /api/mcp/servers/{name}/tools``
* ``GET  /api/mcp/servers/{name}/logs``

Design notes
------------
* A broken connector file must never block the daemon: :class:`McpFacade`
  records the error and keeps the API (and the built-in tools) alive.
* When the live runtime already owns an ``McpManager`` (core runtime with
  ``NINI_MCP_CONFIG``) that manager is reused instead of spawning a second set
  of connector processes.
* Validation re-uses the same parser as startup (``load_mcp_config`` with
  ``strict=True``), so "accepted by the API" and "usable at boot" cannot drift.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import tempfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from nini_core.mcp import McpConfig, McpConfigError, McpManager, load_mcp_config
from nini_core.permission import PermissionManager
from nini_core.tools import default_registry
from pydantic import BaseModel

from nini_service.errors import ApiError

log = logging.getLogger("nini_service.mcp")

CONFIG_ENV_VAR = "NINI_MCP_CONFIG"
DEFAULT_CONFIG_NAME = "mcp.json"

router = APIRouter(prefix="/api/mcp")


# --------------------------------------------------------------------- helpers
def config_path(settings: Any) -> Path:
    """``NINI_MCP_CONFIG`` wins; otherwise ``<NINI_HOME>/mcp.json``."""
    override = os.environ.get(CONFIG_ENV_VAR)
    if override and override.strip():
        return Path(override).expanduser()
    return Path(settings.home) / DEFAULT_CONFIG_NAME


class McpValidationError(Exception):
    def __init__(self, message: str, warnings: list[str] | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.warnings = list(warnings or [])


def validate_raw(raw: str, target: Path) -> McpConfig:
    """Parse ``raw`` with the real config parser before it is written to disk.

    ``strict=True`` makes a single malformed server entry a hard error: the
    desktop UI shows it verbatim, so silently dropping a connector would hide
    the typo the user is trying to fix.
    """
    try:
        parsed = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError as exc:
        raise McpValidationError(f"invalid JSON: {exc}") from None
    if not isinstance(parsed, dict):
        raise McpValidationError(f"mcp config must be a JSON object, got {type(parsed).__name__}")

    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp_name = tempfile.mkstemp(prefix=".mcp-", suffix=".json", dir=str(target.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(raw if raw.endswith("\n") else raw + "\n")
        try:
            return load_mcp_config(tmp, strict=True)
        except McpConfigError as exc:
            warnings: list[str] = []
            try:
                warnings = load_mcp_config(tmp, strict=False).warnings
            except McpConfigError:  # pragma: no cover - strict already failed
                pass
            raise McpValidationError(str(exc), warnings) from None
    finally:
        try:
            tmp.unlink()
        except FileNotFoundError:  # pragma: no cover - defensive
            pass


def write_config(raw: str, target: Path) -> None:
    """Atomically replace ``target`` with ``raw`` using mode 0600.

    ``mkstemp`` creates 0600 files, and ``os.replace`` keeps that mode, so the
    credentials in ``env`` values are never briefly world-readable.
    """
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp_name = tempfile.mkstemp(prefix=".mcp-", suffix=".json", dir=str(target.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(raw if raw.endswith("\n") else raw + "\n")
        os.replace(tmp, target)
        os.chmod(target, 0o600)
    finally:
        if tmp.exists():
            tmp.unlink()


def _server_row(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": row.get("name"),
        "state": row.get("state"),
        "error": row.get("error"),
        "tool_count": int(row.get("toolCount") or 0),
        "pid": row.get("pid"),
        "restarts": int(row.get("restarts") or 0),
        "auto_approve": bool(row.get("autoApprove")),
    }


def _tool_row(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": row.get("name"),
        "remote_name": row.get("remoteName"),
        "description": row.get("description") or "",
        "read_only_hint": bool(row.get("readOnlyHint")),
    }


# ------------------------------------------------------------------- facade
class McpFacade:
    """Owns the effective ``McpManager`` for the daemon's lifetime."""

    def __init__(self, path: str | Path, *, runtime: Any | None = None) -> None:
        self.path = Path(path).expanduser()
        self.error: str | None = None
        self._lock = asyncio.Lock()

        existing = getattr(runtime, "mcp", None) if runtime is not None else None
        if existing is None and runtime is not None:
            existing = self._attach(runtime)
        runtime_error = getattr(runtime, "mcp_error", None) if runtime is not None else None
        if isinstance(existing, McpManager):
            # The core runtime already wired a manager to its own registry and
            # permissions; adding a second one would start every server twice.
            self.manager = existing
            self._owns_manager = False
            if existing.config.path is not None:
                self.path = existing.config.path
            if runtime_error:
                self.error = str(runtime_error)
            return

        self._owns_manager = True
        try:
            config = load_mcp_config(self.path)
        except McpConfigError as exc:
            # Corrupt file: the API stays up so the UI can show and fix it.
            log.warning("MCP config rejected at startup: %s", exc)
            self.error = str(exc)
            config = McpConfig(servers={}, path=self.path, warnings=[str(exc)])
        self.manager = McpManager(
            config,
            registry=default_registry(),
            permissions=PermissionManager(),
        )

    def _attach(self, runtime: Any) -> McpManager | None:
        """Bind connectors to a real runtime so the agent can *use* their tools.

        The stub has no `tools`/`permissions`; for `nini_core` runtimes the
        manager is attached before `runtime.start()`, which is what calls
        `start_all()` — `McpFacade.start()` then becomes a no-op for it.
        """
        tools = getattr(runtime, "tools", None)
        if tools is None:
            return None
        try:
            manager = McpManager.from_file(
                self.path,
                registry=tools,
                permissions=getattr(runtime, "permissions", None),
            )
        except McpConfigError as exc:
            runtime.mcp_error = str(exc)
            return None
        runtime.mcp = manager
        return manager

    # -- lifecycle ---------------------------------------------------------
    async def start(self) -> None:
        if not self._owns_manager:
            return  # started by runtime.start()
        try:
            await self.manager.start_all()
        except Exception as exc:  # noqa: BLE001 - connectors are optional
            self.error = f"{type(exc).__name__}: {exc}"
            log.warning("MCP startup failed (continuing without connectors): %s", exc)

    async def stop(self) -> None:
        if not self._owns_manager:
            return  # stopped by runtime.stop()
        try:
            await self.manager.stop_all()
        except Exception as exc:  # noqa: BLE001 - shutdown must not raise
            log.warning("MCP shutdown error: %s", exc)

    # -- config ------------------------------------------------------------
    @property
    def warnings(self) -> list[str]:
        return list(self.manager.config.warnings)

    def snapshot(self) -> dict[str, Any]:
        try:
            raw = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            raw = ""
        except OSError as exc:  # pragma: no cover - environmental
            raw = ""
            log.warning("cannot read %s: %s", self.path, exc)
        return {"path": str(self.path), "raw": raw, "warnings": self.warnings}

    def save(self, raw: str) -> None:
        """Validate and persist ``raw``; raises :class:`McpValidationError`."""
        validate_raw(raw, self.path)
        write_config(raw, self.path)

    async def reload(self) -> list[dict[str, Any]]:
        async with self._lock:
            try:
                await self.manager.reload()
            except McpConfigError as exc:
                self.error = str(exc)
                raise
            self.error = None
            return self.servers()

    # -- servers -----------------------------------------------------------
    def servers(self) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        for row in self.manager.status():
            cfg = self.manager.config.get(str(row.get("name") or ""))
            mapped = _server_row(row)
            # `autoApprove: ["a","b"]` is also "auto approve is on"; the boolean
            # helper in manager.status() only covers `autoApprove: true`.
            mapped["auto_approve"] = bool(
                cfg is not None and (cfg.auto_approve or cfg.auto_approve_tools)
            )
            rows.append(mapped)
        return rows

    def state_of(self, name: str) -> str:
        row = self.manager.get_status(name)
        return str(row.get("state")) if row else "stopped"

    def known(self, name: str) -> bool:
        return name in self.manager.config.servers

    def require(self, name: str) -> None:
        if not self.known(name):
            raise ApiError(404, "mcp_server_not_found", f"unknown MCP server: {name}")

    async def start_server(self, name: str) -> str:
        self.require(name)
        try:
            await self.manager.start(name)
        except Exception as exc:  # noqa: BLE001 - McpError/McpConfig, one message
            raise ApiError(
                502, "mcp_start_failed", f"MCP server '{name}' failed to start: {exc}"
            ) from None
        return self.state_of(name)

    async def stop_server(self, name: str) -> str:
        self.require(name)
        await self.manager.stop(name)
        return self.state_of(name)

    async def restart_server(self, name: str) -> str:
        self.require(name)
        try:
            await self.manager.restart(name)
        except Exception as exc:  # noqa: BLE001
            raise ApiError(
                502, "mcp_start_failed", f"MCP server '{name}' failed to restart: {exc}"
            ) from None
        return self.state_of(name)

    def tools(self, name: str) -> list[dict[str, Any]]:
        self.require(name)
        return [_tool_row(row) for row in self.manager.tool_catalog(name)]

    def logs(self, name: str, limit: int) -> list[str]:
        self.require(name)
        text = self.manager.stderr(name, limit)
        return text.splitlines() if text else []


def facade_of(request: Request) -> McpFacade:
    return request.app.state.mcp


# ------------------------------------------------------------------ payloads
class ConfigIn(BaseModel):
    raw: str


# ------------------------------------------------------------------- routes
@router.get("/config")
async def get_config(request: Request) -> dict[str, Any]:
    return facade_of(request).snapshot()


@router.put("/config")
async def put_config(request: Request, body: ConfigIn) -> Any:
    facade = facade_of(request)
    try:
        await asyncio.to_thread(facade.save, body.raw)
    except McpValidationError as exc:
        return JSONResponse(
            status_code=422,
            content={
                "code": "mcp_config_invalid",
                "message": exc.message,
                "warnings": exc.warnings,
            },
        )
    try:
        await facade.reload()
    except McpConfigError as exc:  # pragma: no cover - validated just before
        return JSONResponse(
            status_code=422,
            content={
                "code": "mcp_config_invalid",
                "message": str(exc),
                "warnings": facade.warnings,
            },
        )
    # Contract: exactly `{path, warnings[]}` — clients re-list servers after.
    return {"path": str(facade.path), "warnings": facade.warnings}


@router.get("/servers")
async def list_servers(request: Request) -> dict[str, Any]:
    return {"items": facade_of(request).servers()}


@router.post("/servers/{name}/start")
async def start_server(request: Request, name: str) -> dict[str, Any]:
    state = await facade_of(request).start_server(name)
    return {"ok": True, "state": state}


@router.post("/servers/{name}/stop")
async def stop_server(request: Request, name: str) -> dict[str, Any]:
    state = await facade_of(request).stop_server(name)
    return {"ok": True, "state": state}


@router.post("/servers/{name}/restart")
async def restart_server(request: Request, name: str) -> dict[str, Any]:
    state = await facade_of(request).restart_server(name)
    return {"ok": True, "state": state}


@router.post("/reload")
async def reload_servers(request: Request) -> dict[str, Any]:
    facade = facade_of(request)
    try:
        items = await facade.reload()
    except McpConfigError as exc:
        return JSONResponse(
            status_code=422,
            content={
                "code": "mcp_config_invalid",
                "message": str(exc),
                "warnings": facade.warnings,
            },
        )
    return {"ok": True, "items": items}


@router.get("/servers/{name}/tools")
async def server_tools(request: Request, name: str) -> dict[str, Any]:
    return {"items": facade_of(request).tools(name)}


@router.get("/servers/{name}/logs")
async def server_logs(request: Request, name: str, limit: int = 50) -> dict[str, Any]:
    limit = max(1, min(limit, 500))
    return {"lines": facade_of(request).logs(name, limit)}


__all__ = [
    "McpFacade",
    "McpValidationError",
    "config_path",
    "router",
    "validate_raw",
    "write_config",
]
