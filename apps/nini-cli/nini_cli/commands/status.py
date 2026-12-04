"""``nini status`` — health, info, token state and the local pid file in one view."""

from __future__ import annotations

import asyncio
import os
import stat

import typer
from nini_client import NiniClientError, NiniConnectionError, NiniHTTPError
from nini_protocol import PROTOCOL_VERSION

from nini_cli import relay_api, ui
from nini_cli.cli_util import client_for
from nini_cli.cli_util import config as load_cli_config
from nini_cli.config import Config
from nini_cli.i18n import describe_active, t


def status() -> None:
    """Show daemon status (health + /api/info)."""
    cfg = load_cli_config()
    _resolve_project(cfg)
    try:
        code = asyncio.run(_status(cfg))
    except NiniConnectionError as exc:
        ui.unreachable(cfg.service_url, exc)
        raise typer.Exit(1) from exc
    raise typer.Exit(code)


async def _status(cfg: Config) -> int:
    async with client_for(cfg) as client:
        try:
            health = await client.health()
        except NiniConnectionError as exc:
            ui.unreachable(cfg.service_url, exc)
            ui.hint(t("cli.hint.startService"))
            return 1

        info: dict = {}
        info_error: Exception | None = None
        try:
            info = await client.info()
        except NiniHTTPError as exc:
            info_error = exc
        except NiniClientError as exc:
            info_error = exc

        last_seq: int | None = None
        if info:
            try:
                sessions = await client.list_sessions(limit=1)
                if sessions and sessions[0].get("id"):
                    snapshot = await client.snapshot(sessions[0]["id"])
                    if isinstance(snapshot.get("last_seq"), int):
                        last_seq = int(snapshot["last_seq"])
            except (NiniClientError, KeyError, TypeError):
                last_seq = None

    relay_status = await relay_api.get_status(cfg)

    pairs: list[tuple[str, str]] = [
        ("service", f"{health.get('name') or 'nini-service'} {health.get('version') or '?'}"),
        ("endpoint", cfg.service_url),
    ]
    project = _project_cell(cfg)
    if project:
        pairs.append(("project", project))
    exit_code = 0
    if info_error is not None:
        pairs.append(("auth", f"[red]✗[/red] {_describe_error(info_error)}"))
        exit_code = 1
    else:
        protocol = info.get("protocol")
        expected = PROTOCOL_VERSION
        if protocol == expected:
            protocol_text = f"v{protocol}"
        else:
            protocol_text = f"[red]v{protocol} (client expects v{expected})[/red]"
            exit_code = 1
        pairs.extend(
            [
                ("protocol", protocol_text),
                ("server id", str(info.get("server_id") or "?")),
                ("workspace", str(info.get("workspace") or "?")),
                ("last seq", str(last_seq) if last_seq is not None else "—"),
                ("db", _db_path(info)),
            ]
        )
        truncated = _context_cell(info)
        if truncated:
            pairs.append(("context", truncated))
        turn_cell = _turn_cell(info)
        if turn_cell:
            pairs.append(("turn", turn_cell))
    pairs.append(("relay", _relay_cell(relay_status)))
    pairs.append(("token", _token_state()))
    pid = _pid_state()
    if pid:
        pairs.append(("pid", pid))
    pairs.append(("config", cfg.describe_source()))
    pairs.append((t("cli.status.language"), describe_active()))

    ui.kv(pairs, title="nini")
    if isinstance(info_error, NiniHTTPError) and info_error.status_code == 401:
        ui.hint(t("error.unauthorized.body"))
    return exit_code


def _describe_error(exc: Exception) -> str:
    if isinstance(exc, NiniHTTPError):
        if exc.status_code == 401:
            return f"{t('error.unauthorized.title')} (401)"
        return f"HTTP {exc.status_code}"
    return str(exc)


def _context_cell(info: dict) -> str | None:
    """One line when the last transcript assembly dropped or cut anything.

    ``GET /api/info`` carries the bounded-context stats; ``None`` means the
    runtime never assembled a transcript (echo model), so the row is omitted.
    """
    context = info.get("context")
    if not isinstance(context, dict):
        return None
    dropped = context.get("dropped_messages") or 0
    truncated = context.get("truncated_messages") or 0
    if not isinstance(dropped, int) or not isinstance(truncated, int):
        return None
    if dropped <= 0 and truncated <= 0:
        return None
    return t(
        "cli.status.context",
        title=t("error.contextTruncated.title"),
        dropped=dropped,
        truncated=truncated,
    )


