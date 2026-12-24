"""Service configuration, single-use token storage and stable server identity."""

from __future__ import annotations

import logging
import os
import secrets
import uuid
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path

log = logging.getLogger("nini_service.config")

TOKEN_BYTES = 32
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}
# Contract v1.3 §17: relay channels are encrypted unless an operator *explicitly*
# turns it off (`NINI_E2E=off`) for a fixture or a trusted local hop.
E2E_MODES = {"required", "off"}

# Context budget defaults (mirrored in `nini_core.context`; the daemon must not
# depend on nini-core being importable just to read its own config).
DEFAULT_CONTEXT_MESSAGES = 60
DEFAULT_CONTEXT_CHARS = 200_000
DEFAULT_TOOL_OUTPUT_CHARS = 4_000

# Turn checkpoint / auto-continue defaults (contract §34). Mirrored in
# `nini_core.agent` on purpose: the daemon must not import nini-core just to read
# its own configuration (an adapter runtime never loads it).
DEFAULT_MAX_ITERATIONS = 32
DEFAULT_MAX_AUTO_CONTINUES = 3
DEFAULT_TURN_BUDGET_SECONDS = 1800
DEFAULT_TURN_BUDGET_TOKENS = 400_000

#: T837: max session ids memoised by one `SessionScope` (a long-lived guest `/ws`).
DEFAULT_GUEST_SCOPE_CACHE = 2048


def default_home() -> Path:
    return Path(os.environ.get("NINI_HOME") or (Path.home() / ".nini")).expanduser()


def parse_watch_subdirs(raw: str | None) -> tuple[str, ...]:
    """`NINI_WATCH_SUBDIRS=src, packages` -> `("src", "packages")`.

    Only consulted when the workspace is `$HOME`: watching all of a user's home
    (Library, caches, every other project) is never what anybody wants.
    """
    if not raw:
        return ()
    return tuple(part.strip() for part in raw.split(",") if part.strip())


def _positive_int(value: object, default: int, label: str) -> int:
    """Parse an integer setting; invalid or non-positive values keep *default*."""
    if isinstance(value, bool):  # bool is an int subclass; never a size
        value = None
    try:
        parsed = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        parsed = None
    if parsed is None or parsed <= 0:
        if value is not None:
            log.warning("invalid %s=%r; falling back to %d", label, value, default)
        return default
    return parsed


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return _positive_int(raw.strip(), default, name)


def _non_negative_int(value: object, default: int, label: str) -> int:
    """Parse an integer setting where ``0`` is *legal* (contract §34 knob)."""
    if isinstance(value, bool):
        value = None
    try:
        parsed = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        parsed = None
    if parsed is None or parsed < 0:
        if value is not None:
            log.warning("invalid %s=%r; falling back to %d", label, value, default)
        return default
    return parsed


def _env_non_negative_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return _non_negative_int(raw.strip(), default, name)


def _positive_float(value: object, default: float, label: str) -> float:
    """Parse a float setting; invalid or non-positive values keep *default*."""
    if isinstance(value, bool):
        value = None
    try:
        parsed = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        parsed = None
    if parsed is None or parsed <= 0:
        if value is not None:
            log.warning("invalid %s=%r; falling back to %s", label, value, default)
        return default
    return parsed


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return _positive_float(raw.strip(), default, name)


