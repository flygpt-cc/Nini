"""Configuration: ``~/.nini/config.toml`` with ``NINI_*`` environment overrides.

The file is optional; every key has a default. Environment always wins, so a
single shell can point at a different daemon without editing the file.
"""

from __future__ import annotations

import json
import os
import re
import stat
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

from nini_cli.retention import (
    RETENTION_CONFIG_KEY,
    RETENTION_DEFAULT_MONTHS,
    RETENTION_ENV_VAR,
    RETENTION_MIN_MONTHS,
    RETENTION_PERMANENT,
    RetentionValue,
    encode_retention,
    parse_retention,
    toml_literal,
)

DEFAULT_SERVICE_URL = "http://127.0.0.1:4096"
#: ``nini serve --detach`` records the daemon it started here (see
#: :mod:`nini_cli.commands.serve`). When no explicit URL is configured, this
#: record — while its pid is alive — is the authoritative address of the running
#: daemon, so a `--port 4177` start is not mistaken for the 4096 default.
SERVICE_STATE_NAME = "service.json"
#: The relay every install uses unless configured otherwise (mirrors the
#: daemon's `nini_service.relay.DEFAULT_RELAY_URL`). Client-side only: it is what
#: `nini pair` hands to a pre-v1.2 daemon and what `status` / `doctor` label.
DEFAULT_RELAY_URL = "wss://relay.flygpt.cc"
#: `relay_url = off` (and these aliases, or an empty env value) means "no relay".
RELAY_OFF_VALUES = frozenset({"off", "none", "disabled"})

SCROLLBAR_MODES = ("auto", "thin", "hidden")
"""Accepted values for ``[appearance].scrollbar`` (all one column wide)."""

THEME_MODES = ("auto", "dark", "light")
"""Accepted values for ``[appearance].theme`` (mirrors the TUI palettes)."""

LANGUAGE_MODES = ("auto", "zh", "en")
"""Accepted values for ``[appearance].language`` (``auto`` = follow the locale)."""

SPLASH_MS_DEFAULT = 1400
"""Default entry-overlay length (``docs/brand/MOTION.md``)."""

SPLASH_MS_MIN = 0
"""``splash_ms = 0`` disables the entry (same as ``NINI_SPLASH=0``)."""

SPLASH_MS_MAX = 5000
"""Upper bound for ``[appearance] splash_ms`` / ``NINI_SPLASH_MS``."""


class ConfigError(Exception):
    """The config file exists but cannot be used."""


def nini_home() -> Path:
    """State directory (``NINI_HOME`` or ``~/.nini``)."""
    return Path(os.environ.get("NINI_HOME") or (Path.home() / ".nini")).expanduser()


def config_path() -> Path:
    return nini_home() / "config.toml"


def _pid_alive(pid: int) -> bool:
    """Same "is this process still there" test as ``serve._live_pid``."""
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def _dial_host(host: str) -> str:
    """The address a client dials for a bind host (``0.0.0.0`` → loopback)."""
    return "127.0.0.1" if host in {"0.0.0.0", "::", ""} else host


def read_service_record(home: Path | None = None) -> dict[str, object]:
    """Parse ``<home>/service.json`` (the daemon start record) or ``{}``.

    Missing, unreadable or non-object JSON is treated as "no record"; a broken
    file must never raise here (``nini status`` on a half-written file still has
    to work).
    """
    path = (home or nini_home()) / SERVICE_STATE_NAME
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return payload if isinstance(payload, dict) else {}


def service_address_from_record(record: object) -> tuple[str, int] | None:
    """Validated ``(host, port)`` from a service record, or ``None`` if broken.

    ``bool`` is an ``int`` subclass and a string port is a hand-edit / partial
    write, so both are rejected: the caller falls back to the documented default
    rather than dialing a bogus endpoint. Liveness is *not* checked here — this
    is the parser ``nini restart`` shares to replay the last address.
    """
    if not isinstance(record, dict):
        return None
    host = record.get("host")
    if not isinstance(host, str) or not host.strip():
        return None
    port = record.get("port")
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        return None
    return host.strip(), port


