"""Nini Runtime Adapter SDK (contract §25).

Two halves, one protocol:

* **agent side** — :class:`~nini_adapter.server.AdapterServer`: subclass it,
  implement the 8 capability hooks, run ``run_stdio()`` / ``run_ws(url)``;
* **host side** — :class:`~nini_adapter.remote.RemoteRuntime`: a
  ``nini_core.api.Runtime`` that proxies to such an agent and restarts it.

``examples/echo-agent`` is a working Personal Agent built on the first half.
"""

from __future__ import annotations

from .config import (
    AdapterSpec,
    AgentSpec,
    config_path,
    default_agent,
    read_runtime_section,
    resolve_agents,
    resolve_spec,
)
from .errors import (
    AdapterAuthRequired,
    AdapterConfigError,
    AdapterFailed,
    AdapterProtocolError,
    AdapterSessionBusy,
    AdapterSessionMissing,
    AdapterTimeout,
    AdapterUnavailable,
)
from .protocol import (
    ADAPTER_FAILED,
    ADAPTER_PROTOCOL,
    INVALID_PARAMS,
    METHOD_NOT_FOUND,
    METHODS,
    SESSION_BUSY,
    SESSION_NOT_FOUND,
    AdapterError,
    InvalidParams,
    SessionBusy,
    SessionNotFound,
    decode,
    encode,
)
from .registry import AgentRegistry, UnknownAgent, registry_from_config
from .remote import RemoteRuntime, probe, probe_sync
from .router import AgentRouter, SessionBindings
from .server import AdapterServer
from .session_cache import SessionMetaCache, SessionRowCache

__version__ = "0.4.12"

__all__ = [
    "ADAPTER_FAILED",
    "ADAPTER_PROTOCOL",
    "AgentRegistry",
    "AgentRouter",
    "AgentSpec",
    "INVALID_PARAMS",
    "METHOD_NOT_FOUND",
    "METHODS",
    "SESSION_BUSY",
    "SESSION_NOT_FOUND",
    "AdapterAuthRequired",
    "AdapterConfigError",
    "AdapterError",
    "AdapterFailed",
    "AdapterProtocolError",
    "AdapterServer",
    "AdapterSessionBusy",
    "AdapterSessionMissing",
    "AdapterSpec",
    "AdapterTimeout",
    "AdapterUnavailable",
    "InvalidParams",
    "RemoteRuntime",
    "SessionBindings",
    "SessionMetaCache",
    "SessionBusy",
    "SessionNotFound",
    "SessionRowCache",
    "UnknownAgent",
    "__version__",
    "config_path",
    "default_agent",
    "decode",
    "encode",
    "probe",
    "probe_sync",
    "read_runtime_section",
    "registry_from_config",
    "resolve_agents",
    "resolve_spec",
]
