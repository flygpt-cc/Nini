"""``nini ls`` and ``nini new`` — session list and creation."""

from __future__ import annotations

import asyncio
import os
from typing import Annotated

import typer
from nini_client import NiniClient, NiniClientError, NiniConnectionError

from nini_cli import ui
from nini_cli.cli_util import client_for
from nini_cli.cli_util import config as load_cli_config
from nini_cli.config import Config
from nini_cli.i18n import t
from nini_cli.roots import ensure_root_registered
from nini_cli.service_boot import ensure_service_or_exit, start_hint


def ls(
    limit: Annotated[
        int, typer.Option("--limit", "-n", min=1, max=500, help="Max sessions to list.")
    ] = 20,
    no_auto_start: Annotated[
        bool,
        typer.Option("--no-auto-start", help="Do not start nini-service automatically."),
    ] = False,
) -> None:
    """List sessions (short id, title, status, message count, updated)."""
    cfg = load_cli_config()
    ensure_service_or_exit("nini ls", no_auto_start=no_auto_start, config=cfg)
    try:
        asyncio.run(render_session_list(cfg, limit))
    except NiniConnectionError as exc:
        ui.unreachable(cfg.service_url, exc)
        ui.hint(start_hint())
        raise typer.Exit(1) from exc
    except NiniClientError as exc:
        ui.error(f"failed to list sessions: {exc}")
        raise typer.Exit(1) from exc


async def render_session_list(cfg: Config, limit: int = 20) -> None:
    async with client_for(cfg) as client:
        sessions = await client.list_sessions(limit=limit)
        if not sessions:
            ui.line(t("cli.sessions.empty"))
            return
        counts = await asyncio.gather(
            *(_message_count(client, session.get("id") or "") for session in sessions),
            return_exceptions=True,
        )

    rows = []
    for session, count in zip(sessions, counts, strict=True):
        rows.append(
            [
                ui.short_id(session.get("id")),
                _ellipsis(session.get("title") or t("tui.newSession"), 40),
                ui.status_cell(session.get("status")),
                str(count if not isinstance(count, BaseException) else "?"),
                ui.fmt_ts(session.get("updated_at") or session.get("created_at")),
            ]
        )
    ui.table(["ID", "TITLE", "STATUS", "MSGS", "UPDATED"], rows)


async def _message_count(client: NiniClient, session_id: str) -> int:
    if not session_id:
        return 0
    return len(await client.list_messages(session_id, limit=1000))


def new(
    title: Annotated[str | None, typer.Argument(help="Session title.")] = None,
    model: Annotated[
        str | None, typer.Option("--model", "-m", help="Model for the session.")
    ] = None,
    cwd: Annotated[
        str | None, typer.Option("--cwd", help="Working directory for the session.")
    ] = None,
    no_auto_start: Annotated[
        bool,
        typer.Option("--no-auto-start", help="Do not start nini-service automatically."),
    ] = False,
) -> None:
    """Create a session and print its id."""
    cfg = load_cli_config()
    ensure_service_or_exit("nini new", no_auto_start=no_auto_start, config=cfg)
    try:
        session = asyncio.run(create_session(cfg, title=title, model=model, cwd=cwd))
    except NiniConnectionError as exc:
        ui.unreachable(cfg.service_url, exc)
        ui.hint(start_hint())
        raise typer.Exit(1) from exc
    except NiniClientError as exc:
        ui.error(f"failed to create session: {exc}")
        raise typer.Exit(1) from exc
    ui.line(session.get("id") or "")


async def create_session(
    cfg: Config,
    *,
    title: str | None = None,
    model: str | None = None,
    cwd: str | None = None,
) -> dict:
    """Create a session; the cwd defaults to the shell's current directory.

    The project row and the session's ``cwd`` come from the launch directory, so
    the shared host stores the same mapping regardless of which shell asked.
    """
    async with client_for(cfg) as client:
        # R1: the session's cwd must be inside workspace ∪ registered roots.
        _, error = await ensure_root_registered(client, cwd or os.getcwd())
        if error:
            ui.note(t("cli.registerFailed", detail=error))
        return await client.create_session(
            title=title,
            model=model or cfg.default_model,
            cwd=cwd or os.getcwd(),
        )


def _ellipsis(value: str, width: int) -> str:
    value = " ".join(value.split())
    return value if len(value) <= width else value[: width - 1] + "…"


__all__ = ["create_session", "ls", "new", "render_session_list"]