@dataclass(slots=True)
class Settings:
    """Everything the daemon needs to know before it starts accepting traffic."""

    home: Path = field(default_factory=default_home)
    workspace: Path = field(default_factory=lambda: Path.cwd().resolve())
    host: str = "127.0.0.1"
    port: int = 4096
    heartbeat_s: float = 30.0
    watch_files: bool = True
    # Subdirectories of the workspace the watcher may watch when workspace == $HOME
    # (`NINI_WATCH_SUBDIRS=src,packages`). Empty = do not watch $HOME at all.
    watch_subdirs: tuple[str, ...] = ()
    # How often the routine scheduler asks "is there a slot since last run?"
    # (`docs/ROUTINES.md`). A schedule's finest grain is one minute, so 20 s
    # only bounds the delay between a slot and its firing. `<= 0` turns the
    # loop off (the routes and `POST …/run` still work).
    routines_tick_s: float = 20.0
    name: str = "nini-service"
    # §17: `required` (default) seals every relay channel; `off` is test-only.
    e2e: str = "required"
    # Bounded context sent to the model (`docs/API.md` → "上下文预算").
    # Invalid values fall back to the defaults with a warning; a wrong number
    # must not stop the daemon from booting.
    context_messages: int = DEFAULT_CONTEXT_MESSAGES
    context_chars: int = DEFAULT_CONTEXT_CHARS
    tool_output_chars: int = DEFAULT_TOOL_OUTPUT_CHARS
    # Contract §34: turn checkpoints. `max_iterations` is the *interval* between
    # them; `max_auto_continues=0` restores the pre-§34 "stop at the checkpoint".
    max_iterations: int = DEFAULT_MAX_ITERATIONS
    max_auto_continues: int = DEFAULT_MAX_AUTO_CONTINUES
    turn_budget_seconds: float = float(DEFAULT_TURN_BUDGET_SECONDS)
    turn_budget_tokens: int = DEFAULT_TURN_BUDGET_TOKENS
    # Remote skill catalogues, ADR-0004 §4.4: `id=url` pairs. Empty by default —
    # a stock install never touches the network to list skills. Parsed lazily by
    # `nini_core.skill_remote.sources_from_config`, which skips typos per entry rather
    # than failing the daemon's boot over one bad URL.
    skill_remotes: str = ""
    skill_remote_ttl: float = 300.0
    skill_remote_timeout: float = 5.0
    # T804: who approves a guest's `ask` capability. `ask-host` (default) queues
    # a host-only request; `deny` keeps the pre-T804 plain refusal. Normalised
    # by `approvals.ApprovalPolicy`, so a typo falls back instead of gating on
    # an unknown string.
    guest_approval_mode: str = "ask-host"
    guest_approval_timeout_s: float = 120.0
    # T837: bounded visibility memo per connection (`NINI_GUEST_SCOPE_CACHE`).
    guest_scope_cache: int = DEFAULT_GUEST_SCOPE_CACHE

    def __post_init__(self) -> None:
        self.home = Path(self.home).expanduser()
        self.workspace = Path(self.workspace).expanduser().resolve()
        self.e2e = (self.e2e or "required").strip().lower()
        if self.e2e not in E2E_MODES:
            raise ValueError(f"NINI_E2E must be one of {sorted(E2E_MODES)}, got {self.e2e!r}")
        self.context_messages = _positive_int(
            self.context_messages, DEFAULT_CONTEXT_MESSAGES, "NINI_CONTEXT_MESSAGES"
        )
        self.context_chars = _positive_int(
            self.context_chars, DEFAULT_CONTEXT_CHARS, "NINI_CONTEXT_CHARS"
        )
        self.tool_output_chars = _positive_int(
            self.tool_output_chars, DEFAULT_TOOL_OUTPUT_CHARS, "NINI_TOOL_OUTPUT_CHARS"
        )
        # §34 knobs: invalid values fall back with a warning (a bad shell profile
        # must not stop the daemon, and `0` is legal only for auto-continues).
        self.max_iterations = _positive_int(
            self.max_iterations, DEFAULT_MAX_ITERATIONS, "NINI_MAX_ITERATIONS"
        )
        self.max_auto_continues = _non_negative_int(
            self.max_auto_continues, DEFAULT_MAX_AUTO_CONTINUES, "NINI_MAX_AUTO_CONTINUES"
        )
        self.turn_budget_seconds = _positive_float(
            self.turn_budget_seconds,
            float(DEFAULT_TURN_BUDGET_SECONDS),
            "NINI_TURN_BUDGET_SECONDS",
        )
        self.turn_budget_tokens = _positive_int(
            self.turn_budget_tokens, DEFAULT_TURN_BUDGET_TOKENS, "NINI_TURN_BUDGET_TOKENS"
        )
        self.guest_scope_cache = _positive_int(
            self.guest_scope_cache, DEFAULT_GUEST_SCOPE_CACHE, "NINI_GUEST_SCOPE_CACHE"
        )

    @property
    def e2e_required(self) -> bool:
        return self.e2e != "off"

    @property
    def db_path(self) -> Path:
        """Database owned by `nini_core` (sessions, messages, its event log)."""
        return self.home / "nini.db"

    @property
    def local_db_path(self) -> Path:
        """Event log used only when the runtime stub is active.

        A separate file on purpose: core's `events` table has a different schema,
        and sharing one sqlite file would make the two implementations collide.
        """
        return self.home / "service-events.db"

    @property
    def favorites_path(self) -> Path:
        """Favourited turns (contract §38) — client-authored text, not sessions.

        A separate file on purpose: purging/importing sessions must never touch
        the list, and the list is what two clients share across devices.
        """
        return self.home / "favorites.db"

    @property
    def routines_path(self) -> Path:
        """Routines (`docs/ROUTINES.md`) — their own file, like favourites.

        `last_fired_at` lives here, so the scheduler's "did I already run this
        slot?" answer survives a restart and a session purge cannot cause a
        re-run.
        """
        return self.home / "routines.db"

    @property
    def token_path(self) -> Path:
        return self.home / "token"

    @property
    def server_id_path(self) -> Path:
        return self.home / "server_id"

    @property
    def is_public(self) -> bool:
        return self.host not in LOOPBACK_HOSTS

    def ensure_home(self) -> None:
        self.home.mkdir(parents=True, exist_ok=True, mode=0o700)

    def server_id(self) -> str:
        """Stable id for this machine, generated once and reused across restarts."""
        try:
            existing = self.server_id_path.read_text(encoding="utf-8").strip()
        except FileNotFoundError:
            existing = ""
        if existing:
            return existing
        self.server_id_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        server_id = uuid.uuid4().hex
        fd = os.open(self.server_id_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(server_id + "\n")
        return server_id

    @classmethod
    def from_env(
        cls,
        *,
        home: str | Path | None = None,
        workspace: str | Path | None = None,
        host: str = "127.0.0.1",
        port: int = 4096,
        watch: bool | None = None,
        watch_subdirs: Sequence[str] | None = None,
        heartbeat_s: float = 30.0,
        e2e: str | None = None,
    ) -> Settings:
        home_value = home or os.environ.get("NINI_HOME") or (Path.home() / ".nini")
        workspace_value = workspace or os.environ.get("NINI_WORKSPACE") or Path.cwd()
        if watch is None:
            watch = os.environ.get("NINI_NO_WATCH", "") not in {"1", "true", "yes"}
        if watch_subdirs is None:
            watch_subdirs = parse_watch_subdirs(os.environ.get("NINI_WATCH_SUBDIRS"))
        return cls(
            home=Path(home_value).expanduser(),
            workspace=Path(workspace_value).expanduser().resolve(),
            host=host,
            port=port,
            heartbeat_s=heartbeat_s,
            watch_files=watch,
            watch_subdirs=tuple(watch_subdirs),
            e2e=e2e or os.environ.get("NINI_E2E") or "required",
            context_messages=_env_int("NINI_CONTEXT_MESSAGES", DEFAULT_CONTEXT_MESSAGES),
            context_chars=_env_int("NINI_CONTEXT_CHARS", DEFAULT_CONTEXT_CHARS),
            tool_output_chars=_env_int("NINI_TOOL_OUTPUT_CHARS", DEFAULT_TOOL_OUTPUT_CHARS),
            max_iterations=_env_int("NINI_MAX_ITERATIONS", DEFAULT_MAX_ITERATIONS),
            max_auto_continues=_env_non_negative_int(
                "NINI_MAX_AUTO_CONTINUES", DEFAULT_MAX_AUTO_CONTINUES
            ),
            turn_budget_seconds=_env_float(
                "NINI_TURN_BUDGET_SECONDS", float(DEFAULT_TURN_BUDGET_SECONDS)
            ),
            turn_budget_tokens=_env_int("NINI_TURN_BUDGET_TOKENS", DEFAULT_TURN_BUDGET_TOKENS),
            skill_remotes=os.environ.get("NINI_SKILL_REMOTES", ""),
            # `_env_float` rejects non-positive values, so a TTL of 0 (which
            # would re-fetch on every list) falls back to the documented 300 s.
            skill_remote_ttl=_env_float("NINI_SKILL_REMOTE_TTL", 300.0),
            skill_remote_timeout=_env_float("NINI_SKILL_REMOTE_TIMEOUT", 5.0),
            # T804: `NINI_GUEST_APPROVAL_MODE=deny|ask-host`. The mode string is
            # validated by `ApprovalPolicy`, which falls back to `ask-host`.
            guest_approval_mode=os.environ.get("NINI_GUEST_APPROVAL_MODE", "ask-host"),
            guest_approval_timeout_s=_env_float("NINI_GUEST_APPROVAL_TIMEOUT_S", 120.0),
            guest_scope_cache=_env_int("NINI_GUEST_SCOPE_CACHE", DEFAULT_GUEST_SCOPE_CACHE),
        )


class TokenStore:
    """Reads `~/.nini/token`, creating it on first start with mode 0600.

    The token is re-read when the file changes, so `nini token rotate` takes
    effect without restarting the daemon.
    """

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self._cached: str | None = None
        self._stamp: tuple[int, int] | None = None

    def ensure(self) -> str:
        if not self.path.exists():
            self._create()
        else:
            self._enforce_mode()
        return self.read()

    def read(self) -> str:
        try:
            stat = self.path.stat()
        except FileNotFoundError:
            return self.ensure()
        stamp = (stat.st_mtime_ns, stat.st_size)
        if self._cached is not None and stamp == self._stamp:
            return self._cached
        token = self.path.read_text(encoding="utf-8").strip()
        if not token:
            raise RuntimeError(f"token file {self.path} is empty")
        self._cached = token
        self._stamp = stamp
        return token

    def matches(self, candidate: str | None) -> bool:
        if not candidate:
            return False
        try:
            expected = self.read()
        except (OSError, RuntimeError):
            return False
        return secrets.compare_digest(candidate, expected)

    def _create(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        token = secrets.token_urlsafe(TOKEN_BYTES)
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(token + "\n")
        self._cached = token
        self._stamp = (self.path.stat().st_mtime_ns, self.path.stat().st_size)

    def _enforce_mode(self) -> None:
        try:
            stat = self.path.stat()
        except FileNotFoundError:
            return
        if stat.st_mode & 0o077:
            os.chmod(self.path, 0o600)
