"""``nini status`` — health, info, token state and the local pid file in one view.

The three probes (``/health``, ``/api/info`` + the newest ``last_seq``, and
``/api/relay/status``) are independent, so they run **concurrently** with a
:data:`PROBE_TIMEOUT` cap each: a local daemon answers all three in one round
trip, and an unreachable one costs the cap once instead of the sum of three
30 s timeouts. Probe order in the output is unchanged — only the waiting is
parallel.
"""

from __future__ import annotations

import asyncio
import os
import stat
from pathlib import Path
from typing import Any

import typer
from nini_client import NiniClientError, NiniConnectionError, NiniHTTPError
from nini_protocol import PROTOCOL_VERSION

from nini_cli import relay_api, ui
from nini_cli.cli_util import client_for
from nini_cli.cli_util import config as load_cli_config
from nini_cli.config import Config
from nini_cli.i18n import describe_active, t

#: Wall-clock ceiling for one probe. A daemon on loopback answers in single-digit
#: milliseconds; anything this slow is down, hung, or across a dead link.
PROBE_TIMEOUT = 1.5


class ProbeTimeout(NiniConnectionError):
    """One probe missed :data:`PROBE_TIMEOUT` (so ``status`` never hangs)."""


async def _probe(awaitable: Any, timeout: float = PROBE_TIMEOUT) -> Any:
    """Await one probe, turning a missed deadline into :class:`ProbeTimeout`."""

    try:
        return await asyncio.wait_for(awaitable, timeout)
    except TimeoutError as exc:
        raise ProbeTimeout(t("cli.status.probeTimeout", seconds=f"{timeout:g}")) from exc


def status() -> None:
    """Show daemon status (health + /api/info)."""
    cfg = load_cli_config()
    _resolve_project(cfg)
    stopped = _stopped_record(cfg)
    if stopped is not None:
        # `nini serve --detach` recorded this daemon, but its pid is gone: report
        # the stopped state instead of dialing a (possibly unrelated) default and
        # blaming the token. `service.json` stays the source of truth here.
        ui.error(t("cli.status.stoppedRecord", url=stopped))
        ui.hint(t("cli.hint.startService"))
        raise typer.Exit(1)
    try:
        code = asyncio.run(_status(cfg))
    except NiniConnectionError as exc:
        ui.unreachable(cfg.service_url, exc)
        raise typer.Exit(1) from exc
    raise typer.Exit(code)


async def _status(cfg: Config) -> int:
    async with client_for(cfg, timeout=PROBE_TIMEOUT) as client:
        health, info_result, relay_status = await asyncio.gather(
            _probe(client.health()),
            _probe(_info_and_seq(client)),
            _probe(relay_api.get_status(cfg)),
            return_exceptions=True,
        )

    if isinstance(health, BaseException):
        if isinstance(health, NiniConnectionError):
            ui.unreachable(cfg.service_url, health)
            ui.hint(t("cli.hint.startService"))
            return 1
        raise health

    if isinstance(info_result, BaseException):
        # A timeout / transport failure on `/api/info` is displayed like any
        # other auth failure: one `✗` row, exit code 1, no traceback.
        info, info_error, last_seq = {}, info_result, None
    else:
        info, info_error, last_seq = info_result

    if isinstance(relay_status, BaseException):
        # The relay line never affects the exit code (v1.2 §14).
        relay_status = None

    # Where the daemon's data would live: the same resolution `nini serve` uses.
    home = _workspace_home()
    pairs: list[tuple[str, str]] = [
        ("service", f"{health.get('name') or 'nini-service'} {health.get('version') or '?'}"),
        ("endpoint", cfg.service_url),
        ("home", str(home)),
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
                ("db", _db_cell(info, home)),
            ]
        )
        truncated = _context_cell(info)
        if truncated:
            pairs.append(("context", truncated))
        turn_cell = _turn_cell(info)
        if turn_cell:
            pairs.append(("turn", turn_cell))
    nested = _nested_home_cell(home)
    if nested:
        pairs.append(("warning", nested))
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


async def _info_and_seq(client: Any) -> tuple[dict, Exception | None, int | None]:
    """``/api/info`` plus the newest session's ``last_seq``, chained.

    Kept as one probe: ``last_seq`` is display-only and only meaningful once
    ``/api/info`` answered (the previous serial code also skipped it when auth
    failed), so it shares this probe's deadline instead of costing another.
    """

    try:
        info = await client.info()
    except NiniClientError as exc:
        return {}, exc, None
    return info, None, await _last_seq(client, info)