def service_url_from_state(home: Path | None = None) -> str | None:
    """The URL of the daemon recorded in ``service.json`` **while it is alive**.

    Client commands (`status`, `ls`, …) use this to follow ``nini serve
    --detach --port 4177`` instead of the 4096 default on the same machine. A
    record whose pid is gone (the daemon stopped) or whose host/port is invalid
    yields ``None`` so the caller keeps its default — never a stale endpoint.
    """
    record = read_service_record(home)
    address = service_address_from_record(record)
    if address is None:
        return None
    pid = record.get("pid")
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        return None
    if not _pid_alive(pid):
        return None
    host, port = address
    return f"http://{_dial_host(host)}:{port}"


@dataclass(slots=True)
class Config:
    service_url: str = DEFAULT_SERVICE_URL
    #: Fixed daemon port/host (`[service] port`/`host`). `nini serve` and the
    #: `nini restart` fallback both use these, so a machine keeps **one** port
    #: instead of drifting to whatever `--port` was typed last time.
    service_port: int = 4096
    service_host: str = "127.0.0.1"
    default_model: str | None = None
    #: Explicit relay URL only (`relay_url` in the file or `NINI_RELAY_URL`);
    #: `None` means "use ``DEFAULT_RELAY_URL`` unless ``relay_source == 'off'``".
    relay_url: str | None = None
    #: Where the effective relay URL comes from: ``default`` | ``env`` |
    #: ``file`` | ``off``. ``default`` is the official relay, on by default.
    relay_source: str = "default"
    theme: str = "dark"
    #: TUI palette: ``auto`` | ``dark`` | ``light`` from ``[appearance] theme``.
    #: ``auto`` follows ``COLORFGBG``; ``NINI_THEME`` always wins at runtime.
    appearance_theme: str = "auto"
    #: Scrollbar: ``auto`` | ``thin`` | ``hidden`` from ``[appearance] scrollbar``.
    #: All three are one column wide; ``auto`` only spends a column while the
    #: content overflows, ``thin`` reserves it permanently (zero layout shift),
    #: ``hidden`` paints no thumb at all (wheel / PgUp still scroll).
    appearance_scrollbar: str = "auto"
    #: Interface language: ``auto`` | ``zh`` | ``en`` from ``[appearance] language``.
    #: ``auto`` follows ``NINI_LANG`` / the locale; ``--lang`` and ``/lang`` win
    #: over it at runtime without rewriting the file.
    appearance_language: str = "auto"
    #: Entry-overlay length in ms from ``[appearance] splash_ms`` (0–5000,
    #: ``0`` = off). ``None`` keeps the default (:data:`SPLASH_MS_DEFAULT`);
    #: ``NINI_SPLASH_MS`` wins at runtime. A bad value warns and keeps 1400.
    appearance_splash_ms: int | None = None
    #: How long a transcript body may stay on this machine: ``local_retention``
    #: (months) or ``"permanent"``. Six months by default; below
    #: :data:`RETENTION_MIN_MONTHS` is rejected with the floor named (never
    #: clamped to 3). ``NINI_LOCAL_RETENTION`` wins over the file.
    local_retention: RetentionValue = RETENTION_DEFAULT_MONTHS
    #: Where the effective :attr:`local_retention` came from:
    #: ``default`` | ``file`` | ``env``. A rejected file/env value keeps the
    #: previous source, because the previous value is what stays in force.
    local_retention_source: str = "default"
    #: Non-fatal problems (e.g. an unknown ``[appearance].theme`` value).
    warnings: list[str] = field(default_factory=list)
    #: Start `nini serve --detach` from commands that need the service
    #: (`run` / `attach` / `ls` / `new` / `pair` / `import opencode` / the TUI).
    auto_start: bool = True
    #: True when the URL came from the environment or the config file. An
    #: explicit URL keeps the single-daemon behaviour and switches project
    #: resolution off (see `docs/PROJECTS.md`); the default 4096 does not.
    service_url_explicit: bool = False
    source: Path | None = field(default=None)

    @property
    def home(self) -> Path:
        return nini_home()

    @property
    def effective_relay_url(self) -> str | None:
        """The relay this CLI would use: explicit URL, or the official default.

        ``None`` only when the relay was explicitly turned off
        (``relay_url = "off"`` / ``NINI_RELAY_URL=off``). This is the URL
        `nini pair` hands to a pre-v1.2 daemon; a v1.2 daemon answers with its
        own relay URL instead.
        """
        if self.relay_source == "off":
            return None
        return self.relay_url or DEFAULT_RELAY_URL

    @property
    def relay_source_label(self) -> str:
        if self.relay_source == "off":
            return "off"
        return self.relay_source

    def describe_source(self) -> str:
        return str(self.source) if self.source else "(defaults)"


