"""Load ``~/.nini/mcp.json`` (WorkBuddy / Claude Desktop compatible).

Shape::

    {
      "mcpServers": {
        "volcano-mem0": {
          "command": "npx",
          "args": ["-y", "@volcengine/mem0-mcp"],
          "env": {"MEM0_API_KEY": "${MEM0_API_KEY}"},
          "disabled": false,
          "autoApprove": true
        },
        "remote": {
          "url": "https://mcp.example.com/mcp",
          "headers": {"Authorization": "Bearer ${MCP_TOKEN}"}
        }
      }
    }

Rules
-----
* The path is injectable (``NINI_MCP_CONFIG`` overrides the default) so the
  desktop app and tests never touch the real ``~/.nini``.
* A missing file is an empty config, not an error: the feature is opt-in.
* A structurally broken file (invalid JSON, ``mcpServers`` not an object) always
  raises :class:`McpConfigError`: silently running zero servers would look like
  "MCP is broken" with no signal.
* A single malformed server entry is skipped with a warning by default
  (``strict=True`` turns it into an error), so one bad connector cannot take
  down every other connector.
* ``${VAR}`` is expanded in the server ``env`` values, ``args``, ``url`` and
  ``headers`` values. Undefined variables expand to ``""`` and produce a warning
  instead of a hard failure.
* Two transports are supported: ``command`` (stdio, the default) and ``url``
  (MCP Streamable HTTP, ``http://`` / ``https://``). They are mutually exclusive.
  ``ws://`` / ``wss://`` are rejected with a hint — this client speaks HTTP POST
  + optional SSE, not a WebSocket.
"""

from __future__ import annotations

import json
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

DEFAULT_CONFIG_PATH = "~/.nini/mcp.json"
CONFIG_ENV_VAR = "NINI_MCP_CONFIG"

_SERVER_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_VAR = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")


class McpConfigError(Exception):
    """The MCP config file is present but unusable as a whole."""

    code = "mcp_config_error"


@dataclass(slots=True)
class McpServerConfig:
    name: str
    command: str = ""
    args: tuple[str, ...] = ()
    env: dict[str, str] = field(default_factory=dict)
    cwd: str | None = None
    # ``stdio`` spawns ``command``; ``http`` POSTs JSON-RPC to ``url``.
    transport: str = "stdio"
    url: str | None = None
    headers: dict[str, str] = field(default_factory=dict)
    disabled: bool = False
    # ``autoApprove: true`` approves every tool of this server; a list approves
    # only the named tools (read-only ones, typically).
    auto_approve: bool = False
    auto_approve_tools: tuple[str, ...] = ()

    @property
    def label(self) -> str:
        if self.transport == "http":
            return self.url or ""
        return f"{self.command} {' '.join(self.args)}".strip()


@dataclass(slots=True)
class McpConfig:
    servers: dict[str, McpServerConfig] = field(default_factory=dict)
    path: Path | None = None
    warnings: list[str] = field(default_factory=list)

    @property
    def enabled(self) -> list[McpServerConfig]:
        return [server for server in self.servers.values() if not server.disabled]

    def get(self, name: str) -> McpServerConfig | None:
        return self.servers.get(name)


def expand(value: str, environ: Mapping[str, str], warnings: list[str], where: str) -> str:
    """Expand ``${VAR}`` references; undefined variables become ``""`` + warning."""

    def replace(match: re.Match[str]) -> str:
        key = match.group(1)
        if key not in environ:
            warnings.append(f"{where}: undefined variable ${{{key}}} expanded to empty")
            return ""
        return str(environ[key])

    return _VAR.sub(replace, value)


def _as_str(value: Any, *, where: str, warnings: list[str]) -> str | None:
    if isinstance(value, str):
        return value
    warnings.append(f"{where}: expected a string, got {type(value).__name__}")
    return None


