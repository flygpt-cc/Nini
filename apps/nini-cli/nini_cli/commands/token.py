"""``nini token`` — inspect or rotate the daemon's token file.

Workspace-aware: in workspace mode the file is
``<root>/workspaces/<active>/token`` (the daemon's ``NINI_HOME``), with a root
``token`` only as the legacy single-home fallback. The daemon re-reads the token
file on every request (mtime based), so writing a new value takes effect
immediately even though v1 has no rotate endpoint. When a service does advertise
``token.rotate`` we call it instead.
"""

from __future__ import annotations

import asyncio
import os
import secrets
import stat
from pathlib import Path
from typing import Annotated, Any

import httpx
import typer
from nini_client import NiniClient, NiniClientError
from nini_protocol import trust_env_for_url

from nini_cli import ui
from nini_cli.cli_util import config as load_cli_config
from nini_cli.cli_util import token_path
from nini_cli.config import Config

TOKEN_BYTES = 32


def token(
    rotate: Annotated[
        bool, typer.Option("--rotate", help="Generate and store a new token.")
    ] = False,
) -> None:
    """Show the token file state, or rotate it with --rotate."""
    cfg = load_cli_config()
    path = token_path()

    if not rotate:
        raise typer.Exit(_show(path))

    new_token = asyncio.run(_rotate(cfg, path))
    if new_token is None:
        raise typer.Exit(1)
    ui.ok(f"token rotated — {path} (mode 600)")
    ui.line(
        "old token is invalid now; nini-service re-reads the file on the next request, "
        "no restart needed",
        style="dim",
    )


def _show(path: Path) -> int:
    try:
        stat_result = path.stat()
        value = path.read_text(encoding="utf-8").strip()
    except OSError:
        ui.error(f"no token file at {path} — run `nini serve` to create one")
        return 1
    mode = stat.S_IMODE(stat_result.st_mode)
    pairs = [
        ("path", str(path)),
        ("mode", f"{mode:03o}" + ("" if not mode & 0o077 else "  [!] should be 600")),
        ("size", f"{stat_result.st_size} bytes"),
        ("value", _mask(value) if value else "[red]empty[/red]"),
    ]
    ui.kv(pairs, title="token")
    if mode & 0o077:
        ui.warn(f"fix with `chmod 600 {path}`")
        return 1
    return 0


async def _rotate(cfg: Config, path: Path) -> str | None:
    previous = _read(path)
    from_service = await _service_rotate(cfg, previous)
    new_token = from_service or secrets.token_urlsafe(TOKEN_BYTES)
    try:
        _write(path, new_token)
    except OSError as exc:
        ui.error(f"cannot write {path}: {exc}")
        return None
    if from_service:
        ui.line("rotated through the service (token.rotate capability)", style="dim")
    else:
        ui.line(
            "service does not expose token.rotate; rotated the file locally",
            style="dim",
        )
    return new_token


async def _service_rotate(cfg: Config, previous: str | None) -> str | None:
    """Use the service endpoint when it advertises one; never fail hard."""
    if not previous:
        return None
    try:
        async with NiniClient(cfg.service_url, token=previous, timeout=3.0) as client:
            info = await client.info()
    except NiniClientError:
        return None
    capabilities = info.get("capabilities") or []
    if not isinstance(capabilities, list) or "token.rotate" not in capabilities:
        return None
    headers = {"Authorization": f"Bearer {previous}"}
    try:
        async with httpx.AsyncClient(
            base_url=cfg.service_url,
            headers=headers,
            timeout=5.0,
            trust_env=trust_env_for_url(cfg.service_url),
        ) as http:
            response = await http.post("/api/token/rotate")
    except httpx.HTTPError:
        return None
    if response.status_code != 200:
        return None
    try:
        payload: Any = response.json()
    except ValueError:
        return None
    value = payload.get("token") if isinstance(payload, dict) else None
    return value if isinstance(value, str) and value else None


def _read(path: Path) -> str | None:
    try:
        value = path.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return value or None


def _write(path: Path, value: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(f".token.{os.getpid()}.tmp")
    descriptor = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(value + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _mask(value: str) -> str:
    if len(value) <= 10:
        return "*" * len(value)
    return f"{value[:6]}…{value[-4:]}"


__all__ = ["token"]