def _string(data: dict[str, object], key: str, source: Path) -> str | None:
    value = data.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise ConfigError(f"{source}: `{key}` must be a string")
    return value


def _bool(data: dict[str, object], key: str, source: Path, default: bool) -> bool:
    value = data.get(key)
    if value is None:
        return default
    if not isinstance(value, bool):
        raise ConfigError(f"{source}: `{key}` must be true or false")
    return value


def _service_section(data: dict[str, object], source: Path, config: Config) -> None:
    """Read ``[service] port`` / ``[service] host`` tolerantly.

    The port is what makes a machine's daemon address **stable**: without it the
    only record of the port is `service.json`, which is gone the moment the file
    is cleared or the daemon was started by hand.
    """
    section = data.get("service")
    if section is None:
        return
    if not isinstance(section, dict):
        config.warnings.append(f"{source}: `service` must be a table — using defaults")
        return
    port = section.get("port")
    if port is not None:
        if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
            config.warnings.append(
                f"{source}: `service.port` must be an integer 1–65535 — using {config.service_port}"
            )
        else:
            config.service_port = port
    host = section.get("host")
    if host is not None:
        if not isinstance(host, str) or not host.strip():
            config.warnings.append(
                f"{source}: `service.host` must be a non-empty string — using {config.service_host}"
            )
        else:
            config.service_host = host.strip()


def _appearance(data: dict[str, object], source: Path, config: Config) -> None:
    """Read ``[appearance]`` tolerantly (a typo must not kill the TUI)."""

    section = data.get("appearance")
    if section is None:
        return
    if not isinstance(section, dict):
        config.warnings.append(f"{source}: `appearance` must be a table — using auto")
        return
    value = section.get("theme")
    if value is not None:
        if not isinstance(value, str) or not value.strip():
            config.warnings.append(
                f"{source}: `appearance.theme` must be auto | dark | light — using auto"
            )
        else:
            config.appearance_theme = value.strip().lower()
    scrollbar = section.get("scrollbar")
    if scrollbar is not None:
        if not isinstance(scrollbar, str) or scrollbar.strip().lower() not in SCROLLBAR_MODES:
            config.warnings.append(
                f"{source}: `appearance.scrollbar` must be auto | thin | hidden — using auto"
            )
        else:
            config.appearance_scrollbar = scrollbar.strip().lower()
    language = section.get("language")
    if language is not None:
        if not isinstance(language, str) or language.strip().lower() not in LANGUAGE_MODES:
            config.warnings.append(
                f"{source}: `appearance.language` must be auto | zh | en — using auto"
            )
        else:
            config.appearance_language = language.strip().lower()
    splash_ms = section.get("splash_ms")
    if splash_ms is not None:
        if isinstance(splash_ms, bool) or not isinstance(splash_ms, int):
            config.warnings.append(
                f"{source}: `appearance.splash_ms` must be an integer "
                f"{SPLASH_MS_MIN}–{SPLASH_MS_MAX} — using {SPLASH_MS_DEFAULT}"
            )
        else:
            clamped = max(SPLASH_MS_MIN, min(SPLASH_MS_MAX, splash_ms))
            if clamped != splash_ms:
                config.warnings.append(
                    f"{source}: `appearance.splash_ms` must be "
                    f"{SPLASH_MS_MIN}–{SPLASH_MS_MAX} — using {clamped}"
                )
            config.appearance_splash_ms = clamped


