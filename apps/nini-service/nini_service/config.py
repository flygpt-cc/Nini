"""Service configuration, single-use token storage and stable server identity."""

from __future__ import annotations

import logging
import os
import secrets
import tomllib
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
DEFAULT_MAX_AUTO_CONTINUES = 8  # keep in sync with nini_core.agent (2026-12-31 stop-loss: 64 -> 8)
DEFAULT_MAX_TURN_STEPS = 160  # 2026-12-31 stop-loss; 0 disables the guard
DEFAULT_TURN_BUDGET_SECONDS = 1800
DEFAULT_TURN_BUDGET_TOKENS = 400_000
#: Whole-task ceilings (T1383): across automatic continuations a single prompt
#: may spend at most this much; reaching one stops with the total-budget reason.
DEFAULT_TURN_TOTAL_SECONDS = 3600.0
DEFAULT_TURN_TOTAL_TOKENS = 1_000_000
#: Whether a budget/step checkpoint should continue the turn automatically
#: (default) or hand back to the user at the first checkpoint. Configurable via
#: ``~/.nini/config.toml`` ``[runtime] auto_continue_on_budget`` or
#: ``NINI_AUTO_CONTINUE_ON_BUDGET``.
DEFAULT_AUTO_CONTINUE_ON_BUDGET = True

#: T837: max session ids memoised by one `SessionScope` (a long-lived guest `/ws`).
DEFAULT_GUEST_SCOPE_CACHE = 2048

#: Nini Agent Workstation: the four role-model slots `[runtime.roles]` accepts
#: (mirrored in `nini_core.workstation.routing.ROLE_NAMES`; kept here so the
#: daemon parses its own config without importing nini-core).
WORKSTATION_ROLES: tuple[str, ...] = ("plan", "execute", "verify", "escalate")


def _clean_workstation_roles(raw: object) -> dict[str, str]:
    """Keep only ``plan|execute|verify|escalate`` -> non-empty string.

    An illegal entry is ignored (with a warning) rather than failing the boot:
    role routing is opt-in, and a wrong value simply means "no role model".
    """
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        log.warning("invalid workstation roles=%r; expecting a table", raw)
        return {}
    roles: dict[str, str] = {}
    for name in WORKSTATION_ROLES:
        value = raw.get(name)
        if isinstance(value, str) and value.strip():
            roles[name] = value.strip()
        elif value is not None:
            log.warning("ignoring invalid workstation role %s=%r", name, value)
    return roles


def _clean_workstation_allowlist(raw: object) -> tuple[str, ...]:
    """Comma-separated / sequence of command prefixes; blanks and non-strings dropped."""
    if raw is None:
        return ()
    if isinstance(raw, str):
        items: list[object] = raw.split(",")
    elif isinstance(raw, (list, tuple)):
        items = list(raw)
    else:
        log.warning("invalid workstation allowlist=%r; expecting a comma-separated list", raw)
        return ()
    values: list[str] = []
    for item in items:
        if isinstance(item, str) and item.strip():
            values.append(item.strip())
    return tuple(values)


#: T1392: `events` table retention / archival (mirrored in
#: `nini_core.event_retention` on purpose — the daemon must not import nini-core
#: just to read its own configuration). `retention_days = 0` disables that rule;
#: `protect_seq` is clamped to at least 5 000 (the `EventBus` replay window).
DEFAULT_EVENTS_MAINTENANCE = True
DEFAULT_EVENTS_RETENTION_DAYS = 7
DEFAULT_EVENTS_PART_UPDATED_RETENTION_DAYS = 30
DEFAULT_EVENTS_PROTECT_SEQ = 100_000
MIN_EVENTS_PROTECT_SEQ = 5_000
DEFAULT_EVENTS_PRUNE_BATCH = 50_000
MIN_EVENTS_PRUNE_BATCH = 100
MAX_EVENTS_PRUNE_BATCH = 200_000
DEFAULT_EVENTS_MAINTENANCE_INTERVAL_S = 21_600.0
DEFAULT_EVENTS_MAINTENANCE_DELAY_S = 300.0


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


def _non_negative_float(value: object, default: float, label: str) -> float:
    """Parse a float setting where ``0`` is legal (T1392 startup delay)."""
    if isinstance(value, bool):
        value = None
    try:
        parsed = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        parsed = None
    if parsed is None or parsed < 0:
        if value is not None:
            log.warning("invalid %s=%r; falling back to %s", label, value, default)
        return default
    return float(parsed)


