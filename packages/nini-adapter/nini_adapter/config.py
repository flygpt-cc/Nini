"""Where the daemon finds an adapter: ``~/.nini/config.toml`` ``[runtime]`` (§25).

```toml
[runtime]
kind = "adapter"                                     # core | stub | adapter
command = ["my-agent", "--nini-adapter"]             # stdio transport
# or
url = "ws://127.0.0.1:7788/adapter"                  # socket transport
cwd = "/path/to/project"                             # optional
env = { MY_AGENT_MODE = "nini" }                     # optional extra env
handshake_timeout = 10.0                             # optional
```

Environment wins over the file (so a shell can try an adapter without editing it):

* ``NINI_RUNTIME=adapter`` — turns adapter mode on (the daemon already honours it);
* ``NINI_ADAPTER_CMD="my-agent --nini-adapter"`` — shlex-split into ``command``;
* ``NINI_ADAPTER_URL="ws://127.0.0.1:7788/adapter"`` — socket transport;
* ``NINI_ADAPTER_TIMEOUT=10`` — handshake/request timeout in seconds.

The file is read with :mod:`tomllib` (stdlib); a malformed file raises
:class:`~nini_adapter.errors.AdapterConfigError` so the daemon can report it
instead of silently booting a stub.
"""

from __future__ import annotations

import os
import shlex
import tomllib
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .errors import AdapterConfigError

ADAPTER_MODE = "adapter"
DEFAULT_HANDSHAKE_TIMEOUT = 10.0
DEFAULT_REQUEST_TIMEOUT = 60.0


@dataclass(slots=True)
class AdapterSpec:
    """Everything needed to reach one agent through the adapter protocol."""

    command: list[str] | None = None
    url: str | None = None
    cwd: str | None = None
    env: dict[str, str] = field(default_factory=dict)
    handshake_timeout: float = DEFAULT_HANDSHAKE_TIMEOUT
    request_timeout: float = DEFAULT_REQUEST_TIMEOUT
    restart: bool = True
    restart_backoff: tuple[float, ...] = (0.25, 0.5, 1.0, 2.0, 5.0)

    @property
    def transport(self) -> str:
        return "ws" if self.url else "stdio"

    def describe(self) -> str:
        if self.url:
            return f"ws {self.url}"
        return " ".join(self.command or ())

    def __post_init__(self) -> None:
        if not self.command and not self.url:
            raise AdapterConfigError(
                "adapter runtime needs either `command = [...]` or `url = \"ws://...\"` "
                "under [runtime] in ~/.nini/config.toml (or NINI_ADAPTER_CMD)"
            )
        if self.command and self.url:
            raise AdapterConfigError("adapter runtime accepts `command` or `url`, not both")
        if self.url and not self.url.startswith(("ws://", "wss://")):
            raise AdapterConfigError(f"adapter url must be ws:// or wss://, got {self.url!r}")
        self.handshake_timeout = _positive(self.handshake_timeout, DEFAULT_HANDSHAKE_TIMEOUT)
        self.request_timeout = _positive(self.request_timeout, DEFAULT_REQUEST_TIMEOUT)


def _positive(value: Any, default: float) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    return parsed if parsed > 0 else default


def config_path(home: str | Path | None = None) -> Path:
    """``$NINI_HOME/config.toml`` (default ``~/.nini/config.toml``)."""
    base = Path(home or os.environ.get("NINI_HOME") or (Path.home() / ".nini"))
    return base.expanduser() / "config.toml"


def read_runtime_section(path: str | Path | None = None) -> dict[str, Any]:
    """The raw ``[runtime]`` table; empty when the file/section is absent."""
    target = Path(path) if path is not None else config_path()
    try:
        raw = target.read_bytes()
    except FileNotFoundError:
        return {}
    except OSError as exc:
        raise AdapterConfigError(f"cannot read {target}: {exc}") from None
    try:
        data = tomllib.loads(raw.decode("utf-8"))
    except (tomllib.TOMLDecodeError, UnicodeDecodeError) as exc:
        raise AdapterConfigError(f"{target} is not valid TOML: {exc}") from None
    section = data.get("runtime") if isinstance(data, Mapping) else None
    return dict(section) if isinstance(section, Mapping) else {}


def runtime_kind(section: Mapping[str, Any], environ: Mapping[str, str] | None = None) -> str:
    env = os.environ if environ is None else environ
    return str(env.get("NINI_RUNTIME") or section.get("kind") or "").strip().lower()


def resolve_spec(
    *,
    home: str | Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> AdapterSpec | None:
    """Build the adapter target, or ``None`` when the daemon is not in adapter mode.

    Raises :class:`AdapterConfigError` when adapter mode is requested but the
    command/url is missing — the daemon turns that into a loud fallback instead
    of pretending an adapter is running.
    """
    env = os.environ if environ is None else environ
    section = read_runtime_section(config_path(home))
    if runtime_kind(section, env) != ADAPTER_MODE:
        return None

    command: list[str] | None = None
    url = _clean(env.get("NINI_ADAPTER_URL")) or _clean(section.get("url"))
    raw_command = env.get("NINI_ADAPTER_CMD")
    if raw_command:
        command = shlex.split(raw_command)
    elif isinstance(section.get("command"), Sequence) and not isinstance(
        section.get("command"), str
    ):
        command = [str(part) for part in section["command"]]
    if command == []:
        command = None

    timeout = _positive(
        env.get("NINI_ADAPTER_TIMEOUT") or section.get("handshake_timeout"),
        DEFAULT_HANDSHAKE_TIMEOUT,
    )
    request_timeout = _positive(
        env.get("NINI_ADAPTER_REQUEST_TIMEOUT") or section.get("request_timeout"),
        DEFAULT_REQUEST_TIMEOUT,
    )
    extra_env = {
        str(key): str(value)
        for key, value in dict(section.get("env") or {}).items()
        if isinstance(key, str)
    }
    spec = AdapterSpec(
        command=command,
        url=url,
        cwd=_clean(section.get("cwd")),
        env=extra_env,
        handshake_timeout=timeout,
        request_timeout=request_timeout,
        restart=bool(section.get("restart", True)),
    )
    return spec


def _clean(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


__all__ = [
    "ADAPTER_MODE",
    "AdapterSpec",
    "config_path",
    "read_runtime_section",
    "resolve_spec",
    "runtime_kind",
]
