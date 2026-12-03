"""Small helpers shared by the command modules (config loading, friendly exits).

Service connection is **single-host** by default (`docs/IDENTITY.md`): every
command talks to one endpoint and one token, and the cwd only decides the
project context. ``NINI_PROJECTS=1`` restores the retired per-project daemons
(`docs/PROJECTS.md`); the resolution itself lives in :mod:`nini_cli.projects`,
this module only asks it.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import TextIO

import typer
from nini_client import NiniClient

from nini_cli import ui
from nini_cli.config import Config, ConfigError, load_config


def config() -> Config:
    """Load config or exit with the documented code 2 (bad config)."""
    try:
        return load_config()
    except ConfigError as exc:
        ui.error(f"config error: {exc}")
        raise typer.Exit(2) from exc


def _maybe_config() -> Config | None:
    try:
        return load_config()
    except ConfigError:
        return None


def client_for(cfg: Config, *, timeout: float = 30.0) -> NiniClient:
    """Client bound to the one host (or the legacy per-project daemon).

    In project mode (``NINI_PROJECTS=1``) the project's token is passed
    explicitly, so one project's token can never reach another daemon. On the
    default single-host path the host token is used for every directory.
    """
    from nini_cli import projects

    if projects.project_mode(cfg):
        target = project_target(cfg)
        if target is not None:
            # `or ""` keeps NiniClient from falling back to ~/.nini/token: in
            # project mode one project's token must never reach another daemon.
            return NiniClient(target.url, token=target.token or "", timeout=timeout)
        return NiniClient(cfg.service_url, token=service_token(cfg) or "", timeout=timeout)

    return NiniClient(cfg.service_url, token=service_token(cfg), timeout=timeout)


def project_target(cfg: Config | None = None):
    """The project context this shell is in, plus the endpoint it talks to.

    Read-only: it never registers, creates or starts anything. Project mode
    returns the project's own daemon; the default single-host path returns the
    shared endpoint with the cwd's project row for display (``--project`` wins
    over the cwd).
    """
    from nini_cli import projects

    active = cfg if cfg is not None else _maybe_config()
    if active is None:
        return None
    try:
        if projects.project_mode(active):
            return projects.peek_target(active)
        return projects.host_target(active)
    except projects.ProjectError as exc:
        ui.error(str(exc))
        raise typer.Exit(exc.exit_code) from exc


def resolve_service(cfg: Config) -> Config:
    """Point ``cfg.service_url`` at the endpoint this shell talks to (no start).

    Commands that talk HTTP through helpers taking a ``Config`` (relay, mcp,
    import) use this so they address the same daemon as ``client_for``. On the
    single-host path the configured URL is already the answer; project mode
    swaps in the project's port.
    """
    target = project_target(cfg)
    if target is not None:
        cfg.service_url = target.url
    return cfg


def token_path(cfg: Config | None = None) -> Path:
    """The token file the running host uses (one per host on the default path).

    Project mode: the project's state-dir token. Single host: the file
    :func:`nini_cli.projects.host_token` resolves (``~/.nini/token``, else
    ``~/.nini/workspaces/<active>/token``), which is what every command sends.
    """
    from nini_cli import projects

    active = cfg if cfg is not None else _maybe_config()
    if active is not None and projects.project_mode(active):
        state = projects.current_state_dir(active)
        if state is not None:
            return state / "token"
        return projects.host_home() / "token"

    service_url = active.service_url if active is not None else None
    return projects.host_token_source(service_url)


def service_token(cfg: Config | None = None, *, service_url: str | None = None) -> str | None:
    """Token for raw HTTP calls: ``NINI_TOKEN`` > project token > host token."""
    env = os.environ.get("NINI_TOKEN")
    if env:
        return env
    from nini_cli import projects

    active = cfg if cfg is not None else _maybe_config()
    if active is not None and projects.project_mode(active):
        target = project_target(active)
        return target.token if target is not None else None
    target = project_target(active) if active is not None else None
    if target is not None:
        return target.token
    url = service_url or (active.service_url if active is not None else None)
    return projects.host_token(url)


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


__all__ = [
    "client_for",
    "config",
    "project_target",
    "read_line",
    "resolve_service",
    "service_token",
    "token_path",
]