def _clamped_int_setting(
    value: object,
    default: int,
    *,
    minimum: int,
    maximum: int | None,
    label: str,
) -> int:
    """Coerce a non-negative int into ``[minimum, maximum]`` (T1392 knobs)."""
    parsed = _non_negative_int(value, default, label)
    if parsed < minimum:
        log.warning("%s=%r below minimum %d; clamping to %d", label, parsed, minimum, minimum)
        return minimum
    if maximum is not None and parsed > maximum:
        log.warning("%s=%r above maximum %d; clamping to %d", label, parsed, maximum, maximum)
        return maximum
    return parsed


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


def _coerce_str_setting(value: object, label: str) -> str | None:
    """Parse one string layer; blank/non-string is absent (warn on non-string)."""

    if isinstance(value, str):
        return value.strip() or None
    if value is None:
        return None
    log.warning("invalid %s=%r; expecting a string", label, value)
    return None


_TRUE_STRINGS = {"1", "true", "yes", "on"}
_FALSE_STRINGS = {"0", "false", "no", "off"}


def _coerce_bool(value: object, label: str) -> bool | None:
    """Parse a boolean setting; invalid values warn and return ``None``."""
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in (0, 1):
        # TOML/env callers sometimes spell a flag as `0`/`1` (T1392).
        return bool(value)
    if isinstance(value, str):
        text = value.strip().lower()
        if not text:
            return None
        if text in _TRUE_STRINGS:
            return True
        if text in _FALSE_STRINGS:
            return False
    log.warning("invalid %s=%r; expecting a boolean", label, value)
    return None


def _coerce_int_setting(value: object, *, allow_zero: bool, default: int, label: str) -> int | None:
    """Parse one integer layer; ``None`` when missing or invalid (already logged)."""
    if value is None:
        return None
    if isinstance(value, bool):
        log.warning("invalid %s=%r; falling back to %d", label, value, default)
        return None
    try:
        parsed = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        log.warning("invalid %s=%r; falling back to %d", label, value, default)
        return None
    if parsed < 0 or (parsed == 0 and not allow_zero):
        log.warning("invalid %s=%r; falling back to %d", label, value, default)
        return None
    return parsed


def _coerce_float_setting(
    value: object, *, default: float, label: str, allow_zero: bool = False
) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool):
        log.warning("invalid %s=%r; falling back to %s", label, value, default)
        return None
    try:
        parsed = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        log.warning("invalid %s=%r; falling back to %s", label, value, default)
        return None
    if parsed < 0 or (parsed == 0 and not allow_zero):
        log.warning("invalid %s=%r; falling back to %s", label, value, default)
        return None
    return parsed


def _runtime_config_table(home: Path) -> tuple[dict[str, object], str]:
    """``[runtime]`` of ``$NINI_HOME/config.toml``, or ``{}`` when unreadable.

    The daemon's budget/checkpoint knobs are configured beside the runtime in the
    same file (`docs/ADAPTER.md`). A missing or malformed file must never stop
    the daemon from booting: log once and keep the defaults.
    """
    path = home / "config.toml"
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return {}, str(path)
    except OSError as exc:
        log.warning("cannot read %s (%s); using default runtime budgets", path, exc)
        return {}, str(path)
    try:
        data = tomllib.loads(raw.decode("utf-8"))
    except (tomllib.TOMLDecodeError, UnicodeDecodeError) as exc:
        log.warning("ignoring invalid %s (%s); using default runtime budgets", path, exc)
        return {}, str(path)
    section = data.get("runtime") if isinstance(data, dict) else None
    return (dict(section) if isinstance(section, dict) else {}), str(path)


