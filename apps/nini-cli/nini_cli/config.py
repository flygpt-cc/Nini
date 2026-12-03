"""Configuration: ``~/.nini/config.toml`` with ``NINI_*`` environment overrides.

The file is optional; every key has a default. Environment always wins, so a
single shell can point at a different daemon without editing the file.
"""

from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

DEFAULT_SERVICE_URL = "http://127.0.0.1:4096"
#: The relay every install uses unless configured otherwise (mirrors the
#: daemon's `nini_service.relay.DEFAULT_RELAY_URL`). Client-side only: it is what
#: `nini pair` hands to a pre-v1.2 daemon and what `status` / `doctor` label.
DEFAULT_RELAY_URL = "wss://relay.flygpt.cc"
#: `relay_url = off` (and these aliases, or an empty env value) means "no relay".
RELAY_OFF_VALUES = frozenset({"off", "none", "disabled"})

SCROLLBAR_MODES = ("auto", "thin", "hidden")
"""Accepted values for ``[appearance].scrollbar`` (all one column wide)."""


class ConfigError(Exception):
    """The config file exists but cannot be used."""


def nini_home() -> Path:
    """State directory (``NINI_HOME`` or ``~/.nini``)."""
    return Path(os.environ.get("NINI_HOME") or (Path.home() / ".nini")).expanduser()


def config_path() -> Path:
    return nini_home() / "config.toml"


@dataclass(slots=True)
class Config:
    service_url: str = DEFAULT_SERVICE_URL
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
        _appearance(raw, resolved, config)

    env_url = os.environ.get("NINI_SERVICE_URL")
    if env_url:
        config.service_url = env_url
        config.service_url_explicit = True
    env_model = os.environ.get("NINI_DEFAULT_MODEL")
    if env_model:
        config.default_model = env_model
    env_relay = os.environ.get("NINI_RELAY_URL")
    if env_relay is not None:
        _apply_relay(config, env_relay, "env")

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


__all__ = [
    "DEFAULT_RELAY_URL",
    "DEFAULT_SERVICE_URL",
    "RELAY_OFF_VALUES",
    "Config",
    "ConfigError",
    "config_path",
    "load_config",
    "nini_home",
    "relay_off",
]
