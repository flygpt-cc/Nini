"""Owns the MCP connector clients and keeps the tool registry in sync.

Each server is a :class:`~nini_core.mcp.client.McpStdioClient` (``command``) or
:class:`~nini_core.mcp.client.HttpMcpClient` (``url``); the registry bridge,
name sanitisation and ``autoApprove`` rules are identical for both.

``McpManager`` is deliberately defensive: one connector that fails to start (or
crashes later) must never take down the runtime. Failures are recorded per
server in :meth:`McpManager.status` and surfaced to the desktop "connector
market" UI; the remaining servers and built-in tools keep working.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from ..permission import PermissionManager
from ..tools.base import ToolContext, ToolRegistry
from .client import (
    REQUEST_TIMEOUT,
    HttpMcpClient,
    McpError,
    McpStdioClient,
    McpToolInfo,
)
from .config import McpConfig, load_mcp_config
from .tools import McpTool, make_tool_name

log = logging.getLogger("nini_core.mcp.manager")

STATE_DISABLED = "disabled"
STATE_STARTING = "starting"
STATE_RUNNING = "running"
STATE_ERROR = "error"
STATE_STOPPED = "stopped"


class McpManager:
    def __init__(
        self,
        config: McpConfig | None = None,
        *,
        registry: ToolRegistry | None = None,
        permissions: PermissionManager | None = None,
        timeout: float = REQUEST_TIMEOUT,
        env: Mapping[str, str] | None = None,
        client_factory: Any = None,
    ) -> None:
        self.config = config if config is not None else McpConfig()
        self.registry = registry
        self.permissions = permissions
        self.timeout = float(timeout)
        self.env = dict(env) if env is not None else None
        self._client_factory = client_factory
        self._clients: dict[str, McpStdioClient | HttpMcpClient] = {}
        self._tool_names: dict[str, list[str]] = {}
        self._remote_tools: dict[str, dict[str, str]] = {}
        self._states: dict[str, dict[str, Any]] = {}
        self._lock = asyncio.Lock()

    @classmethod
    def from_file(
        cls,
        path: str | Path | None = None,
        *,
        registry: ToolRegistry | None = None,
        permissions: PermissionManager | None = None,
        strict: bool = False,
        **kwargs: Any,
    ) -> McpManager:
        config = load_mcp_config(path, strict=strict)
        return cls(config, registry=registry, permissions=permissions, **kwargs)

    # -- wiring -------------------------------------------------------------
    def bind(self, registry: ToolRegistry, permissions: PermissionManager | None = None) -> None:
        """Attach the registry/permissions created by the runtime after manager init."""
        self.registry = registry
        if permissions is not None:
            self.permissions = permissions
        self._reapply_auto_approve()

    def _reapply_auto_approve(self) -> None:
        if self.permissions is None:
            return
        approved: list[str] = []
        for server in self._tool_names:
            approved.extend(self._auto_approved(server))
        self.permissions.add_auto_allow(*approved)

    # -- lifecycle -----------------------------------------------------------
    @property
    def server_names(self) -> list[str]:
        return list(self.config.servers)

    async def start_all(self) -> dict[str, str]:
        """Start every enabled server; returns ``{server: state}`` (never raises)."""
        results: dict[str, str] = {}
        for name, cfg in self.config.servers.items():
            if cfg.disabled:
                self._states[name] = self._state(name, STATE_DISABLED)
                results[name] = STATE_DISABLED
                continue
            try:
                await self._start_server(name)
            except McpError as exc:
                log.warning("MCP server %s failed to start: %s", name, exc)
                results[name] = STATE_ERROR
            else:
                results[name] = STATE_RUNNING
        return results

    async def _start_server(self, name: str) -> McpStdioClient | HttpMcpClient:
        cfg = self.config.get(name)
        if cfg is None:
            raise McpError(f"unknown MCP server: {name}")
        if cfg.disabled:
            raise McpError(f"MCP server '{name}' is disabled")
        await self._stop_server(name)
        self._states[name] = self._state(name, STATE_STARTING)

        if self._client_factory is not None:
            client = self._client_factory(cfg, timeout=self.timeout, env=self.env)
        elif cfg.transport == "http":
            client = HttpMcpClient(cfg, timeout=self.timeout)
        else:
            client = McpStdioClient(cfg, timeout=self.timeout, env=self.env)
        try:
            await client.start()
            infos = await client.list_tools()
            warnings = self._register_tools(name, infos)
        except Exception as exc:  # noqa: BLE001 - one broken connector is not fatal
            tail = client.stderr_text(10)
            await client.close()
            message = f"{type(exc).__name__}: {exc}"
            if tail:
                message += f"\nstderr tail:\n{tail}"
            self._states[name] = self._state(name, STATE_ERROR, error=message)
            raise McpError(f"MCP server '{name}' failed to start: {exc}") from exc

        self._clients[name] = client
        state = self._state(name, STATE_RUNNING, tool_count=len(infos))
        if warnings:
            state["warnings"] = warnings
        self._states[name] = state
        log.info("MCP server %s ready with %s tool(s)", name, len(infos))
        return client

    async def _stop_server(self, name: str) -> None:
        client = self._clients.pop(name, None)
        if client is not None:
            await client.close()
        names = self._tool_names.pop(name, [])
        self._remote_tools.pop(name, None)
        for tool_name in names:
            if self.registry is not None:
                self.registry.unregister(tool_name)
        if self.permissions is not None and names:
            self.permissions.remove_auto_allow(*names)

    async def stop_all(self) -> None:
        for name in reversed(list(self.config.servers)):
            cfg = self.config.get(name)
            await self._stop_server(name)
            self._states[name] = self._state(
                name, STATE_DISABLED if cfg is not None and cfg.disabled else STATE_STOPPED
            )

    async def reload(self) -> dict[str, str]:
        """Re-read the config file, then restart everything (connector market install)."""
        new_config = load_mcp_config(self.config.path) if self.config.path else McpConfig()
        await self.stop_all()
        self.config = new_config
        self._states.clear()
        return await self.start_all()

    async def restart(self, name: str) -> McpStdioClient | HttpMcpClient:
        if self.config.get(name) is None:
            raise McpError(f"unknown MCP server: {name}")
        return await self._start_server(name)

    async def stop(self, name: str) -> None:
        await self._stop_server(name)
        self._states[name] = self._state(name, STATE_STOPPED)

    async def start(self, name: str) -> McpStdioClient | HttpMcpClient:
        return await self._start_server(name)

    async def __aenter__(self) -> McpManager:
        await self.start_all()
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.stop_all()

    # -- registry ------------------------------------------------------------
    def _register_tools(self, server: str, infos: list[McpToolInfo]) -> list[str]:
        if self.registry is None:
            raise McpError("McpManager has no ToolRegistry bound")
        cfg = self.config.get(server)
        names: list[str] = []
        mapping: dict[str, str] = {}
        warnings: list[str] = []
        for info in infos:
            tool = McpTool(
                server=server,
                remote_name=info.name,
                description=info.description,
                input_schema=info.input_schema,
                annotations=info.annotations,
                caller=self.call_tool,
            )
            if tool.name in self.registry:
                # Built-ins never start with ``mcp__``; a clash means another
                # server advertised the same sanitised name. First one wins.
                warnings.append(f"tool name collision, skipped: {tool.name}")
                continue
            self.registry.register(tool)
            names.append(tool.name)
            mapping[info.name] = tool.name
        self._tool_names[server] = names
        self._remote_tools[server] = mapping
        if cfg is not None and self.permissions is not None:
            self.permissions.add_auto_allow(*self._auto_approved(server))
        return warnings

    def _auto_approved(self, server: str) -> list[str]:
        cfg = self.config.get(server)
        mapping = self._remote_tools.get(server) or {}
        if cfg is None:
            return []
        if cfg.auto_approve:
            return list(mapping.values())
        return [mapping[name] for name in cfg.auto_approve_tools if name in mapping]

    # -- execution -----------------------------------------------------------
    async def call_tool(
        self, server: str, tool: str, args: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        client = self._clients.get(server)
        if client is None:
            state = self._states.get(server, {}).get("state")
            detail = f" (state={state})" if state else ""
            raise McpError(f"MCP server '{server}' is not running{detail}")
        return await client.call_tool(tool, dict(args or {}), timeout=self.timeout)

    async def execute(self, name: str, args: dict[str, Any] | None, ctx: ToolContext) -> Any:
        """Run a namespaced MCP tool through the registry (convenience/test helper)."""
        if self.registry is None:
            raise McpError("McpManager has no ToolRegistry bound")
        return await self.registry.execute(name, args, ctx)

    # -- introspection -------------------------------------------------------
    def status(self) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        for name, cfg in self.config.servers.items():
            state = self._states.get(name) or self._state(
                name, STATE_DISABLED if cfg.disabled else STATE_STOPPED
            )
            client = self._clients.get(name)
            row = {
                **state,
                "name": name,
                "command": cfg.command,
                "transport": cfg.transport,
                "url": cfg.url,
                "autoApprove": cfg.auto_approve,
                "autoApproveTools": list(cfg.auto_approve_tools),
                "restarts": client.restarts if client is not None else 0,
                "pid": client.pid if client is not None else None,
            }
            rows.append(row)
        return rows

    def get_status(self, name: str) -> dict[str, Any] | None:
        return next((row for row in self.status() if row["name"] == name), None)

    def tool_names(self, name: str | None = None) -> list[str]:
        if name is not None:
            return list(self._tool_names.get(name, []))
        return [tool for names in self._tool_names.values() for tool in names]

    def tool_catalog(self, name: str | None = None) -> list[dict[str, Any]]:
        """Flat tool list for the desktop connector UI (read-only annotations included)."""
        servers = [name] if name is not None else list(self._tool_names)
        rows: list[dict[str, Any]] = []
        for server in servers:
            for remote, registered in (self._remote_tools.get(server) or {}).items():
                tool = self.registry.get(registered) if self.registry is not None else None
                annotations = getattr(tool, "annotations", {}) if tool is not None else {}
                rows.append(
                    {
                        "server": server,
                        "name": registered,
                        "remoteName": remote,
                        "description": getattr(tool, "description", "") if tool else "",
                        "readOnlyHint": bool(annotations.get("readOnlyHint")),
                    }
                )
        return rows

    def stderr(self, name: str, limit: int = 50) -> str:
        client = self._clients.get(name)
        return client.stderr_text(limit) if client is not None else ""

    @staticmethod
    def _state(
        name: str, state: str, *, error: str | None = None, tool_count: int = 0
    ) -> dict[str, Any]:
        return {"state": state, "error": error, "toolCount": tool_count}


__all__ = [
    "STATE_DISABLED",
    "STATE_ERROR",
    "STATE_RUNNING",
    "STATE_STARTING",
    "STATE_STOPPED",
    "McpManager",
    "make_tool_name",
]
