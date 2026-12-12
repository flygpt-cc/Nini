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

Several agents may live in one daemon. Declare them as ``[[agents]]`` and name the
one new sessions bind to by default::

```toml
[runtime]
kind = "adapter"
default = "opencode"              # id of the agent new sessions bind to

[[runtime.agents]]
id = "opencode"                   # stable id; the session row remembers it
name = "OpenCode"                 # display name, defaults to `id`
command = ["nini-opencode-http", "--workspace", "/path/to/project"]

[[runtime.agents]]
id = "doubao"
command = ["nini-agent-doubao"]

[[runtime.agents]]
id = "nini"
name = "Nini"
transport = "core"                # the daemon's own runtime, no process
```

OpenCode's default path is its **own HTTP/SSE API** (``nini-opencode-http``),
which attaches to the singleton ``opencode serve --service`` the TUI/desktop
already run — Nini and opencode then share one session store and one event
feed. The ACP bridge (``nini-acp-bridge --acp-command "opencode acp"``) is no
longer OpenCode's default; it stays the adapter for WorkBuddy and for custom
ACP agents (``nini agent add --command "<agent> --acp"``).

A profile is reached over ``transport = "stdio"`` (``command``), ``"ws"``
(``url``) or ``"core"`` (the daemon's built-in runtime). ``core`` is default
material plus a display name: it takes no command/url, at most one profile may
declare it, and it is what an unbonded session (history from before the
multi-agent switch) is reattached to.

Profiles live under `[runtime]` so one read of the file still describes every
agent. Each entry takes the same keys as `[runtime]` itself (`command` or `url`,
`cwd`, `env`, the two timeouts, `restart`) — nothing is inherited between them.

With no ``[[agents]]`` the single ``[runtime]`` command/url (below) is still read
as one implicit profile with id ``default``, so existing configs keep working.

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
import re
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


#: How the host reaches the profile. ``stdio``/``ws`` speak the adapter protocol;
#: ``core`` is the daemon's own in-process runtime (no process, no socket).
TRANSPORTS = ("stdio", "ws", "core")


@dataclass(slots=True)
class AdapterSpec:
    """Everything needed to reach one agent through the adapter protocol.

    ``transport`` may be declared explicitly (``transport = "core"`` is how the
    built-in runtime joins the multi-agent registry); when omitted it is inferred
    from ``url``/``command`` exactly as before, so existing configs are unchanged.
    """

    command: list[str] | None = None
    url: str | None = None
    cwd: str | None = None
    env: dict[str, str] = field(default_factory=dict)
    handshake_timeout: float = DEFAULT_HANDSHAKE_TIMEOUT
    request_timeout: float = DEFAULT_REQUEST_TIMEOUT
    restart: bool = True
    restart_backoff: tuple[float, ...] = (0.25, 0.5, 1.0, 2.0, 5.0)
    transport: str | None = None

    def describe(self) -> str:
        if self.transport == "core":
            return "core (in-process)"
        if self.url:
            return f"ws {self.url}"
        return " ".join(self.command or ())

    def __post_init__(self) -> None:
        declared = _clean(self.transport)
        declared = declared.lower() if declared is not None else None
        if declared is not None and declared not in TRANSPORTS:
            raise AdapterConfigError(
                f"runtime transport must be one of {', '.join(TRANSPORTS)}, got {declared!r}"
            )
        if declared == "core":
            # The built-in runtime lives in this daemon: there is no command or
            # socket to launch, and configuring one would be silently ignored.
            if self.command or self.url:
                raise AdapterConfigError(
                    'transport = "core" is the in-process runtime; it takes no `command` or `url`'
                )
            self.transport = "core"
            self.handshake_timeout = _positive(self.handshake_timeout, DEFAULT_HANDSHAKE_TIMEOUT)
            self.request_timeout = _positive(self.request_timeout, DEFAULT_REQUEST_TIMEOUT)
            return
        if not self.command and not self.url:
            raise AdapterConfigError(
                'adapter runtime needs either `command = [...]` or `url = "ws://..."` '
                "under [runtime] in ~/.nini/config.toml (or NINI_ADAPTER_CMD)"
            )
        if self.command and self.url:
            raise AdapterConfigError("adapter runtime accepts `command` or `url`, not both")
        if declared == "ws" and not self.url:
            raise AdapterConfigError('transport = "ws" needs a `url = "ws://..."`')
        if declared == "stdio" and not self.command:
            raise AdapterConfigError('transport = "stdio" needs a `command = [...]`')
        if self.url and not self.url.startswith(("ws://", "wss://")):
            raise AdapterConfigError(f"adapter url must be ws:// or wss://, got {self.url!r}")
        self.transport = declared or ("ws" if self.url else "stdio")
        self.handshake_timeout = _positive(self.handshake_timeout, DEFAULT_HANDSHAKE_TIMEOUT)
        self.request_timeout = _positive(self.request_timeout, DEFAULT_REQUEST_TIMEOUT)


@dataclass(slots=True)
class AgentSpec(AdapterSpec):
    """One configured agent: how to reach it, plus the id sessions bind to.

    ``id`` is the only part clients see. It is stored on the session row so a
    daemon restart reattaches the session to the same agent instead of guessing
    from whichever profile happens to be default now.
    """

    id: str = "default"
    name: str | None = None
    default: bool = False

    @property
    def label(self) -> str:
        return self.name or self.id

    def __post_init__(self) -> None:
        # Explicit base call: `@dataclass(slots=True)` re-creates the class, so a
        # zero-arg `super()` here raises "obj must be an instance ...".
        AdapterSpec.__post_init__(self)
        self.id = _clean(self.id) or "default"
        if not _IDENT.match(self.id):
            raise AdapterConfigError(
                f"agent id {self.id!r} must match {_IDENT.pattern} "
                "(letters, digits, `-`, `_`, `.`; no spaces)"
            )
        self.name = _clean(self.name)
        if self.transport == "core" and self.name is None:
            # "Nini" is the whole point of the core profile: without a display
            # name a client would show the bare id next to the real agents.
            raise AdapterConfigError(
                f'agent {self.id!r}: transport = "core" needs a `name` '
                "(the built-in runtime is shown in the agent picker)"
            )


_IDENT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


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


def _transport_fields(table: Mapping[str, Any], env: Mapping[str, str]) -> dict[str, Any]:
    """The keys one profile (or ``[runtime]`` itself) shares with `AdapterSpec`.

    Env wins over the file so a shell can point the *default* agent at a local
    build without editing `config.toml`. A ``transport = "core"`` profile is
    exempt: ``NINI_ADAPTER_CMD``/``URL`` describe an external agent and must not
    turn the built-in runtime into a contradictory profile.
    """
    declared = _clean(table.get("transport"))
    declared = declared.lower() if declared is not None else None
    core = declared == "core"
    command: list[str] | None = None
    raw_command = None if core else env.get("NINI_ADAPTER_CMD")
    if raw_command:
        command = shlex.split(raw_command)
    elif isinstance(table.get("command"), Sequence) and not isinstance(table.get("command"), str):
        command = [str(part) for part in table["command"]]
    if command == []:
        command = None

    return {
        "command": command,
        "url": (None if core else _clean(env.get("NINI_ADAPTER_URL"))) or _clean(table.get("url")),
        "cwd": _clean(table.get("cwd")),
        "env": {
            str(key): str(value)
            for key, value in dict(table.get("env") or {}).items()
            if isinstance(key, str)
        },
        "handshake_timeout": _positive(
            env.get("NINI_ADAPTER_TIMEOUT") or table.get("handshake_timeout"),
            DEFAULT_HANDSHAKE_TIMEOUT,
        ),
        "request_timeout": _positive(
            env.get("NINI_ADAPTER_REQUEST_TIMEOUT") or table.get("request_timeout"),
            DEFAULT_REQUEST_TIMEOUT,
        ),
        "restart": bool(table.get("restart", True)),
        "transport": declared,
    }


def resolve_agents(
    *,
    home: str | Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> list[AgentSpec]:
    """Every configured agent, in file order. Empty when not in adapter mode.

    With no ``[[runtime.agents]]`` the single ``[runtime]`` command/url is read as
    one implicit profile with id ``default``, so a pre-multi-agent `config.toml`
    keeps booting unchanged. Explicitly named profiles are validated hard: two
    profiles may not share an id, and ``[runtime] default`` must name one of them
    — silently falling back to "first profile wins" would attach sessions to an
    agent the user did not choose.
    """
    env = os.environ if environ is None else environ
    section = read_runtime_section(config_path(home))
    if runtime_kind(section, env) != ADAPTER_MODE:
        return []

    raw = section.get("agents")
    entries = [item for item in raw if isinstance(item, Mapping)] if isinstance(raw, list) else []
    if not entries:
        fields = _transport_fields(section, env)
        return [
            AgentSpec(
                **fields,
                id="default",
                name=_clean(section.get("name")),
                default=True,
            )
        ]

    specs: list[AgentSpec] = []
    seen: set[str] = set()
    for index, table in enumerate(entries):
        agent_id = _clean(table.get("id"))
        if agent_id is None:
            raise AdapterConfigError(
                f"[[runtime.agents]] #{index + 1} has no `id`; every profile needs a "
                "stable id because sessions bind to it"
            )
        spec = AgentSpec(
            **_transport_fields(table, env),
            id=agent_id,
            name=_clean(table.get("name")),
            default=bool(table.get("default", False)),
        )
        if spec.id in seen:
            raise AdapterConfigError(f"duplicate agent id {spec.id!r} in [[runtime.agents]]")
        seen.add(spec.id)
        specs.append(spec)

    core = [spec for spec in specs if spec.transport == "core"]
    if len(core) > 1:
        raise AdapterConfigError(
            'at most one profile may use transport = "core" (the built-in runtime); '
            f"got {', '.join(spec.id for spec in core)}"
        )

    chosen = _clean(section.get("default"))
    marked = [spec for spec in specs if spec.default]
    if chosen is not None and chosen not in seen:
        raise AdapterConfigError(
            f"[runtime] default = {chosen!r} names no configured agent "
            f"(known: {', '.join(sorted(seen))})"
        )
    if chosen is not None:
        for spec in specs:
            spec.default = spec.id == chosen
    elif len(marked) > 1:
        raise AdapterConfigError(
            "[runtime.agents] marks more than one profile as default: "
            + ", ".join(spec.id for spec in marked)
        )
    elif not marked:
        specs[0].default = True
    return specs


def default_agent(
    *,
    home: str | Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> AgentSpec | None:
    """The profile a new session binds to, or ``None`` when not in adapter mode."""
    for spec in resolve_agents(home=home, environ=environ):
        if spec.default:
            return spec
    return None


def resolve_spec(
    *,
    home: str | Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> AdapterSpec | None:
    """Build the adapter target, or ``None`` when the daemon is not in adapter mode.

    Kept for callers that drive a single agent; it returns the default profile.
    Raises :class:`AdapterConfigError` when adapter mode is requested but the
    command/url is missing — the daemon turns that into a loud fallback instead
    of pretending an adapter is running.
    """
    return default_agent(home=home, environ=environ)


def _clean(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


__all__ = [
    "ADAPTER_MODE",
    "AdapterSpec",
    "AgentSpec",
    "config_path",
    "default_agent",
    "read_runtime_section",
    "resolve_agents",
    "resolve_spec",
    "runtime_kind",
]