def _local_retention(value: object, source: str, config: Config) -> None:
    """Apply one ``local_retention`` candidate, or warn and keep the current value.

    Below the floor is a **reject**, not a clamp: saying "3 months" when the
    file said "1 month" would be the CLI inventing a number the user never
    chose. The previous value stays in force and the floor is named in the
    warning (``nini config set`` refuses the write outright).
    """

    parsed = parse_retention(value)
    if not parsed.ok:
        config.warnings.append(
            f"{source}: `{RETENTION_CONFIG_KEY}` must be at least "
            f"{RETENTION_MIN_MONTHS} months (got {value!r}) — keeping "
            f"{encode_retention(config.local_retention)}; values below the floor are "
            "not clamped"
        )
        return
    if parsed.fallback == "invalid":
        config.warnings.append(
            f"{source}: `{RETENTION_CONFIG_KEY}` must be `{RETENTION_PERMANENT}` or a "
            f"whole number of months >= {RETENTION_MIN_MONTHS} (got {value!r}) — using "
            f"{encode_retention(config.local_retention)}"
        )
        return
    config.local_retention = parsed.value
    config.local_retention_source = source


def load_config(path: str | Path | None = None) -> Config:
    """Read the config file (if any) and apply environment overrides."""
    resolved = Path(path).expanduser() if path else config_path()
    config = Config()

    if resolved.exists():
        try:
            raw = tomllib.loads(resolved.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError) as exc:
            raise ConfigError(f"cannot read {resolved}: {exc}") from exc
        except tomllib.TOMLDecodeError as exc:
            raise ConfigError(f"{resolved} is not valid TOML: {exc}") from exc
        if not isinstance(raw, dict):
            raise ConfigError(f"{resolved}: top level must be a table")
        config.source = resolved

        service_url = _string(raw, "service_url", resolved)
        if service_url:
            config.service_url = service_url
            config.service_url_explicit = True
        config.default_model = _string(raw, "default_model", resolved) or None
        relay = _string(raw, "relay_url", resolved)
        if relay is not None:
            _apply_relay(config, relay, "file")
        theme = _string(raw, "theme", resolved)
        if theme:
            config.theme = theme
        config.auto_start = _bool(raw, "auto_start", resolved, config.auto_start)
        _service_section(raw, resolved, config)
        _appearance(raw, resolved, config)
        if RETENTION_CONFIG_KEY in raw:
            _local_retention(raw[RETENTION_CONFIG_KEY], str(resolved), config)

    env_url = os.environ.get("NINI_SERVICE_URL") or os.environ.get("NINI_URL")
    if env_url:
        config.service_url = env_url
        config.service_url_explicit = True
    env_model = os.environ.get("NINI_DEFAULT_MODEL")
    if env_model:
        config.default_model = env_model
    env_relay = os.environ.get("NINI_RELAY_URL")
    if env_relay is not None:
        _apply_relay(config, env_relay, "env")
    env_retention = os.environ.get(RETENTION_ENV_VAR)
    if env_retention is not None and env_retention.strip():
        _local_retention(env_retention, "env", config)

    # An explicitly configured URL (file/env) is a contract and always wins.
    # Otherwise the daemon that `nini serve --detach` recorded in service.json
    # — while its pid is alive — is the authoritative address, so a non-default
    # `--port 4177` start is not missed by `status`/`ls`/etc. The record lives
    # next to the config file (`<home>/service.json`), so an explicit config path
    # keeps the lookup isolated to that directory.
    if not config.service_url_explicit:
        # `[service] port` is the machine's fixed address; the recorded daemon
        # (while alive) wins because it is the one actually listening.
        config.service_url = f"http://{_dial_host(config.service_host)}:{config.service_port}"
        recorded_url = service_url_from_state(resolved.parent)
        if recorded_url:
            config.service_url = recorded_url

    config.service_url = config.service_url.rstrip("/")
    return config


def _apply_relay(config: Config, value: str, source: str) -> None:
    """Store an explicit relay URL, or turn the relay off (`off`/empty/alias)."""
    cleaned = value.strip()
    if not cleaned or cleaned.lower() in RELAY_OFF_VALUES:
        config.relay_url = None
        config.relay_source = "off"
        return
    config.relay_url = cleaned
    config.relay_source = source


