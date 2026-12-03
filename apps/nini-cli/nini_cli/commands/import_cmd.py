"""``nini import opencode`` — bring opencode history + config into Nini.

Everything here is a thin client of ``POST /api/import/opencode`` (see
``docs/IMPORT_OPENCODE.md``): the CLI never opens ``opencode.db`` itself, so the
mapping between the two schemas exists exactly once, in ``nini-service``.

``--dry-run`` is just the same request with ``dry_run: true`` — the service
scans and reports what it *would* write, including the remote MCP connectors it
cannot carry (Nini V1 only speaks stdio) and the model whose API key is never
copied (``auth.json`` stays untouched).
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from datetime import date
from typing import Annotated, Any, TextIO

import httpx
import typer

from nini_cli import import_api, ui
from nini_cli.cli_util import config as load_cli_config
from nini_cli.config import Config
from nini_cli.i18n import t
from nini_cli.service_boot import ensure_service_or_exit, start_hint

APP_NAME = "import"
OPENCODE = "opencode"

#: One refreshed line every 2 s in a terminal, one appended line every 5 s when
#: piped (a pipe keeps every line, so a 2 s cadence would just be noise).
PROGRESS_INTERVAL_TTY = 2.0
PROGRESS_INTERVAL_PIPE = 5.0
#: QA / test knob: a shorter interval keeps the progress path fast to exercise.
PROGRESS_INTERVAL_ENV = "NINI_IMPORT_PROGRESS_INTERVAL"

app = typer.Typer(
    help="Import history and config from other agents (opencode).",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)


def progress_interval() -> float:
    """2 s on a TTY, 5 s otherwise; ``NINI_IMPORT_PROGRESS_INTERVAL`` overrides."""
    override = os.environ.get(PROGRESS_INTERVAL_ENV)
    if override:
        try:
            value = float(override)
        except ValueError:
            value = 0.0
        if value > 0:
            return value
    return PROGRESS_INTERVAL_TTY if ui.stdout_is_tty() else PROGRESS_INTERVAL_PIPE


class ProgressLine:
    """Turn each status snapshot into one short "已处理 …" line.

    On a terminal the line is rewritten in place (``\\r``) so a long import does
    not scroll; with a pipe every tick is appended, which is what a log wants.
    """

    def __init__(self, stream: TextIO | None = None, *, rewrite: bool | None = None) -> None:
        self.stream = stream or sys.stdout
        self.rewrite = ui.stdout_is_tty() if rewrite is None else rewrite
        self.ticks = 0

    def __call__(self, payload: dict[str, Any]) -> None:
        sessions, messages = counts_of(payload)
        self.ticks += 1
        if messages is None:
            text = "  " + t("import.progress.sessions", sessions=sessions)
        else:
            text = "  " + t("import.progress", sessions=sessions, messages=messages)
        if self.rewrite:
            pad = max(self._width - len(text), 0)
            self.stream.write("\r" + text + " " * pad)
            self._width = len(text)
        else:
            self.stream.write(text + "\n")
        self.stream.flush()

    _width = 0

    def finish(self) -> None:
        if self.rewrite and self.ticks:
            self.stream.write("\n")
            self.stream.flush()


def counts_of(payload: dict[str, Any]) -> tuple[int, int | None]:
    """``{counts:{sessions,messages}}`` (or flat keys) → ``(sessions, messages)``."""
    counts = payload.get("counts")
    source: dict[str, Any] = counts if isinstance(counts, dict) else payload
    sessions = _number(source, "sessions", "processed_sessions", "sessions_processed") or 0
    messages = _number(source, "messages", "processed_messages", "messages_processed")
    return sessions, messages


def _number(payload: dict[str, Any], *keys: str) -> int | None:
    for key in keys:
        value = payload.get(key)
        if isinstance(value, bool):
            continue
        if isinstance(value, int):
            return value
        if isinstance(value, str) and value.strip().isdigit():
            return int(value.strip())
    return None


@app.command(OPENCODE)
def opencode(
    dry_run: Annotated[
        bool,
        typer.Option("--dry-run", help=t("cli.import.optDryRun")),
    ] = False,
    since: Annotated[
        str | None,
        typer.Option("--since", metavar="YYYY-MM-DD", help=t("cli.import.optSince")),
    ] = None,
    session: Annotated[
        list[str],
        typer.Option("--session", "-s", help=t("cli.import.optSession")),
    ] = [],  # noqa: B006 - typer needs a literal default
    no_config: Annotated[
        bool,
        typer.Option("--no-config", help=t("cli.import.optNoConfig")),
    ] = False,
    relink: Annotated[
        bool,
        typer.Option("--relink", help=t("cli.import.optRelink")),
    ] = False,
    json_output: Annotated[
        bool, typer.Option("--json", help=t("cli.import.optJson"))
    ] = False,
    no_auto_start: Annotated[
        bool,
        typer.Option("--no-auto-start", help=t("cli.autoStartOff")),
    ] = False,
) -> None:
    """Import opencode sessions (and optionally MCP / model config) into Nini.

    Idempotent: running it twice imports nothing twice — the second run reports
    "0 新增" and only counts updates.
    """
    cfg = load_cli_config()
    since_value = _validate_since(since)
    session_ids = [item.strip() for item in session if item.strip()]
    ensure_service_or_exit("nini import opencode", no_auto_start=no_auto_start, config=cfg)

    def _report(report: import_api.Report) -> None:
        if json_output:
            _emit_json(report)
        elif report.relink:
            _render_relink(report)
        elif report.dry_run:
            _render_scan(report)
        else:
            _render_report(report)

    try:
        if dry_run and not relink:
            report = asyncio.run(
                import_api.scan(
                    cfg,
                    since=since_value,
                    session_ids=session_ids,
                    include_config=not no_config,
                )
            )
            _report(report)
            return

        progress = ProgressLine(
            sys.stderr if json_output else sys.stdout, rewrite=False if json_output else None
        )
        try:
            report = import_api.import_with_progress(
                cfg,
                relink=relink,
                since=since_value,
                session_ids=session_ids,
                include_config=not no_config,
                sink=progress,
                interval=progress_interval(),
            )
        finally:
            progress.finish()
        _report(report)
    except (import_api.ImportError, httpx.HTTPError) as exc:
        _exit(cfg, exc)


# ------------------------------------------------------------------- helpers


def _exit(cfg: Config, exc: Exception) -> None:
    if isinstance(exc, import_api.ImportUnsupported):
        ui.error(str(exc))
        raise typer.Exit(exc.exit_code) from exc
    if isinstance(exc, import_api.ImportError):
        ui.error(str(exc))
        raise typer.Exit(exc.exit_code) from exc
    ui.unreachable(cfg.service_url, exc)
    ui.hint(start_hint())
    raise typer.Exit(1)


def _validate_since(value: str | None) -> str | None:
    """``--since`` is documented as ``YYYY-MM-DD``; reject anything else up front."""
    if value is None:
        return None
    text = value.strip()
    try:
        parsed = date.fromisoformat(text)
    except ValueError as exc:
        ui.error(t("cli.import.badDate", value=value))
        raise typer.Exit(2) from exc
    return parsed.isoformat()


def _emit_json(report: import_api.Report) -> None:
    ui.write(json.dumps(report.to_json(), ensure_ascii=False, indent=2) + "\n")


def _render_scan(report: import_api.Report) -> None:
    rows = [
        [t("cli.import.sessions"), str(report.sessions_imported)],
        [t("cli.import.messages"), str(report.messages_imported)],
        ["part", str(report.parts_imported)],
        [t("cli.import.existsUpdate"), str(report.sessions_updated)],
    ]
    if report.sessions_scanned is not None and report.sessions_scanned != report.sessions_imported:
        rows.append([t("cli.import.rundown"), str(report.sessions_scanned)])
    if report.sessions_root or report.sessions_subagent:
        rows.append(
            [
                t("cli.import.breakdown"),
                t(
                    "cli.import.breakdownValue",
                    subagents=report.sessions_subagent,
                    roots=report.sessions_root,
                ),
            ]
        )
    if report.orphaned_parents:
        rows.append([t("cli.import.orphaned"), str(report.orphaned_parents)])
    ui.table(
        [t("cli.import.item"), t("cli.import.count")],
        rows,
        title=t("cli.import.scanTitle"),
    )

    if report.sessions:
        roots = [row for row in report.sessions if (row.kind or "root") != "subagent"]
        preview = roots[:10]
        ui.table(
            ["SESSION", "TITLE", "PATH", "UPDATED"],
            [
                [
                    ui.short_id(row.id, 20),
                    _ellipsis(row.title or "(no title)", 48),
                    _ellipsis(_short_path(row.directory), 44),
                    ui.fmt_ts(row.created_at),
                ]
                for row in preview
            ],
        )
        if len(roots) > len(preview):
            rest = len(roots) - len(preview)
            ui.line(t("cli.import.moreSessions", n=rest), style="dim")

    _render_config(report, dry_run=True)
    _render_skipped(report)
    ui.line(t("cli.import.scanElapsed", elapsed=ui.fmt_duration(report.elapsed_ms / 1000)),
            style="dim")
    ui.line(t("cli.import.dryRunNote"), style="dim")


def _render_report(report: import_api.Report) -> None:
    rows = [
        [t("cli.import.newSessions"), str(report.sessions_imported)],
        [t("cli.import.updatedSessions"), str(report.sessions_updated)],
        [t("cli.import.newMessages"), str(report.messages_imported)],
        [t("cli.import.newParts"), str(report.parts_imported)],
        [t("cli.import.skippedSessions"), str(len(report.skipped))],
        [t("cli.import.elapsed"), ui.fmt_duration(report.elapsed_ms / 1000)],
    ]
    if report.sessions_root or report.sessions_subagent:
        rows.insert(
            2,
            [
                t("cli.import.breakdown"),
                t(
                    "cli.import.breakdownValue",
                    subagents=report.sessions_subagent,
                    roots=report.sessions_root,
                ),
            ],
        )
    ui.table(
        [t("cli.import.item"), t("cli.import.count")],
        rows,
        title=t("import.done.title"),
    )
    if report.sessions_imported == 0 and not report.skipped:
        ui.line(t("cli.import.noNew"), style="dim")
    _render_config(report, dry_run=False)
    _render_skipped(report)
    ui.ok(
        t(
            "cli.import.complete",
            sessions=report.sessions_imported,
            updated=report.sessions_updated,
            messages=report.messages_imported,
            parts=report.parts_imported,
            elapsed=ui.fmt_duration(report.elapsed_ms / 1000),
        )
    )


def _render_relink(report: import_api.Report) -> None:
    rows = [
        [t("cli.import.relinkScanned"), str(report.matched + report.unmatched)],
        [t("cli.import.relinkBackfilled"), str(report.relinked)],
        [t("cli.import.relinkRoots"), str(report.roots)],
        [t("cli.import.relinkUnmatched"), str(report.unmatched)],
        [t("cli.import.relinkUnchanged"), str(report.matched - report.relinked)],
        [t("cli.import.elapsed"), ui.fmt_duration(report.elapsed_ms / 1000)],
    ]
    if report.orphaned_parents:
        rows.append([t("cli.import.orphaned"), str(report.orphaned_parents)])
    ui.table(
        [t("cli.import.item"), t("cli.import.count")],
        rows,
        title=t("cli.import.relinkTitle"),
    )
    ui.ok(
        t(
            "cli.import.relinkComplete",
            scanned=report.matched + report.unmatched,
            relinked=report.relinked,
            roots=report.roots,
            unmatched=report.unmatched,
        )
    )


def _render_config(report: import_api.Report, *, dry_run: bool) -> None:
    verb = t("cli.import.mcpVerbDry") if dry_run else t("cli.import.mcpVerbDone")
    if report.mcp_imported:
        ui.line(t("cli.import.mcpImported", verb=verb, names=", ".join(report.mcp_imported)))
    if report.mcp_skipped:
        ui.warn(t("cli.import.mcpSkipped", names=", ".join(report.mcp_skipped)))
    if report.model:
        ui.line(t("cli.import.modelSuggestion", model=report.model))
        ui.line("  " + t("cli.import.keyNotice"), style="dim")
    for warning in report.warnings:
        ui.warn(warning)


def _render_skipped(report: import_api.Report) -> None:
    if not report.skipped:
        return
    ui.table(
        ["SKIPPED SESSION", "REASON"],
        [
            [
                ui.short_id(str(item.get("session_id") or item.get("id")), 24),
                _ellipsis(str(item.get("reason") or "skipped"), 60),
            ]
            for item in report.skipped[:20]
        ],
        title=t("cli.import.skippedTitle"),
    )
    if len(report.skipped) > 20:
        ui.line(t("cli.import.moreSkipped", n=len(report.skipped) - 20), style="dim")


def _ellipsis(value: str, width: int) -> str:
    text = " ".join(value.split())
    return text if len(text) <= width else text[: width - 1] + "…"


def _short_path(value: str) -> str:
    """``/Users/example/some/very/long/path`` → ``~/…/very/long/path`` (§6 privacy)."""
    if not value:
        return "-"
    home = str(os.path.expanduser("~"))
    shown = value.replace(home, "~", 1) if value.startswith(home) else value
    parts = shown.split("/")
    if len(parts) > 5:
        return "/".join([parts[0], "…", *parts[-3:]])
    return shown


__all__ = ["ProgressLine", "app", "counts_of", "progress_interval"]
