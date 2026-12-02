"""``nini run <prompt>`` — one non-interactive turn against the daemon."""

from __future__ import annotations

import asyncio
import sys
from typing import Annotated

import typer
from nini_client import NiniClientError, NiniConnectionError, NiniHTTPError

from nini_cli import ui
from nini_cli.cli_util import client_for
from nini_cli.cli_util import config as load_cli_config
from nini_cli.config import Config
from nini_cli.events import EventPrinter
from nini_cli.turn import ask_permission, denied_by_default, run_turn, with_interrupt_guard


def run(
    prompt: Annotated[str, typer.Argument(help="Prompt text to send.")],
    session: Annotated[
        str | None, typer.Option("--session", "-s", help="Reuse an existing session id.")
    ] = None,
    model: Annotated[
        str | None, typer.Option("--model", "-m", help="Model for a session created here.")
    ] = None,
    json_output: Annotated[
        bool, typer.Option("--json", help="Emit the event stream as NDJSON.")
    ] = False,
    timeout: Annotated[
        float,
        typer.Option(
            "--timeout", help="Abort if no event arrives for N seconds (0 = wait forever)."
        ),
    ] = 0.0,
) -> None:
    """Send one prompt and stream the reply (permissions are asked on a TTY)."""
    cfg = load_cli_config()
    try:
        code = asyncio.run(_run(cfg, prompt, session, model, json_output, timeout))
    except NiniConnectionError as exc:
        ui.error(f"cannot reach {cfg.service_url}: {exc}")
        raise typer.Exit(1) from exc
    except NiniHTTPError as exc:
        ui.error(f"service rejected the request: {exc}")
        raise typer.Exit(1) from exc
    except NiniClientError as exc:
        ui.error(f"run failed: {exc}")
        raise typer.Exit(1) from exc
    raise typer.Exit(code)


async def _run(
    cfg: Config,
    prompt: str,
    session_id: str | None,
    model: str | None,
    json_output: bool,
    timeout: float,
) -> int:
    interactive = _stdin_is_tty() and not json_output
    printer = EventPrinter(mode="json" if json_output else "live", theme=cfg.theme)

    async with client_for(cfg) as client:
        target = model or cfg.default_model
        try:
            if session_id:
                session = await client.get_session(session_id)
            else:
                session = await client.create_session(title=_title(prompt), model=target)
        except NiniHTTPError as exc:
            if exc.status_code == 404 and session_id:
                ui.error(f"unknown session {session_id}")
                return 3
            raise
        sid = str(session.get("id") or "")

        if not json_output:
            label = session.get("model") or target or "default model"
            ui.line(f"→ {sid} · {label}", style="dim")

        on_permission = ask_permission if interactive else denied_by_default
        guarded = with_interrupt_guard(
            lambda: run_turn(
                client, sid, prompt, printer, on_permission=on_permission, timeout=timeout
            )
        )
        result = await guarded()
        printer.finish()
        printer.summary(result, sid)

    if result.status == "error":
        ui.error(result.error or "turn failed")
        return 1
    return 130 if result.status == "interrupted" else 0


def _stdin_is_tty() -> bool:
    try:
        return bool(sys.stdin.isatty())
    except (AttributeError, ValueError):
        return False


def _title(prompt: str) -> str:
    cleaned = " ".join(prompt.split())
    return cleaned[:60] or "New session"


__all__ = ["run"]