def relay_off(value: str | None) -> bool:
    """True when *value* is one of the documented "no relay" spellings."""
    if value is None:
        return False
    cleaned = value.strip()
    return not cleaned or cleaned.lower() in RELAY_OFF_VALUES


# ------------------------------------------------------------------ writing
_SECTION_RE = re.compile(r"^[ \t]*\[([^\[\]]+)\][ \t]*(?:#.*)?$")
"""A table header line; anything indented/commonly spelled still matches."""


def _rewrite_appearance_value(text: str, key: str, entry: str) -> str:
    """Write ``key`` into ``[appearance]`` without touching any other byte.

    Line-based on purpose: the file is hand-written and carries comments and a
    deliberate key order, which a parse-and-dump round trip would destroy. Only
    the requested key's line is replaced (or inserted right under the header);
    an inline comment on that one line is not preserved.
    """

    newline = "\r\n" if "\r\n" in text else "\n"
    lines = text.splitlines()
    value_line = re.compile(rf"^(?P<indent>[ \t]*){re.escape(key)}[ \t]*=.*$")

    header: int | None = None
    end = len(lines)
    for index, line in enumerate(lines):
        match = _SECTION_RE.match(line)
        if match is None:
            continue
        if header is not None:
            end = index
            break
        if match.group(1).strip() == "appearance":
            header = index

    if header is None:
        body = list(lines)
        while body and not body[-1].strip():
            body.pop()
        if body:
            body.append("")
        body.extend(["[appearance]", entry])
        return newline.join(body) + newline

    for index in range(header + 1, end):
        match = value_line.match(lines[index])
        if match is not None:
            lines[index] = f"{match.group('indent')}{entry}"
            break
    else:
        lines.insert(header + 1, entry)
    trailing = newline if text.endswith(("\n", "\r")) else ""
    return newline.join(lines) + trailing


def _rewrite_appearance_language(text: str, value: str) -> str:
    """Write ``language`` into ``[appearance]`` without touching any other byte."""

    return _rewrite_appearance_value(text, "language", f'language = "{value}"')


def _rewrite_appearance_theme(text: str, value: str) -> str:
    """Write ``theme`` into ``[appearance]`` without touching any other byte."""

    return _rewrite_appearance_value(text, "theme", f'theme = "{value}"')


def set_appearance_language(value: str, path: str | Path | None = None) -> Path:
    """Persist ``[appearance] language`` and return the file that was written.

    The file is created when missing and everything already in it (other keys,
    comments, blank lines) stays exactly where it was. Raises :class:`ConfigError`
    when the file cannot be read or the result would not parse.
    """

    language_mode = (value or "").strip().lower()
    if language_mode not in LANGUAGE_MODES:
        raise ValueError(f"language must be one of {' | '.join(LANGUAGE_MODES)}")
    target = Path(path).expanduser() if path else config_path()
    try:
        text = target.read_text(encoding="utf-8")
        permissions: int | None = stat.S_IMODE(target.stat().st_mode)
    except FileNotFoundError:
        text = ""
        permissions = None
    except OSError as exc:
        raise ConfigError(f"cannot read {target}: {exc}") from exc

    updated = _rewrite_appearance_language(text, language_mode)
    _write_toml_text(target, updated, permissions)
    return target


def set_appearance_theme(value: str, path: str | Path | None = None) -> Path:
    """Persist ``[appearance] theme`` and return the file that was written.

    Same contract as :func:`set_appearance_language`: the file is created when
    missing, every other key / comment / blank line stays exactly where it was,
    and :class:`ConfigError` is raised when it cannot be read or would not parse.
    """

    theme_mode = (value or "").strip().lower()
    if theme_mode not in THEME_MODES:
        raise ValueError(f"theme must be one of {' | '.join(THEME_MODES)}")
    target = Path(path).expanduser() if path else config_path()
    try:
        text = target.read_text(encoding="utf-8")
        permissions: int | None = stat.S_IMODE(target.stat().st_mode)
    except FileNotFoundError:
        text = ""
        permissions = None
    except OSError as exc:
        raise ConfigError(f"cannot read {target}: {exc}") from exc

    updated = _rewrite_appearance_theme(text, theme_mode)
    _write_toml_text(target, updated, permissions)
    return target


