"""Small helpers shared by the command modules (config loading, friendly exits)."""

from __future__ import annotations

import os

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
    """Token used for raw HTTP calls (``NINI_TOKEN`` wins over the file)."""
    env = os.environ.get("NINI_TOKEN")
    if env:
        return env
    try:
        value = (nini_home() / "token").read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return value or None


def ask_yes_no(question: str) -> bool:
    """Blocking y/N prompt used for permission requests (``n`` is the default)."""
    try:
        answer = input(question)
    except (EOFError, KeyboardInterrupt):
        return False
    return answer.strip().lower() in {"y", "yes"}


__all__ = ["ask_yes_no", "client_for", "config", "service_token"]
