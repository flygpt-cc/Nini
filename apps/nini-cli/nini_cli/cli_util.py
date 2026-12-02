"""Small helpers shared by the command modules (config loading, friendly exits)."""

from __future__ import annotations

import os
import sys
from typing import TextIO

import typer
from nini_client import NiniClient

from nini_cli import ui
from nini_cli.config import Config, ConfigError, load_config, nini_home


def config() -> Config:
    """Load config or exit with the documented code 2 (bad config)."""
    try:
        return load_config()
    except ConfigError as exc:
        ui.error(f"config error: {exc}")
        raise typer.Exit(2) from exc


def client_for(cfg: Config, *, timeout: float = 30.0) -> NiniClient:
    """Client bound to the configured service and the right token.

    ``NiniClient`` falls back to ``~/.nini/token``; passing the token explicitly
    keeps ``NINI_HOME`` / ``NINI_TOKEN`` working for every command.
    """
    return NiniClient(cfg.service_url, token=service_token(), timeout=timeout)


def service_token() -> str | None:
    """Token for raw HTTP calls: ``NINI_TOKEN`` → active workspace → root file.

    In workspace mode each workspace has its own ``token`` and the daemon runs
    with ``NINI_HOME=<root>/workspaces/<name>``; the root ``token`` only exists
    for single-home installs (or before a migration).
    """
    env = os.environ.get("NINI_TOKEN")
    if env:
        return env

    from nini_cli.workspace import WorkspaceStore

    store = WorkspaceStore()
    candidates = []
    active = store.active_name()
    if active:
        candidates.append(store.token_path(active))
    candidates.append(nini_home() / "token")
    for path in candidates:
        try:
            value = path.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if value:
            return value
    return None


def read_line(prompt: str, timeout: float = 0.0, *, stream: TextIO | None = None) -> str | None:
    """Print ``prompt`` and read one line; ``None`` when ``timeout`` expires.

    The prompt is written to stdout (not handed to ``input``) so it still shows
    when the answer is typed piped. ``timeout <= 0`` waits forever; a stdin
    without a usable file descriptor also falls back to a blocking read.

    Returns ``""`` on EOF so callers see "no answer" rather than an exception.
    """
    ui.write(prompt)
    if timeout > 0 and _wait_readable(stream or sys.stdin, timeout) is False:
        return None
    try:
        return input("")
    except EOFError:
        return ""
    except KeyboardInterrupt:
        return ""


def _wait_readable(stream: TextIO, timeout: float) -> bool | None:
    """``True``/``False`` from ``select``; ``None`` when the stream has no fd."""
    try:
        import select

        fd = stream.fileno()
    except (AttributeError, ImportError, OSError, ValueError):
        return None
    try:
        ready, _, _ = select.select([fd], [], [], timeout)
    except (OSError, ValueError):
        return None
    return bool(ready)


__all__ = ["client_for", "config", "read_line", "service_token"]