async def _last_seq(client: Any, info: dict) -> int | None:
    if not info:
        return None
    try:
        sessions = await client.list_sessions(limit=1)
        if sessions and sessions[0].get("id"):
            snapshot = await client.snapshot(sessions[0]["id"])
            if isinstance(snapshot.get("last_seq"), int):
                return int(snapshot["last_seq"])
    except Exception:  # noqa: BLE001 - display-only cell: any failure renders "—"
        return None
    return None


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
    ``turn_budget_seconds`` / ``turn_budget_tokens`` / ``auto_continue_on_budget``),
    falling back to the nested ``turn`` object for a service that only ships that
    shape. ``None`` when the live runtime does not implement §34 (stub / adapter).
    """
    nested = info.get("turn") if isinstance(info.get("turn"), dict) else {}
    steps = info.get("max_iterations", nested.get("steps"))
    continues = info.get("max_auto_continues", nested.get("max_auto_continues"))
    seconds = info.get("turn_budget_seconds", nested.get("budget_seconds"))
    tokens = info.get("turn_budget_tokens", nested.get("budget_tokens"))
    auto_continue = info.get("auto_continue_on_budget", nested.get("auto_continue_on_budget"))
    total_seconds = info.get("turn_total_seconds", nested.get("total_seconds"))
    total_tokens = info.get("turn_total_tokens", nested.get("total_tokens"))
    if (
        steps is None
        and continues is None
        and seconds is None
        and tokens is None
        and auto_continue is None
        and total_seconds is None
        and total_tokens is None
    ):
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
    if isinstance(total_tokens, int):
        parts.append(t("cli.status.turnTotalTokens", tokens=f"{total_tokens:,}"))
    if isinstance(total_seconds, (int, float)):
        minutes = int(round(float(total_seconds) / 60)) or 1
        parts.append(t("cli.status.turnTotalSeconds", minutes=minutes))
    if isinstance(auto_continue, bool):
        parts.append(
            t(
                "cli.status.turnAutoContinue",
                state=t("cli.status.on" if auto_continue else "cli.status.off"),
            )
        )
    return " · ".join(parts)


def _resolve_project(cfg: Config) -> None:
    """Point the display at the project's daemon (never starts one)."""
    from nini_cli.service_boot import service_url_for

    cfg.service_url = service_url_for(cfg)


def _stopped_record(cfg: Config) -> str | None:
    """The address of a recorded daemon whose pid has exited, else ``None``.

    Only for the single-host, non-explicit path: an explicit URL or a project
    daemon owns the answer itself. A live record returns ``None`` so the normal
    probe runs against it; a *stale* record is reported as "stopped" rather than
    leaving `status` to dial the 4096 default and mis-read another daemon's 401.
    """
    if cfg.service_url_explicit:
        return None
    from nini_cli import projects
    from nini_cli.config import (
        read_service_record,
        service_address_from_record,
        service_url_from_state,
    )

    if projects.project_mode(cfg):
        return None
    address = service_address_from_record(read_service_record())
    if address is None or service_url_from_state() is not None:
        return None
    host, port = address
    return f"http://{host}:{port}"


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


def _db_cell(info: dict, home: Path) -> str:
    """``db`` row: path plus how many sessions it holds (``missing`` when unreadable).

    The count is what makes "0 sessions" visible instead of a path that merely
    looks right — the failure mode of a silently created empty database.
    """
    from nini_cli.projects import db_sessions

    explicit = info.get("db_path") or info.get("db")
    if isinstance(explicit, str) and explicit:
        candidate = Path(explicit)
        count = db_sessions(candidate)
        if count is None:
            return explicit  # the daemon named it: show it verbatim, no guess
        return f"{explicit} ({t('cli.status.dbSessions', count=count)})"
    candidate = home / "nini.db"
    count = db_sessions(candidate)
    if count is None:
        return f"{candidate} (default, missing)"
    return f"{candidate} ({t('cli.status.dbSessions', count=count)})"


def _nested_home_cell(home: Path) -> str | None:
    """One warning row when ``home`` is an empty outer home over a data home."""
    from nini_cli.projects import nested_home_conflict

    conflict = nested_home_conflict(home)
    if conflict is None:
        return None
    nested = ", ".join(
        t("cli.status.nestedDb", path=path, count=count) for path, count in conflict.nested
    )
    return f"[yellow]{t('cli.status.nestedHome', nested=nested)}[/yellow]"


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
