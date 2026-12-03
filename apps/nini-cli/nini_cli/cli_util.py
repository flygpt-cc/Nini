"""Small helpers shared by the command modules (config loading, friendly exits).

Service connection is project-aware (`docs/PROJECTS.md`): when the shell has not
pinned a single home (no ``NINI_HOME``) and did not give an explicit URL, the
client points at the daemon of the *project* the cwd belongs to. The resolution
itself lives in :mod:`nini_cli.projects`; this module only asks it.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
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


def _maybe_config() -> Config | None:
    try:
        return load_config()
    except ConfigError:
        return None


def client_for(cfg: Config, *, timeout: float = 30.0) -> NiniClient:
    """Client bound to the project (or the explicitly configured) service.

    ``NiniClient`` falls back to ``~/.nini/token``; passing the token explicitly
    keeps ``NINI_HOME`` / ``NINI_TOKEN`` working for every command and, in
    project mode, keeps one project's token from ever reaching another daemon.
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
    """The project this shell talks to, or ``None`` in single-home / explicit-URL mode.

    Read-only: it may *look* at a running legacy daemon (to show the truth in
    ``status``/``doctor``) but never registers, creates or starts anything.
    """
    from nini_cli import projects

    active = cfg if cfg is not None else _maybe_config()
    if active is None or not projects.project_mode(active):
        return None
    try:
        return projects.peek_target(active)
    except projects.ProjectError as exc:
        ui.error(str(exc))
        raise typer.Exit(exc.exit_code) from exc


def resolve_service(cfg: Config) -> Config:
    """Point ``cfg.service_url`` at the project's daemon (read-only, no start).

    Commands that talk HTTP through helpers taking a ``Config`` (relay, mcp,
    import) use this so they address the same daemon as ``client_for``. An
    explicit URL / pinned home is untouched.
    """
    target = project_target(cfg)
    if target is not None:
        cfg.service_url = target.url
    return cfg


def token_path(cfg: Config | None = None) -> Path:
    """The token the running daemon uses.

    Project mode: ``~/.nini/projects/<id>/token`` (the daemon's ``NINI_HOME``),
    falling back to a legacy workspace only when that project *is* the legacy
    daemon. Single-home mode keeps the workspace rule: an active workspace's
    token, otherwise the root ``token``.
    """
    from nini_cli import projects

    active = cfg if cfg is not None else _maybe_config()
    if active is not None and projects.project_mode(active):
        state = projects.current_state_dir(active)
        if state is not None:
            return state / "token"

    from nini_cli.workspace import WorkspaceStore

    store = WorkspaceStore()
    name = store.active_name()
    if name:
        return store.token_path(name)
    return nini_home() / "token"


def service_token(cfg: Config | None = None) -> str | None:
    """Token for raw HTTP calls: ``NINI_TOKEN`` > project token > token file."""
    env = os.environ.get("NINI_TOKEN")
    if env:
        return env
    target = project_target(cfg)
    if target is not None:
        return target.token
    try:
        value = token_path(cfg).read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return value or None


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