def _rewrite_top_level(text: str, key: str, entry: str) -> str:
    """Replace or insert a **top-level** key, touching no other byte.

    Same rules as :func:`_rewrite_appearance_language`: line-based, comments and
    key order preserved, inline comment on the replaced line not kept. The key
    is only looked for *above* the first ``[section]`` header, so a same-named
    key inside a table is never rewritten by accident.
    """

    newline = "\r\n" if "\r\n" in text else "\n"
    lines = text.splitlines()
    if not lines:
        return entry + newline

    header = next(
        (index for index, line in enumerate(lines) if _SECTION_RE.match(line)),
        len(lines),
    )
    pattern = re.compile(rf"^(?P<indent>[ \t]*){re.escape(key)}[ \t]*=.*$")
    for index in range(header):
        match = pattern.match(lines[index])
        if match is not None:
            lines[index] = f"{match.group('indent')}{entry}"
            break
    else:
        # Keep any blank separator that already precedes the first section by
        # inserting the key after the last non-blank top-level line.
        insert_at = header
        while insert_at > 0 and not lines[insert_at - 1].strip():
            insert_at -= 1
        lines.insert(insert_at, entry)

    trailing = newline if text.endswith(("\n", "\r")) else ""
    return newline.join(lines) + trailing


def _write_toml_text(target: Path, updated: str, permissions: int | None) -> None:
    """Validate, then atomically replace ``target`` (0600 stays 0600)."""

    try:
        tomllib.loads(updated)
    except tomllib.TOMLDecodeError as exc:  # pragma: no cover - defensive
        raise ConfigError(f"{target} would become invalid TOML: {exc}") from exc

    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_name(target.name + ".tmp")
        temporary.write_text(updated, encoding="utf-8")
        if permissions is not None:
            # Keep the file's permissions (0600 configs stay 0600) — the rewrite
            # goes through a temp file, which would otherwise be 0644.
            os.chmod(temporary, permissions)
        os.replace(temporary, target)
    except OSError as exc:
        raise ConfigError(f"cannot write {target}: {exc}") from exc


def set_local_retention(value: object, path: str | Path | None = None) -> Path:
    """Persist ``local_retention`` and return the file that was written.

    Validation is :func:`nini_cli.retention.parse_retention` — the same reject
    the web console uses. A value below the floor raises ``ValueError`` and
    **writes nothing**, so ``nini config set local_retention 2`` cannot leave a
    silently-clamped ``3`` behind.
    """

    parsed = parse_retention(value)
    if not parsed.ok:
        raise ValueError(f"local retention must be at least {parsed.minimum} months")
    if parsed.fallback is not None:
        raise ValueError(
            f"local retention must be `{RETENTION_PERMANENT}` or a whole number "
            f"of months >= {RETENTION_MIN_MONTHS}"
        )

    target = Path(path).expanduser() if path else config_path()
    try:
        text = target.read_text(encoding="utf-8")
        permissions: int | None = stat.S_IMODE(target.stat().st_mode)
    except FileNotFoundError:
        text = ""
        permissions = None
    except OSError as exc:
        raise ConfigError(f"cannot read {target}: {exc}") from exc

    entry = f"{RETENTION_CONFIG_KEY} = {toml_literal(parsed.value)}"
    updated = _rewrite_top_level(text, RETENTION_CONFIG_KEY, entry)
    _write_toml_text(target, updated, permissions)
    return target


__all__ = [
    "DEFAULT_RELAY_URL",
    "DEFAULT_SERVICE_URL",
    "LANGUAGE_MODES",
    "RELAY_OFF_VALUES",
    "SCROLLBAR_MODES",
    "SERVICE_STATE_NAME",
    "SPLASH_MS_DEFAULT",
    "SPLASH_MS_MAX",
    "SPLASH_MS_MIN",
    "THEME_MODES",
    "Config",
    "ConfigError",
    "config_path",
    "load_config",
    "nini_home",
    "read_service_record",
    "relay_off",
    "service_address_from_record",
    "service_url_from_state",
    "set_appearance_language",
    "set_appearance_theme",
    "set_local_retention",
]
