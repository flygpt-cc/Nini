"""MCP (Model Context Protocol) client for Nini core.

Public surface::

    from nini_core.mcp import load_mcp_config, McpManager, McpStdioClient, HttpMcpClient

* :mod:`nini_core.mcp.config`  — ``~/.nini/mcp.json`` loading / validation
* :mod:`nini_core.mcp.client`  — stdio + Streamable HTTP JSON-RPC clients
* :mod:`nini_core.mcp.tools`   — namespaced tools + schema/argument bridge
* :mod:`nini_core.mcp.manager` — connector lifecycle bound to the runtime
"""

from __future__ import annotations

from .client import (
    PROTOCOL_VERSION,
    HttpMcpClient,
    McpError,
    McpProtocolError,
    McpRemoteError,
    McpServerCrashed,
    McpStdioClient,
    McpTimeout,
    McpToolInfo,
)
from .config import (
    DEFAULT_CONFIG_PATH,
    McpConfig,
    McpConfigError,
    McpServerConfig,
    load_mcp_config,
)
from .manager import (
    STATE_DISABLED,
    STATE_ERROR,
    STATE_RUNNING,
    STATE_STARTING,
    STATE_STOPPED,
    McpManager,
)
from .tools import McpTool, make_tool_name, normalize_schema, validate_arguments

__all__ = [
    "DEFAULT_CONFIG_PATH",
    "PROTOCOL_VERSION",
    "STATE_DISABLED",
    "STATE_ERROR",
    "STATE_RUNNING",
    "STATE_STARTING",
    "STATE_STOPPED",
    "HttpMcpClient",
    "McpConfig",
    "McpConfigError",
    "McpError",
    "McpManager",
    "McpProtocolError",
    "McpRemoteError",
    "McpServerConfig",
    "McpServerCrashed",
    "McpStdioClient",
    "McpTimeout",
    "McpTool",
    "McpToolInfo",
    "load_mcp_config",
    "make_tool_name",
    "normalize_schema",
    "validate_arguments",
]
