"""``nini config`` — show the effective config, set the relay URL or retention.

The relay is **on by default** (``wss://relay.flygpt.cc``); this module is the
smallest entry point for the documented exceptions:

* ``nini config set relay.url wss://my.relay.example`` — self-hosted relay;
* ``nini config set relay.url off`` — no relay at all;
* ``nini config set relay.url default`` — back to the built-in official relay.

The relay URL is written to the daemon's ``machine.json``
(``$NINI_HOME/machine.json``, 0600) because that is the file ``nini-service``
reads. ``off`` writes ``"relay_url": null``; ``default`` removes the key instead
of pinning the official URL, so a future official-domain move needs no
migration. The file is read at daemon start: restart ``nini-service`` after a
change.

``local_retention`` is the **client**'s preference (``~/.nini/config.toml``,
next to ``theme``): how long a transcript body may stay on this machine —
``permanent`` or 3..N months, six by default. ``nini config set
local_retention 2`` is rejected with the floor named; it is never clamped to 3.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import urllib.parse
from pathlib import Path
from typing import Annotated, Any

import typer

from nini_cli import relay_api, ui
from nini_cli.cli_util import config as load_cli_config
from nini_cli.config import Config, ConfigError, nini_home, relay_off, set_local_retention
from nini_cli.i18n import t
from nini_cli.retention import (
    RETENTION_MIN_MONTHS,
    RETENTION_PERMANENT,
    RetentionValue,
    parse_retention,
)

app = typer.Typer(
    help="Show or edit config (relay included).",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)

#: Keys `nini config set` understands. One is enough to keep the surface tiny.
RELAY_KEY = "relay.url"
#: The client-side retention key written to ``~/.nini/config.toml``.
RETENTION_KEY = "local_retention"
#: `set relay.url default` (aliases) removes the pin and restores the official URL.
RESET_VALUES = frozenset({"default", "official", "reset", "auto"})


@app.command("show")
def show() -> None:
    """Show the effective service + relay config (no daemon start)."""
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_show(cfg)))


async def _show(cfg: Config) -> int:
    status = await relay_api.get_status(cfg)
    pairs: list[tuple[str, str]] = [
        ("service", cfg.service_url),
        ("config", cfg.describe_source()),
        ("retention", f"{_retention_text(cfg.local_retention)} ({cfg.local_retention_source})"),
    ]
    if status is not None:
        pairs.append(("relay", _service_relay_cell(status)))
        pairs.append(("machine", str(status.get("machine_id") or "?")))
    else:
        # Offline: report what the CLI would use, plus the file the daemon reads.
        relay = cfg.effective_relay_url
        if relay:
            pairs.append(("relay", f"{relay} ({cfg.relay_source_label})"))
        else:
            pairs.append(("relay", t("cli.status.relayDisabled")))
        ui.hint(t("cli.config.serviceDown", path=machine_path()))
    ui.kv(pairs, title="nini config")
    ui.line(t("cli.config.file", path=machine_path()), style="dim")
    return 0


def _service_relay_cell(status: dict[str, Any]) -> str:
    if not status.get("enabled"):
        return t("cli.status.relayDisabled")
    url = status.get("relay_url") or "?"
    source = status.get("source") or "default"
    if status.get("connected"):
        return f"{url} ({source}) · {t('cli.status.relayConnectedShort')}"
    return f"{url} ({source}) · {t('cli.status.relayWaitingShort')}"


def _retention_text(value: RetentionValue) -> str:
    """The copy for a retention value (``6 months`` / ``permanent``)."""

    if value == RETENTION_PERMANENT:
        return t("cli.config.retentionPermanent")
    return t("cli.config.retentionMonths", months=value)


@app.command("set")
def set_value(
    key: Annotated[str, typer.Argument(help="Setting name: `relay.url` or `local_retention`.")],
    value: Annotated[
        str,
        typer.Argument(
            help="Relay URL / `off` / `default`, or a retention value (`permanent`, or months ≥ 3)."
        ),
    ],
) -> None:
    """Set `relay.url` (machine.json) or `local_retention` (config.toml)."""
    if key == RELAY_KEY:
        _set_relay_url(value)
        return
    if key == RETENTION_KEY:
        _set_retention(value)
        return
    ui.error(t("cli.config.unknownKey", key=key, allowed=f"{RELAY_KEY}, {RETENTION_KEY}"))
    raise typer.Exit(2)


def _set_relay_url(value: str) -> None:
    """Set `relay.url` in the daemon's machine.json."""
    path = machine_path()
    data = _read_machine(path)
    if relay_off(value):
        data["relay_url"] = None
        applied = t("cli.config.relayOff")
    elif value.strip().lower() in RESET_VALUES:
        data.pop("relay_url", None)
        applied = t("cli.config.relayDefault")
    else:
        url = _valid_relay_url(value)
        if url is None:
            ui.error(t("cli.config.badRelay", value=value))
            raise typer.Exit(2)
        data["relay_url"] = url
        applied = t("cli.config.relaySet", relay=url)
    _write_machine(path, data)
    ui.ok(applied)
    ui.line(t("cli.config.restart", path=path), style="dim")


def _set_retention(value: str) -> None:
    """Validate and persist `local_retention`; a below-floor value writes nothing."""

    parsed = parse_retention(value)
    if not parsed.ok or parsed.fallback is not None:
        ui.error(t("cli.config.retentionBad", value=value, minimum=RETENTION_MIN_MONTHS))
        raise typer.Exit(2)
    try:
        path = set_local_retention(parsed.value)
    except (ConfigError, ValueError) as exc:
        ui.error(str(exc))
        raise typer.Exit(2) from exc
    ui.ok(t("cli.config.retentionSet", value=_retention_text(parsed.value), path=path))


def machine_path() -> Path:
    """The daemon's state file: the active workspace's home, else ``$NINI_HOME``."""
    from nini_cli.workspace import WorkspaceStore

    store = WorkspaceStore()
    active = store.active_name()
    if active:
        return store.dir(active) / "machine.json"
    return nini_home() / "machine.json"


def _read_machine(path: Path) -> dict[str, Any]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        ui.error(f"{path}: {exc}")
        raise typer.Exit(1) from exc
    if not isinstance(raw, dict):
        ui.error(f"{path}: top level must be a JSON object")
        raise typer.Exit(1)
    return raw


def _write_machine(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    payload = json.dumps(data, indent=2) + "\n"
    temporary = path.with_suffix(path.suffix + ".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(payload)
    os.replace(temporary, path)
    with contextlib.suppress(OSError):
        os.chmod(path, 0o600)


def _valid_relay_url(value: str) -> str | None:
    """`wss://host` / `wss://host/v1/agent`; anything else is rejected."""
    cleaned = value.strip()
    parts = urllib.parse.urlsplit(cleaned)
    if parts.scheme not in {"ws", "wss"} or not parts.netloc:
        return None
    return cleaned


__all__ = ["RELAY_KEY", "RETENTION_KEY", "app", "machine_path"]