def _bool(value: Any, *, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    return default


def _parse_auto_approve(
    entry: Mapping[str, Any],
    where: str,
    warnings: list[str],
) -> tuple[bool, tuple[str, ...]] | None:
    raw_auto = entry.get("autoApprove", entry.get("auto_approve", entry.get("auto_approved")))
    auto_approve = False
    auto_tools: list[str] = []
    if isinstance(raw_auto, bool):
        auto_approve = raw_auto
    elif isinstance(raw_auto, list):
        for index, item in enumerate(raw_auto):
            text = _as_str(item, where=f"{where}.autoApprove[{index}]", warnings=warnings)
            if text is None:
                return None
            auto_tools.append(text)
    elif raw_auto is not None:
        warnings.append(f"{where}: 'autoApprove' must be a boolean or a list of tool names")
        return None
    return auto_approve, tuple(auto_tools)


def _parse_headers(
    entry: Mapping[str, Any],
    *,
    environ: Mapping[str, str],
    where: str,
    warnings: list[str],
) -> dict[str, str] | None:
    raw_headers = entry.get("headers", {})
    if raw_headers is None:
        raw_headers = {}
    if not isinstance(raw_headers, dict):
        warnings.append(f"{where}: 'headers' must be an object")
        return None
    headers: dict[str, str] = {}
    for key, value in raw_headers.items():
        if not isinstance(key, str) or not key:
            warnings.append(f"{where}.headers: invalid key {key!r}")
            return None
        text = _as_str(value, where=f"{where}.headers.{key}", warnings=warnings)
        if text is None:
            return None
        headers[key] = expand(text, environ, warnings, f"{where}.headers.{key}")
    return headers


def _parse_stdio_server(
    name: str,
    entry: Mapping[str, Any],
    *,
    environ: Mapping[str, str],
    warnings: list[str],
    where: str,
    auto_approve: bool,
    auto_tools: tuple[str, ...],
) -> McpServerConfig | None:
    command = entry.get("command")
    if not isinstance(command, str) or not command.strip():
        warnings.append(f"{where}: missing non-empty 'command' or 'url'")
        return None

    raw_args = entry.get("args", [])
    if raw_args is None:
        raw_args = []
    if not isinstance(raw_args, list):
        warnings.append(f"{where}: 'args' must be a list of strings")
        return None
    args: list[str] = []
    for index, item in enumerate(raw_args):
        text = _as_str(item, where=f"{where}.args[{index}]", warnings=warnings)
        if text is None:
            return None
        args.append(expand(text, environ, warnings, f"{where}.args[{index}]"))

    raw_env = entry.get("env", {})
    if raw_env is None:
        raw_env = {}
    if not isinstance(raw_env, dict):
        warnings.append(f"{where}: 'env' must be an object")
        return None
    env: dict[str, str] = {}
    for key, value in raw_env.items():
        if not isinstance(key, str) or not key:
            warnings.append(f"{where}.env: invalid key {key!r}")
            return None
        text = _as_str(value, where=f"{where}.env.{key}", warnings=warnings)
        if text is None:
            return None
        # Env values may reference the parent environment; after expansion the
        # child process also inherits the parent env, so an empty value is fine.
        env[key] = expand(text, environ, warnings, f"{where}.env.{key}")

    cwd = entry.get("cwd")
    if cwd is not None and not isinstance(cwd, str):
        warnings.append(f"{where}: 'cwd' must be a string")
        return None

    return McpServerConfig(
        name=name,
        command=expand(command.strip(), environ, warnings, f"{where}.command"),
        args=tuple(args),
        env=env,
        cwd=cwd,
        transport="stdio",
        disabled=_bool(entry.get("disabled")),
        auto_approve=auto_approve,
        auto_approve_tools=auto_tools,
    )


def _parse_http_server(
    name: str,
    entry: Mapping[str, Any],
    *,
    environ: Mapping[str, str],
    warnings: list[str],
    where: str,
    auto_approve: bool,
    auto_tools: tuple[str, ...],
) -> McpServerConfig | None:
    raw_url = entry.get("url")
    if not isinstance(raw_url, str) or not raw_url.strip():
        warnings.append(f"{where}: HTTP transport requires a non-empty 'url'")
        return None
    url = expand(raw_url.strip(), environ, warnings, f"{where}.url")
    scheme = urlsplit(url).scheme.lower()
    if scheme in ("ws", "wss"):
        warnings.append(
            f"{where}: websocket URLs are not supported; use an http:// or https:// "
            "'url' (MCP Streamable HTTP), or a stdio 'command'"
        )
        return None
    if scheme not in ("http", "https"):
        warnings.append(f"{where}: 'url' must start with http:// or https://")
        return None
    headers = _parse_headers(entry, environ=environ, where=where, warnings=warnings)
    if headers is None:
        return None
    if "args" in entry or "env" in entry or "cwd" in entry:
        warnings.append(f"{where}: 'args'/'env'/'cwd' are ignored for an HTTP server")
    return McpServerConfig(
        name=name,
        transport="http",
        url=url,
        headers=headers,
        disabled=_bool(entry.get("disabled")),
        auto_approve=auto_approve,
        auto_approve_tools=auto_tools,
    )


def _parse_server(
    name: str,
    entry: Any,
    *,
    environ: Mapping[str, str],
    warnings: list[str],
) -> McpServerConfig | None:
    where = f"mcpServers.{name}"
    if not isinstance(entry, dict):
        warnings.append(f"{where}: expected an object, got {type(entry).__name__}")
        return None

    raw_transport = entry.get("transport")
    if raw_transport is not None:
        if not isinstance(raw_transport, str) or raw_transport not in ("stdio", "http"):
            warnings.append(f"{where}: 'transport' must be 'stdio' or 'http'")
            return None
        transport = raw_transport
    else:
        transport = None

    has_command = "command" in entry
    has_url = "url" in entry
    if has_command and has_url:
        warnings.append(f"{where}: 'command' (stdio) and 'url' (http) are mutually exclusive")
        return None
    if transport == "stdio" and has_url:
        warnings.append(f"{where}: transport 'stdio' requires 'command', not 'url'")
        return None
    if transport == "http" and has_command:
        warnings.append(f"{where}: transport 'http' requires 'url', not 'command'")
        return None

    auto = _parse_auto_approve(entry, where, warnings)
    if auto is None:
        return None
    auto_approve, auto_tools = auto

    if has_url or transport == "http":
        return _parse_http_server(
            name,
            entry,
            environ=environ,
            warnings=warnings,
            where=where,
            auto_approve=auto_approve,
            auto_tools=auto_tools,
        )
    return _parse_stdio_server(
        name,
        entry,
        environ=environ,
        warnings=warnings,
        where=where,
        auto_approve=auto_approve,
        auto_tools=auto_tools,
    )


def _extract_servers(root: Any, path: Path, warnings: list[str]) -> Any:
    if not isinstance(root, dict):
        raise McpConfigError(f"mcp config {path} must be a JSON object")
    if "mcpServers" in root:
        servers = root["mcpServers"]
    elif "servers" in root:
        servers = root["servers"]
    elif root and all(
        isinstance(value, dict) and ("command" in value or "url" in value)
        for value in root.values()
    ):
        # Tolerate a bare map of name -> server (common hand-written variant).
        servers = root
    else:
        return {}
    if not isinstance(servers, dict):
        raise McpConfigError(f"mcp config {path}: 'mcpServers' must be an object")
    return servers


def load_mcp_config(
    path: str | Path | None = None,
    *,
    environ: Mapping[str, str] | None = None,
    strict: bool = False,
) -> McpConfig:
    """Read and validate the MCP config.

    ``strict=True`` turns a malformed server entry into :class:`McpConfigError`
    instead of skipping it with a warning.
    """
    env = dict(os.environ if environ is None else environ)
    raw_path = path or env.get(CONFIG_ENV_VAR) or DEFAULT_CONFIG_PATH
    resolved = Path(raw_path).expanduser()
    config = McpConfig(servers={}, path=resolved, warnings=[])

    if not resolved.exists():
        config.warnings.append(f"mcp config not found: {resolved}")
        return config
    try:
        text = resolved.read_text(encoding="utf-8")
    except OSError as exc:  # pragma: no cover - unreadable path is environmental
        raise McpConfigError(f"cannot read mcp config {resolved}: {exc}") from exc
    try:
        root = json.loads(text) if text.strip() else {}
    except json.JSONDecodeError as exc:
        raise McpConfigError(f"invalid JSON in mcp config {resolved}: {exc}") from exc

    servers = _extract_servers(root, resolved, config.warnings)
    for name, entry in servers.items():
        if not isinstance(name, str) or not _SERVER_NAME.match(name):
            message = (
                f"invalid MCP server name {name!r}: use letters, digits, '.', '_' or '-' "
                "(must not be empty)"
            )
            if strict:
                raise McpConfigError(message)
            config.warnings.append(message)
            continue
        if "__" in name:
            # The registry namespace is ``mcp__<server>__<tool>``; a server name
            # containing ``__`` makes the name ambiguous when parsing events.
            message = f"invalid MCP server name {name!r}: '__' is reserved as a separator"
            if strict:
                raise McpConfigError(message)
            config.warnings.append(message)
            continue
        parsed = _parse_server(name, entry, environ=env, warnings=config.warnings)
        if parsed is None:
            if strict:
                raise McpConfigError(f"invalid MCP server entry {name!r} (see warnings)")
            continue
        config.servers[name] = parsed
    return config


__all__ = [
    "CONFIG_ENV_VAR",
    "DEFAULT_CONFIG_PATH",
    "McpConfig",
    "McpConfigError",
    "McpServerConfig",
    "expand",
    "load_mcp_config",
]
