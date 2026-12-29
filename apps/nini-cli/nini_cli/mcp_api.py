"""Client for the frozen v1.4 MCP routes (``/api/mcp/**``).

The service owns the connector processes; this module only speaks HTTP and
normalises the payloads so the CLI keeps working across small shape differences
(a bare list vs. ``{"servers": [...]}``, ``state`` vs. ``status``, ...).

A service that predates these routes answers 404/405/501: that is reported as
:class:`McpUnsupported` ("service 版本不支持 MCP，请升级", exit 2) instead of a
traceback, because "no such route" and "MCP is broken" are different problems.

Every route has an ``*_async`` core plus a blocking wrapper (``asyncio.run``) so
one-shot commands stay simple while ``nini mcp test`` can chain calls in a
single event loop.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any
from urllib.parse import quote

import httpx
from nini_protocol import trust_env_for_url

from nini_cli.config import Config
from nini_cli.i18n import t
from nini_cli.relay_api import error_message, headers, json_body

UNSUPPORTED_STATUS = {404, 405, 501}
SERVER_NOT_FOUND_CODES = {"not_found", "server_not_found", "mcp_server_not_found"}


class McpError(Exception):
    """The service answered, but the request failed (exit 1)."""

    exit_code = 1


class McpUnsupported(McpError):
    """The service has no MCP surface at all (exit 2, "please upgrade")."""

    exit_code = 2


def client(cfg: Config, timeout: float = 15.0) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        base_url=cfg.service_url,
        headers=headers(),
        timeout=timeout,
        trust_env=trust_env_for_url(cfg.service_url),
    )


def _quote(name: str) -> str:
    return quote(name, safe="")


def _is_unknown_server(response: httpx.Response) -> bool:
    payload = json_body(response)
    if payload is None:
        return False
    return payload.get("code") in SERVER_NOT_FOUND_CODES


def check(response: httpx.Response, *, per_server: bool = False) -> None:
    if response.status_code < 400:
        return
    if response.status_code in UNSUPPORTED_STATUS:
        # A per-server route can 404 because *that server* is unknown; a plain
        # 404 (or one on a collection route) means the whole surface is absent.
        if per_server and _is_unknown_server(response):
            raise McpError(error_message(response))
        raise McpUnsupported(t("cli.mcp.unsupported"))
    raise McpError(f"HTTP {response.status_code}: {error_message(response)}")


def _payload(response: httpx.Response) -> dict[str, Any]:
    payload = json_body(response)
    return payload if payload is not None else {}


# --------------------------------------------------------------------- config


class ConfigSnapshot:
    """``GET /api/mcp/config`` → ``{path, raw, warnings}`` from the service.

    The service owns the file and speaks the raw document (not a decoded tree)
    so unknown keys and formatting survive a CLI round-trip. A decoded document
    is still accepted defensively for an older/newer service shape.
    """

    def __init__(
        self,
        raw: str,
        path: str | None = None,
        warnings: list[str] | None = None,
    ) -> None:
        self.raw = raw
        self.path = path
        self.warnings = list(warnings or [])

    def document(self) -> dict[str, Any]:
        if not self.raw.strip():
            return {}
        try:
            decoded = json.loads(self.raw)
        except ValueError as exc:
            location = self.path or "the service config"
            raise McpError(
                f"{location} is not valid JSON ({exc}); fix it in the desktop editor "
                "or by hand before using `nini mcp add/rm`"
            ) from exc
        if not isinstance(decoded, dict):
            raise McpError(f"{location} must contain a JSON object, got {type(decoded).__name__}")
        return decoded


def _snapshot(payload: dict[str, Any]) -> ConfigSnapshot:
    raw = payload.get("raw")
    warnings = payload.get("warnings")
    path = payload.get("path")
    if isinstance(raw, str):
        return ConfigSnapshot(
            raw,
            path if isinstance(path, str) else None,
            [str(item) for item in warnings] if isinstance(warnings, list) else [],
        )
    # Defensive: a service that returns the decoded document instead.
    body = {key: value for key, value in payload.items() if key not in {"path", "warnings"}}
    return ConfigSnapshot(
        json.dumps(body, indent=2, ensure_ascii=False) + "\n" if body else "",
        path if isinstance(path, str) else None,
        [str(item) for item in warnings] if isinstance(warnings, list) else [],
    )


async def get_config_async(cfg: Config) -> ConfigSnapshot:
    async with client(cfg) as http:
        response = await http.get("/api/mcp/config")
    check(response)
    return _snapshot(_payload(response))


def get_config(cfg: Config) -> ConfigSnapshot:
    return asyncio.run(get_config_async(cfg))


async def put_config_async(cfg: Config, raw: str) -> dict[str, Any]:
    async with client(cfg) as http:
        response = await http.put("/api/mcp/config", json={"raw": raw})
    check(response)
    return _payload(response)


def put_config(cfg: Config, raw: str) -> dict[str, Any]:
    return asyncio.run(put_config_async(cfg, raw))


class ConfigDoc:
    """The server map plus whatever else the document carried."""

    def __init__(
        self,
        key: str = "mcpServers",
        servers: dict[str, dict[str, Any]] | None = None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        self.key = key
        self.servers = servers or {}
        self.extra = extra or {}


def _as_servers(raw: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {str(name): dict(entry) for name, entry in raw.items() if isinstance(entry, dict)}


def parse_config(payload: dict[str, Any]) -> ConfigDoc:
    """Accept ``{mcpServers}``, ``{servers}`` or ``{config:{mcpServers}}``."""
    if isinstance(payload.get("mcpServers"), dict):
        extra = {name: value for name, value in payload.items() if name != "mcpServers"}
        return ConfigDoc("mcpServers", _as_servers(payload["mcpServers"]), extra)
    if isinstance(payload.get("servers"), dict):
        extra = {name: value for name, value in payload.items() if name != "servers"}
        return ConfigDoc("servers", _as_servers(payload["servers"]), extra)
    nested = payload.get("config")
    if isinstance(nested, dict) and isinstance(nested.get("mcpServers"), dict):
        extra = {name: value for name, value in payload.items() if name != "config"}
        extra["config"] = {name: value for name, value in nested.items() if name != "mcpServers"}
        return ConfigDoc("config.mcpServers", _as_servers(nested["mcpServers"]), extra)
    return ConfigDoc("mcpServers", {}, dict(payload))


def dump_config(doc: ConfigDoc) -> dict[str, Any]:
    payload = dict(doc.extra)
    if doc.key == "config.mcpServers":
        nested = dict(payload.get("config") or {})
        nested["mcpServers"] = doc.servers
        payload["config"] = nested
    else:
        payload[doc.key] = doc.servers
    return payload


def dump_raw(doc: ConfigDoc) -> str:
    """Serialise the document the way the service expects (a JSON string)."""
    return json.dumps(dump_config(doc), indent=2, ensure_ascii=False) + "\n"


def save_doc(cfg: Config, doc: ConfigDoc) -> dict[str, Any]:
    return put_config(cfg, dump_raw(doc))


# -------------------------------------------------------------------- servers


def _state(item: dict[str, Any]) -> str:
    for key in ("state", "status"):
        value = item.get(key)
        if isinstance(value, str) and value:
            return value
    if isinstance(item.get("running"), bool):
        return "running" if item["running"] else "stopped"
    if item.get("disabled") is True:
        return "disabled"
    return "unknown"


def _tool_count(item: dict[str, Any]) -> int | None:
    for key in ("tool_count", "tools_count", "toolCount"):
        value = item.get(key)
        if isinstance(value, int):
            return value
    tools = item.get("tools")
    if isinstance(tools, list):
        return len(tools)
    if isinstance(tools, int):
        return tools
    return None


def _error(item: dict[str, Any]) -> str | None:
    for key in ("error", "last_error", "message"):
        value = item.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
        if isinstance(value, dict):
            message = value.get("message") or value.get("detail")
            if isinstance(message, str) and message.strip():
                return message.strip()
    return None


def normalize_servers(payload: Any) -> list[dict[str, Any]]:
    items: list[Any]
    if isinstance(payload, list):
        items = payload
    elif isinstance(payload, dict):
        items = []
        for key in ("servers", "items", "data"):
            if isinstance(payload.get(key), list):
                items = payload[key]
                break
        else:
            if isinstance(payload.get("servers"), dict):
                items = list(payload["servers"].values())
    else:
        items = []

    servers: list[dict[str, Any]] = []
    for item in items:
        if isinstance(item, str):
            servers.append({"name": item, "state": "unknown", "tools": None, "error": None})
            continue
        if not isinstance(item, dict):
            continue
        name = item.get("name") or item.get("id")
        if not isinstance(name, str) or not name:
            continue
        servers.append(
            {
                "name": name,
                "state": _state(item),
                "tools": _tool_count(item),
                "error": _error(item),
            }
        )
    return servers


async def list_servers_async(cfg: Config) -> list[dict[str, Any]]:
    async with client(cfg) as http:
        response = await http.get("/api/mcp/servers")
    check(response)
    return normalize_servers(_payload(response) if response.text else [])


def list_servers(cfg: Config) -> list[dict[str, Any]]:
    return asyncio.run(list_servers_async(cfg))


async def server_action_async(cfg: Config, name: str, action: str) -> dict[str, Any]:
    async with client(cfg) as http:
        response = await http.post(f"/api/mcp/servers/{_quote(name)}/{action}")
    check(response, per_server=True)
    return _payload(response)


def server_action(cfg: Config, name: str, action: str) -> dict[str, Any]:
    return asyncio.run(server_action_async(cfg, name, action))


async def reload_async(cfg: Config) -> dict[str, Any]:
    async with client(cfg) as http:
        response = await http.post("/api/mcp/reload")
    check(response)
    return _payload(response)


def reload(cfg: Config) -> dict[str, Any]:
    return asyncio.run(reload_async(cfg))


def normalize_tools(payload: Any) -> list[dict[str, Any]]:
    items: list[Any]
    if isinstance(payload, list):
        items = payload
    elif isinstance(payload, dict):
        items = []
        for key in ("tools", "items", "data"):
            if isinstance(payload.get(key), list):
                items = payload[key]
                break
    else:
        items = []

    tools: list[dict[str, Any]] = []
    for item in items:
        if isinstance(item, str):
            tools.append({"name": item, "description": "", "source": ""})
            continue
        if not isinstance(item, dict):
            continue
        name = item.get("name") or item.get("id")
        if not isinstance(name, str) or not name:
            continue
        description = item.get("description")
        if not isinstance(description, str):
            description = ""
        source = item.get("server")
        tools.append(
            {
                "name": name,
                "description": description,
                "source": source if isinstance(source, str) else "",
            }
        )
    return tools


async def server_tools_async(cfg: Config, name: str) -> list[dict[str, Any]]:
    async with client(cfg) as http:
        response = await http.get(f"/api/mcp/servers/{_quote(name)}/tools")
    check(response, per_server=True)
    return normalize_tools(_payload(response) if response.text else [])


def server_tools(cfg: Config, name: str) -> list[dict[str, Any]]:
    return asyncio.run(server_tools_async(cfg, name))


def logs_text(payload: Any, response_text: str = "") -> str:
    """``{"lines": [...]}`` / ``{"logs": "..."}`` / plain text → one string."""
    if isinstance(payload, dict):
        lines = payload.get("lines")
        if isinstance(lines, list):
            return "\n".join(str(line) for line in lines)
        for key in ("logs", "log", "text"):
            value = payload.get(key)
            if isinstance(value, str):
                return value
    if response_text:
        try:
            decoded = json.loads(response_text)
        except ValueError:
            return response_text
        if isinstance(decoded, str):
            return decoded
    return ""


async def fetch_logs_async(cfg: Config, name: str, limit: int = 200) -> str:
    async with client(cfg) as http:
        response = await http.get(f"/api/mcp/servers/{_quote(name)}/logs", params={"limit": limit})
    check(response, per_server=True)
    return logs_text(json_body(response), response.text)


def server_logs(cfg: Config, name: str, limit: int = 200) -> str:
    return asyncio.run(fetch_logs_async(cfg, name, limit))


__all__ = [
    "ConfigDoc",
    "ConfigSnapshot",
    "McpError",
    "McpUnsupported",
    "check",
    "client",
    "dump_config",
    "dump_raw",
    "fetch_logs_async",
    "get_config",
    "get_config_async",
    "list_servers",
    "list_servers_async",
    "logs_text",
    "normalize_servers",
    "normalize_tools",
    "parse_config",
    "put_config",
    "put_config_async",
    "reload",
    "reload_async",
    "save_doc",
    "server_action",
    "server_action_async",
    "server_logs",
    "server_tools",
    "server_tools_async",
]