def _env_value(name: str) -> str | None:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return None
    return raw.strip()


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
    # 2026-12-31 stop-loss: hard ceiling on model rounds in one turn (0 = off).
    max_turn_steps: int = DEFAULT_MAX_TURN_STEPS
    # 2026-12-31 stop-loss: provider/model used when the primary fails before
    # emitting any content (pre-content retryable provider error). Empty = off.
    fallback_model: str = ""
    turn_budget_seconds: float = float(DEFAULT_TURN_BUDGET_SECONDS)
    turn_budget_tokens: int = DEFAULT_TURN_BUDGET_TOKENS
    # Whether a budget / step checkpoint continues the turn by itself (true,
    # default) or stops at the checkpoint and hands back to the user.
    auto_continue_on_budget: bool = DEFAULT_AUTO_CONTINUE_ON_BUDGET
    # T1383: whole-task ceilings across continuations (not per checkpoint).
    turn_total_seconds: float = float(DEFAULT_TURN_TOTAL_SECONDS)
    turn_total_tokens: int = DEFAULT_TURN_TOTAL_TOKENS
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
    # T1392: background archival + trimming of old `events` rows. Defaults on;
    # every value has a safe fallback so a typo cannot stop the daemon booting.
    events_maintenance: bool = DEFAULT_EVENTS_MAINTENANCE
    events_retention_days: int = DEFAULT_EVENTS_RETENTION_DAYS
    events_part_updated_retention_days: int = DEFAULT_EVENTS_PART_UPDATED_RETENTION_DAYS
    events_protect_seq: int = DEFAULT_EVENTS_PROTECT_SEQ
    events_prune_batch: int = DEFAULT_EVENTS_PRUNE_BATCH
    events_maintenance_interval_s: float = DEFAULT_EVENTS_MAINTENANCE_INTERVAL_S
    events_maintenance_delay_s: float = DEFAULT_EVENTS_MAINTENANCE_DELAY_S
    # Nini Agent Workstation (`/api/tasks`, `/api/roles/config`). `enabled=False`
    # keeps the daemon booting without mounting the router (404 on every path).
    workstation_enabled: bool = True
    # `[runtime.roles]` / `NINI_ROLES_*`: role -> model ref (empty = opt out).
    workstation_roles: dict[str, str] = field(default_factory=dict)
    # Extra host allowlist entries for acceptance-contract commands.
    workstation_allowlist: tuple[str, ...] = ()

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
        self.max_turn_steps = _non_negative_int(
            self.max_turn_steps, DEFAULT_MAX_TURN_STEPS, "NINI_MAX_TURN_STEPS"
        )
        # 2026-12-31 stop-loss: blank / non-string fallback falls back to "".
        self.fallback_model = _coerce_str_setting(self.fallback_model, "NINI_FALLBACK_MODEL") or ""
        self.turn_budget_seconds = _positive_float(
            self.turn_budget_seconds,
            float(DEFAULT_TURN_BUDGET_SECONDS),
            "NINI_TURN_BUDGET_SECONDS",
        )
        self.turn_budget_tokens = _positive_int(
            self.turn_budget_tokens, DEFAULT_TURN_BUDGET_TOKENS, "NINI_TURN_BUDGET_TOKENS"
        )
        if not isinstance(self.auto_continue_on_budget, bool):
            parsed_auto = _coerce_bool(self.auto_continue_on_budget, "NINI_AUTO_CONTINUE_ON_BUDGET")
            self.auto_continue_on_budget = (
                parsed_auto if parsed_auto is not None else DEFAULT_AUTO_CONTINUE_ON_BUDGET
            )
        self.turn_total_seconds = _positive_float(
            self.turn_total_seconds,
            float(DEFAULT_TURN_TOTAL_SECONDS),
            "NINI_TURN_TOTAL_SECONDS",
        )
        self.turn_total_tokens = _positive_int(
            self.turn_total_tokens, DEFAULT_TURN_TOTAL_TOKENS, "NINI_TURN_TOTAL_TOKENS"
        )
        self.guest_scope_cache = _positive_int(
            self.guest_scope_cache, DEFAULT_GUEST_SCOPE_CACHE, "NINI_GUEST_SCOPE_CACHE"
        )
        if not isinstance(self.events_maintenance, bool):
            parsed_events = _coerce_bool(self.events_maintenance, "NINI_EVENTS_MAINTENANCE")
            self.events_maintenance = (
                parsed_events if parsed_events is not None else DEFAULT_EVENTS_MAINTENANCE
            )
        self.events_retention_days = _non_negative_int(
            self.events_retention_days,
            DEFAULT_EVENTS_RETENTION_DAYS,
            "NINI_EVENTS_RETENTION_DAYS",
        )
        self.events_part_updated_retention_days = _non_negative_int(
            self.events_part_updated_retention_days,
            DEFAULT_EVENTS_PART_UPDATED_RETENTION_DAYS,
            "NINI_EVENTS_PART_UPDATED_RETENTION_DAYS",
        )
        self.events_protect_seq = _clamped_int_setting(
            self.events_protect_seq,
            DEFAULT_EVENTS_PROTECT_SEQ,
            minimum=MIN_EVENTS_PROTECT_SEQ,
            maximum=None,
            label="NINI_EVENTS_PROTECT_SEQ",
        )
        self.events_prune_batch = _clamped_int_setting(
            self.events_prune_batch,
            DEFAULT_EVENTS_PRUNE_BATCH,
            minimum=MIN_EVENTS_PRUNE_BATCH,
            maximum=MAX_EVENTS_PRUNE_BATCH,
            label="NINI_EVENTS_PRUNE_BATCH",
        )
        self.events_maintenance_interval_s = _positive_float(
            self.events_maintenance_interval_s,
            DEFAULT_EVENTS_MAINTENANCE_INTERVAL_S,
            "NINI_EVENTS_MAINTENANCE_INTERVAL_S",
        )
        self.events_maintenance_delay_s = _non_negative_float(
            self.events_maintenance_delay_s,
            DEFAULT_EVENTS_MAINTENANCE_DELAY_S,
            "NINI_EVENTS_MAINTENANCE_DELAY_S",
        )
        # Workstation: an invalid value warns and falls back (never blocks boot).
        if not isinstance(self.workstation_enabled, bool):
            parsed_workstation = _coerce_bool(self.workstation_enabled, "NINI_WORKSTATION_ENABLED")
            self.workstation_enabled = (
                parsed_workstation if parsed_workstation is not None else True
            )
        self.workstation_roles = _clean_workstation_roles(self.workstation_roles)
        self.workstation_allowlist = _clean_workstation_allowlist(self.workstation_allowlist)

    @property
    def e2e_required(self) -> bool:
        return self.e2e != "off"

    @property
    def event_archive_dir(self) -> Path:
        """Cold archive directory for trimmed `events` rows (T1392)."""
        return self.home / "archive"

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
        home_path = Path(home_value).expanduser()
        runtime_cfg, config_label = _runtime_config_table(home_path)

        # Precedence for the §34 knobs: environment > config.toml [runtime] >
        # defaults. An invalid value at a level warns and falls through to the
        # next one (never raises: a typo must not stop the daemon booting).
        def _layer_int(env_name: str, cfg_key: str, *, allow_zero: bool, default: int) -> int:
            env_raw = _env_value(env_name)
            if env_raw is not None:
                parsed = _coerce_int_setting(
                    env_raw, allow_zero=allow_zero, default=default, label=env_name
                )
                if parsed is not None:
                    return parsed
            if cfg_key in runtime_cfg:
                parsed = _coerce_int_setting(
                    runtime_cfg.get(cfg_key),
                    allow_zero=allow_zero,
                    default=default,
                    label=f"{config_label} [runtime].{cfg_key}",
                )
                if parsed is not None:
                    return parsed
            return default

        def _layer_float(
            env_name: str, cfg_key: str, default: float, *, allow_zero: bool = False
        ) -> float:
            env_raw = _env_value(env_name)
            if env_raw is not None:
                parsed = _coerce_float_setting(
                    env_raw, default=default, label=env_name, allow_zero=allow_zero
                )
                if parsed is not None:
                    return parsed
            if cfg_key in runtime_cfg:
                parsed = _coerce_float_setting(
                    runtime_cfg.get(cfg_key),
                    default=default,
                    label=f"{config_label} [runtime].{cfg_key}",
                    allow_zero=allow_zero,
                )
                if parsed is not None:
                    return parsed
            return default

        def _layer_bool(env_name: str, cfg_key: str, default: bool) -> bool:
            env_raw = _env_value(env_name)
            if env_raw is not None:
                parsed = _coerce_bool(env_raw, env_name)
                if parsed is not None:
                    return parsed
            if cfg_key in runtime_cfg:
                parsed = _coerce_bool(
                    runtime_cfg.get(cfg_key), f"{config_label} [runtime].{cfg_key}"
                )
                if parsed is not None:
                    return parsed
            return default

        def _layer_str(env_name: str, cfg_key: str) -> str:
            env_raw = _env_value(env_name)
            if env_raw is not None:
                parsed = _coerce_str_setting(env_raw, env_name)
                if parsed is not None:
                    return parsed
            if cfg_key in runtime_cfg:
                parsed = _coerce_str_setting(
                    runtime_cfg.get(cfg_key), f"{config_label} [runtime].{cfg_key}"
                )
                if parsed is not None:
                    return parsed
            return ""

        # Workstation role models: `[runtime.roles]` first, then env overrides
        # (`NINI_ROLES_PLAN` / `_EXECUTE` / `_VERIFY` / `_ESCALATE`). Invalid
        # entries are ignored (role routing is opt-in).
        roles: dict[str, str] = _clean_workstation_roles(runtime_cfg.get("roles"))
        for _role in WORKSTATION_ROLES:
            _env_role = _env_value(f"NINI_ROLES_{_role.upper()}")
            if _env_role is not None:
                roles[_role] = _env_role

        return cls(
            home=home_path,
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
            max_iterations=_layer_int(
                "NINI_MAX_ITERATIONS",
                "max_iterations",
                allow_zero=False,
                default=DEFAULT_MAX_ITERATIONS,
            ),
            max_auto_continues=_layer_int(
                "NINI_MAX_AUTO_CONTINUES",
                "max_auto_continues",
                allow_zero=True,
                default=DEFAULT_MAX_AUTO_CONTINUES,
            ),
            max_turn_steps=_layer_int(
                "NINI_MAX_TURN_STEPS",
                "max_turn_steps",
                allow_zero=True,
                default=DEFAULT_MAX_TURN_STEPS,
            ),
            # 2026-12-31 stop-loss: env > config.toml [runtime] > empty (off).
            fallback_model=_layer_str("NINI_FALLBACK_MODEL", "fallback_model"),
            turn_budget_seconds=_layer_float(
                "NINI_TURN_BUDGET_SECONDS",
                "turn_budget_seconds",
                float(DEFAULT_TURN_BUDGET_SECONDS),
            ),
            turn_budget_tokens=_layer_int(
                "NINI_TURN_BUDGET_TOKENS",
                "turn_budget_tokens",
                allow_zero=False,
                default=DEFAULT_TURN_BUDGET_TOKENS,
            ),
            auto_continue_on_budget=_layer_bool(
                "NINI_AUTO_CONTINUE_ON_BUDGET",
                "auto_continue_on_budget",
                DEFAULT_AUTO_CONTINUE_ON_BUDGET,
            ),
            turn_total_seconds=_layer_float(
                "NINI_TURN_TOTAL_SECONDS",
                "turn_total_seconds",
                float(DEFAULT_TURN_TOTAL_SECONDS),
            ),
            turn_total_tokens=_layer_int(
                "NINI_TURN_TOTAL_TOKENS",
                "turn_total_tokens",
                allow_zero=False,
                default=DEFAULT_TURN_TOTAL_TOKENS,
            ),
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
            # T1392: events maintenance. env > [runtime] config.toml > defaults.
            events_maintenance=_layer_bool(
                "NINI_EVENTS_MAINTENANCE",
                "events_maintenance",
                DEFAULT_EVENTS_MAINTENANCE,
            ),
            events_retention_days=_layer_int(
                "NINI_EVENTS_RETENTION_DAYS",
                "events_retention_days",
                allow_zero=True,
                default=DEFAULT_EVENTS_RETENTION_DAYS,
            ),
            events_part_updated_retention_days=_layer_int(
                "NINI_EVENTS_PART_UPDATED_RETENTION_DAYS",
                "events_part_updated_retention_days",
                allow_zero=True,
                default=DEFAULT_EVENTS_PART_UPDATED_RETENTION_DAYS,
            ),
            events_protect_seq=_layer_int(
                "NINI_EVENTS_PROTECT_SEQ",
                "events_protect_seq",
                allow_zero=True,
                default=DEFAULT_EVENTS_PROTECT_SEQ,
            ),
            events_prune_batch=_layer_int(
                "NINI_EVENTS_PRUNE_BATCH",
                "events_prune_batch",
                allow_zero=True,
                default=DEFAULT_EVENTS_PRUNE_BATCH,
            ),
            events_maintenance_interval_s=_layer_float(
                "NINI_EVENTS_MAINTENANCE_INTERVAL_S",
                "events_maintenance_interval_s",
                DEFAULT_EVENTS_MAINTENANCE_INTERVAL_S,
            ),
            events_maintenance_delay_s=_layer_float(
                "NINI_EVENTS_MAINTENANCE_DELAY_S",
                "events_maintenance_delay_s",
                DEFAULT_EVENTS_MAINTENANCE_DELAY_S,
                allow_zero=True,
            ),
            # Workstation: env > config.toml [runtime] > defaults. Roles come
            # from `[runtime.roles]` with optional `NINI_ROLES_<NAME>` overrides.
            workstation_enabled=_layer_bool(
                "NINI_WORKSTATION_ENABLED", "workstation_enabled", True
            ),
            workstation_roles=roles,
            workstation_allowlist=_clean_workstation_allowlist(
                _layer_str("NINI_WORKSTATION_ALLOWLIST", "workstation_allowlist")
            ),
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