def _turn_cell(info: dict) -> str | None:
    """Contract §34: the turn budgets `nini status` shows so a client-side
    "why did the turn stop" question is answerable from one screen.

    Reads the flat keys first (``max_iterations`` / ``max_auto_continues`` /
    ``turn_budget_seconds`` / ``turn_budget_tokens``), falling back to the nested
    ``turn`` object for a service that only ships that shape. ``None`` when the
    live runtime does not implement §34 (stub / adapter).
    """
    nested = info.get("turn") if isinstance(info.get("turn"), dict) else {}
    steps = info.get("max_iterations", nested.get("steps"))
    continues = info.get("max_auto_continues", nested.get("max_auto_continues"))
    seconds = info.get("turn_budget_seconds", nested.get("budget_seconds"))
    tokens = info.get("turn_budget_tokens", nested.get("budget_tokens"))
    if steps is None and continues is None and seconds is None and tokens is None:
        return None
    parts: list[str] = []
    if isinstance(steps, int):
        parts.append(t("cli.status.turnSteps", steps=steps))
    if isinstance(continues, int):
        parts.append(t("cli.status.turnContinues", count=continues))
    if isinstance(tokens, int):
        parts.append(t("cli.status.turnTokens", tokens=f"{tokens:,}"))
    if isinstance(seconds, (int, float)):
        minutes = int(round(float(seconds) / 60)) or 1
        parts.append(t("cli.status.turnSeconds", minutes=minutes))
    return " · ".join(parts)


def _resolve_project(cfg: Config) -> None:
    """Point the display at the project's daemon (never starts one)."""
    from nini_cli.service_boot import service_url_for

    cfg.service_url = service_url_for(cfg)


def _project_cell(cfg: Config | None = None) -> str | None:
    """`project · /abs/path` — the cwd's project even on the shared host."""
    from nini_cli import projects
    from nini_cli.cli_util import project_target

    target = project_target(cfg)
    if target is None or target.entry is None:
        return None
    label = f"{target.entry.name} · {target.root or target.entry.path}"
    if projects.project_mode(cfg) and target.entry.port:
        label += f" · :{target.entry.port}"
    return label


def _workspace_home():
    from nini_cli.cli_util import project_target

    target = project_target()
    if target is not None and target.state_dir is not None:
        return target.state_dir
    from nini_cli.workspace import WorkspaceStore

    store = WorkspaceStore()
    active = store.active_name()
    if active:
        return store.home_for(active)
    from nini_cli.config import nini_home

    return nini_home()


def _db_path(info: dict) -> str:
    explicit = info.get("db_path") or info.get("db")
    if isinstance(explicit, str) and explicit:
        return explicit
    candidate = _workspace_home() / "nini.db"
    return str(candidate) if candidate.exists() else f"{candidate} (default, missing)"


def _relay_cell(status: dict | None) -> str:
    """Relay line for `status`: never affects the exit code (v1.2 §14)."""
    if not status or not status.get("enabled"):
        url = (status or {}).get("relay_url")
        if isinstance(url, str) and url:
            return f"{t('cli.status.relayDisabled')} · {url}"
        return t("cli.status.relayDisabled")
    url = status.get("relay_url")
    source = status.get("source")
    # `(default)` = the built-in official relay; `(env)` / `(file)` = self-hosted.
    where = f" · {url} ({source})" if isinstance(url, str) and url and source else ""
    if status.get("connected"):
        machine = status.get("machine_id") or "?"
        clients = status.get("paired_clients")
        suffix = t("cli.doctor.relayClients", n=clients) if isinstance(clients, int) else ""
        label = t("cli.status.relayConnected", machine=machine, suffix=suffix) + where
        if ui.is_plain():
            return label
        return f"[green]{label}[/green]"
    label = t("cli.status.relayWaiting") + where
    if ui.is_plain():
        return label
    return f"[yellow]{label}[/yellow]"


def _token_state() -> str:
    from nini_cli.cli_util import token_path

    path = token_path()
    try:
        mode = stat.S_IMODE(path.stat().st_mode)
    except OSError:
        return f"[red]{t('cli.status.tokenMissing')}[/red]"
    if mode & 0o077:
        return f"[yellow]{path} {t('cli.status.tokenMode', mode=f'{mode:03o}')}[/yellow]"
    return f"{path} (mode {mode:03o})"


def _pid_state() -> str | None:
    path = _workspace_home() / "service.pid"
    try:
        pid = int(path.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None
    try:
        os.kill(pid, 0)
    except OSError:
        return t("cli.status.pidStale", pid=pid, path=path)
    return t("cli.status.pidDetached", pid=pid, path=path)


__all__ = ["status"]
