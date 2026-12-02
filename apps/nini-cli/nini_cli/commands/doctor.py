"""``nini doctor`` — one-shot health checklist with a non-zero exit on failure."""

from __future__ import annotations

import asyncio
import os
import stat
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import typer
from nini_client import NiniClientError, NiniConnectionError, NiniHTTPError
from nini_protocol import PROTOCOL_VERSION

from nini_cli import import_api, relay_api, ui
from nini_cli.cli_util import client_for, token_path
from nini_cli.config import Config, ConfigError, load_config


@dataclass(slots=True)
class Check:
    name: str
    ok: bool
    detail: str
    skipped: bool = False

    @property
    def mark(self) -> str:
        if self.skipped:
            return "–"
        return "✓" if self.ok else "✗"


def doctor() -> None:
    """Check token, service, protocol, relay and workspace; exit 1 on failures."""
    try:
        cfg = load_config()
    except ConfigError as exc:
        ui.error(f"config: {exc}")
        raise typer.Exit(1) from exc

    checks = asyncio.run(_checks(cfg))
    rows = [[check.mark, check.name, check.detail] for check in checks]
    ui.table(["", "CHECK", "DETAIL"], rows)

    failed = [check for check in checks if not check.ok and not check.skipped]
    skipped = [check for check in checks if check.skipped]
    summary = f"{len(checks) - len(failed) - len(skipped)} ok"
    if failed:
        summary += f", {len(failed)} failed"
    if skipped:
        summary += f", {len(skipped)} skipped"
    if failed:
        ui.error(summary)
        raise typer.Exit(1)
    ui.line(summary, style="green")


async def _checks(cfg: Config) -> list[Check]:
    checks: list[Check] = [_token_check(), await _service_check(cfg), await _protocol_check(cfg)]
    checks.append(await _relay_check(cfg))
    checks.append(await _workspace_check(cfg))
    checks.append(await _opencode_import_check(cfg))
    return checks


def _token_check() -> Check:
    path = token_path()
    try:
        stat_result = path.stat()
        value = path.read_text(encoding="utf-8").strip()
    except OSError:
        return Check("token file", False, f"{path} missing — run `nini serve`")
    if not value:
        return Check("token file", False, f"{path} is empty")
    mode = stat.S_IMODE(stat_result.st_mode)
    if mode & 0o077:
        return Check("token file", False, f"{path} mode {mode:03o}; should be 600")
    return Check("token file", True, f"{path} (mode {mode:03o})")


async def _service_check(cfg: Config) -> Check:
    try:
        async with client_for(cfg, timeout=3.0) as client:
            health = await client.health()
    except NiniConnectionError as exc:
        return Check("service", False, f"no answer at {cfg.service_url} ({exc})")
    name = health.get("name") or "nini-service"
    version = health.get("version") or "?"
    return Check("service", True, f"{name} {version} at {cfg.service_url}")


async def _protocol_check(cfg: Config) -> Check:
    try:
        async with client_for(cfg, timeout=3.0) as client:
            info = await client.info()
    except NiniHTTPError as exc:
        if exc.status_code == 401:
            return Check("protocol", False, "token rejected (401) — check `nini token`")
        return Check("protocol", False, f"info failed: HTTP {exc.status_code}")
    except NiniClientError as exc:
        return Check("protocol", False, f"info failed: {exc}")
    protocol = info.get("protocol")
    if protocol == PROTOCOL_VERSION:
        return Check("protocol", True, f"v{protocol}")
    return Check("protocol", False, f"service v{protocol}, client expects v{PROTOCOL_VERSION}")


async def _relay_check(cfg: Config) -> Check:
    """Relay health comes from the service's own view (contract v1.2 §14)."""
    status = await relay_api.get_status(cfg)
    if status is None:
        # Older service without /api/relay/status: probe the configured URL.
        if not cfg.relay_url:
            return Check("relay", True, "not configured (skipped)", skipped=True)
        return await _probe_relay(cfg.relay_url)

    if status.get("connected"):
        url = status.get("relay_url") or cfg.relay_url or "?"
        machine = status.get("machine_id") or "?"
        clients = status.get("paired_clients")
        suffix = f", {clients} client(s)" if isinstance(clients, int) else ""
        return Check("relay", True, f"connected to {url} (machine {machine}{suffix})")

    if not status.get("enabled") and not cfg.relay_url:
        return Check("relay", True, "not configured (skipped)", skipped=True)

    return Check(
        "relay",
        False,
        "service 未连接 relay — 在 service 侧设置 NINI_RELAY_URL 或 config.toml 的 relay_url",
    )


async def _probe_relay(relay: str) -> Check:
    """Fallback reachability probe for services that predate /api/relay/status."""
    url = relay.replace("wss://", "https://", 1).replace("ws://", "http://", 1)
    try:
        async with httpx.AsyncClient(timeout=4.0, follow_redirects=True) as http:
            await http.get(url)
    except httpx.HTTPError as exc:
        return Check("relay", False, f"{relay} unreachable ({type(exc).__name__})")
    return Check("relay", True, relay)


async def _workspace_check(cfg: Config) -> Check:
    workspace: str | None = None
    try:
        async with client_for(cfg, timeout=3.0) as client:
            info: dict[str, Any] = await client.info()
        candidate = info.get("workspace")
        if isinstance(candidate, str) and candidate:
            workspace = candidate
    except NiniClientError:
        workspace = None
    path = Path(workspace or Path.cwd()).expanduser()
    if not path.is_dir():
        return Check("workspace", False, f"{path} is not a directory")
    if not os.access(path, os.W_OK):
        return Check("workspace", False, f"{path} is not writable")
    try:
        with tempfile.NamedTemporaryFile(dir=path, prefix=".nini-doctor-", delete=True):
            pass
    except OSError as exc:
        return Check("workspace", False, f"{path} write test failed ({exc.__class__.__name__})")
    return Check("workspace", True, str(path))


async def _opencode_import_check(cfg: Config) -> Check:
    """Informational row: does an opencode database exist, when did we last import?

    Never fails: "no opencode install" and "service predates the import routes"
    are both normal, and a health check must not turn either into a red line.
    """
    path = import_api.opencode_db_path()
    try:
        size = path.stat().st_size
    except OSError:
        return Check("opencode import", True, f"未发现 {path}（无历史可导入）")

    state, payload = await import_api.status_probe(cfg, timeout=3.0)
    db_cell = f"db {size // 1024} KiB"
    if state == "unsupported":
        return Check("opencode import", True, f"{db_cell}; service 版本不支持导入，请升级")
    if payload is None:
        return Check("opencode import", True, f"{db_cell}; 上次导入未知（service 未回答 status）")

    last_run = payload.get("last_run_at")
    counts = payload.get("counts") if isinstance(payload.get("counts"), dict) else {}
    sessions = counts.get("sessions", 0)
    messages = counts.get("messages", 0)
    when = ui.fmt_ts(last_run) if isinstance(last_run, str) and last_run else "从未导入"
    return Check(
        "opencode import",
        True,
        f"{db_cell}; 上次导入 {when} · {sessions} 会话 / {messages} 消息",
    )


__all__ = ["doctor"]
