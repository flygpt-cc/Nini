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
        text = f"  已处理 {sessions} 个会话"
        if messages is not None:
            text += f" · {messages} 条消息"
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
        typer.Option("--dry-run", help="只扫描并打印将导入的数量、跳过的 MCP 和需手动配置的模型。"),
    ] = False,
    since: Annotated[
        str | None,
        typer.Option("--since", metavar="YYYY-MM-DD", help="只导入该日期之后创建的会话。"),
    ] = None,
    session: Annotated[
        list[str],
        typer.Option("--session", "-s", help="只导入指定会话 id；可重复。"),
    ] = [],  # noqa: B006 - typer needs a literal default
    no_config: Annotated[
        bool,
        typer.Option("--no-config", help="只导会话，不改动 MCP 连接器与默认模型。"),
    ] = False,
    json_output: Annotated[
        bool, typer.Option("--json", help="输出结构化 JSON 报告（进度改走 stderr）。")
    ] = False,
    no_auto_start: Annotated[
        bool,
        typer.Option("--no-auto-start", help="不自动启动 nini-service。"),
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
        elif report.dry_run:
            _render_scan(report)
        else:
            _render_report(report)

    try:
        if dry_run:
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
    ui.error(f"cannot reach {cfg.service_url}: {exc}")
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
        ui.error(f"--since expects YYYY-MM-DD, got {value!r}")
        raise typer.Exit(2) from exc
    return parsed.isoformat()


def _emit_json(report: import_api.Report) -> None:
    ui.write(json.dumps(report.to_json(), ensure_ascii=False, indent=2) + "\n")


def _render_scan(report: import_api.Report) -> None:
    rows = [
        ["会话", str(report.sessions_imported)],
        ["消息", str(report.messages_imported)],
        ["part", str(report.parts_imported)],
        ["已存在（将更新）", str(report.sessions_updated)],
    ]
    if report.sessions_scanned is not None and report.sessions_scanned != report.sessions_imported:
        rows.append(["扫描到的会话（含已导入）", str(report.sessions_scanned)])
    ui.table(["项目", "数量"], rows, title="扫描结果（dry run，未写库）")

    if report.sessions:
        preview = report.sessions[:10]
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
        if len(report.sessions) > len(preview):
            rest = len(report.sessions) - len(preview)
            ui.line(f"… 另有 {rest} 个会话（完整列表见 --json）", style="dim")

    _render_config(report, dry_run=True)
    _render_skipped(report)
    ui.line(f"scan elapsed {ui.fmt_duration(report.elapsed_ms / 1000)}", style="dim")
    ui.line("dry run：没有写入任何数据；去掉 --dry-run 才会真正导入。", style="dim")


def _render_report(report: import_api.Report) -> None:
    rows = [
        ["新增会话", str(report.sessions_imported)],
        ["更新会话", str(report.sessions_updated)],
        ["新增消息", str(report.messages_imported)],
        ["新增 part", str(report.parts_imported)],
        ["跳过会话", str(len(report.skipped))],
        ["耗时", ui.fmt_duration(report.elapsed_ms / 1000)],
    ]
    ui.table(["项目", "数量"], rows, title="导入报告")
    if report.sessions_imported == 0 and not report.skipped:
        ui.line("没有新增：上次导入的内容已经在库里（幂等）。", style="dim")
    _render_config(report, dry_run=False)
    _render_skipped(report)
    ui.ok(
        f"import complete: +{report.sessions_imported} sessions, "
        f"~{report.sessions_updated} updated, +{report.messages_imported} messages, "
        f"+{report.parts_imported} parts in {ui.fmt_duration(report.elapsed_ms / 1000)}"
    )


def _render_config(report: import_api.Report, *, dry_run: bool) -> None:
    verb = "将导入" if dry_run else "已导入"
    if report.mcp_imported:
        ui.line(f"{verb} MCP 连接器: {', '.join(report.mcp_imported)}")
    if report.mcp_skipped:
        ui.warn(
            "跳过的 MCP 连接器（Nini V1 只支持 stdio，需手动配置）: "
            + ", ".join(report.mcp_skipped)
        )
    if report.model:
        ui.line(f"默认模型建议: {report.model}")
        ui.line(
            "  模型 key 不会从 auth.json 迁移，请在 ~/.nini/config.toml 或环境变量里自行配置。",
            style="dim",
        )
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
        title="跳过的会话",
    )
    if len(report.skipped) > 20:
        ui.line(f"… 另有 {len(report.skipped) - 20} 条（--json 看全部）", style="dim")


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
