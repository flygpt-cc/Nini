"""Nini Runtime Adapter SDK (contract §25).

Two halves, one protocol:

* **agent side** — :class:`~nini_adapter.server.AdapterServer`: subclass it,
  implement the 8 capability hooks, run ``run_stdio()`` / ``run_ws(url)``;
* **host side** — :class:`~nini_adapter.remote.RemoteRuntime`: a
  ``nini_core.api.Runtime`` that proxies to such an agent and restarts it.

``examples/echo-agent`` is a working Personal Agent built on the first half.
"""

from __future__ import annotations

from .config import AdapterSpec, config_path, read_runtime_section, resolve_spec
from .errors import (
    AdapterConfigError,
    AdapterFailed,
    AdapterProtocolError,
    AdapterSessionBusy,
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
from .remote import RemoteRuntime, probe, probe_sync
from .server import AdapterServer

__version__ = "0.4.1"

__all__ = [
    "ADAPTER_FAILED",
    "ADAPTER_PROTOCOL",
    "INVALID_PARAMS",
    "METHOD_NOT_FOUND",
    "METHODS",
    "SESSION_BUSY",
    "SESSION_NOT_FOUND",
    "AdapterConfigError",
    "AdapterError",
    "AdapterFailed",
    "AdapterProtocolError",
    "AdapterServer",
    "AdapterSessionBusy",
    "AdapterSpec",
    "AdapterTimeout",
    "AdapterUnavailable",
    "InvalidParams",
    "RemoteRuntime",
    "SessionBusy",
    "SessionNotFound",
    "__version__",
    "config_path",
    "decode",
    "encode",
    "probe",
    "probe_sync",
    "read_runtime_section",
    "resolve_spec",
]
