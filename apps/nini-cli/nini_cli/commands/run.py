"""``nini run <prompt>`` — one turn against the daemon, approvals included."""

from __future__ import annotations

import asyncio
import os
import sys
from typing import Annotated

import typer
from nini_client import NiniClientError, NiniConnectionError, NiniHTTPError

from nini_cli import ui
from nini_cli.cli_util import client_for
from nini_cli.cli_util import config as load_cli_config
from nini_cli.config import Config
from nini_cli.events import EventPrinter
from nini_cli.i18n import t
from nini_cli.permissions import DEFAULT_PROMPT_TIMEOUT, PermissionBroker
from nini_cli.questions import QuestionBroker
from nini_cli.roots import ensure_root_registered
from nini_cli.service_boot import ensure_service_or_exit, start_hint
from nini_cli.turn import run_turn, with_interrupt_guard

EXIT_OK = 0
EXIT_CONNECTION = 1
EXIT_UNKNOWN_SESSION = 3
EXIT_REFUSED = 4
EXIT_INTERRUPTED = 130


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
    yes: Annotated[
        bool,
        typer.Option("--yes", "-y", help="Approve every tool call without asking (use with care)."),
    ] = False,
    no_input: Annotated[
        bool,
        typer.Option("--no-input", help="Never prompt; deny any tool call that needs approval."),
    ] = False,
    permission_timeout: Annotated[
        float,
        typer.Option(
            "--permission-timeout",
            help="Seconds to wait for a y/N/a answer before denying (0 = wait forever).",
        ),
    ] = DEFAULT_PROMPT_TIMEOUT,
    no_auto_start: Annotated[
        bool,
        typer.Option("--no-auto-start", help="Do not start nini-service automatically."),
    ] = False,
) -> None:
    """Send one prompt and stream the reply.

    Tool calls that need approval are asked on the terminal; when there is no
    terminal (``--json``, ``--no-input``, piped stdin) they are denied so the
    turn always finishes. Exit codes: 0 done, 1 connection/turn error,
    3 unknown session, 4 you refused a permission, 130 interrupted.
    """
    if yes and no_input:
        ui.error("--yes and --no-input contradict each other")
        raise typer.Exit(2)

    cfg = load_cli_config()
    ensure_service_or_exit("nini run", no_auto_start=no_auto_start, config=cfg)
    try:
        code = asyncio.run(
            _run(
                cfg,
                prompt,
                session,
                model,
                json_output,
                timeout,
                yes=yes,
                no_input=no_input,
                permission_timeout=permission_timeout,
            )
        )
    except NiniConnectionError as exc:
        ui.unreachable(cfg.service_url, exc)
        ui.hint(start_hint())
        raise typer.Exit(EXIT_CONNECTION) from exc
    except NiniHTTPError as exc:
        if getattr(exc, "code", None) == "root_not_allowed":
            # R4.2: prefer the daemon's hint (one line, same wording everywhere).
            ui.error(t("cli.rootNotAllowed", path=getattr(exc, "path", None) or os.getcwd()))
            ui.hint(getattr(exc, "hint", None) or t("cli.rootNotAllowedHint"))
        else:
            ui.error(f"service rejected the request: {exc}")
        raise typer.Exit(EXIT_CONNECTION) from exc
    except NiniClientError as exc:
        ui.error(f"run failed: {exc}")
        raise typer.Exit(EXIT_CONNECTION) from exc
    raise typer.Exit(code)


async def _run(
    cfg: Config,
    prompt: str,
    session_id: str | None,
    model: str | None,
    json_output: bool,
    timeout: float,
    *,
    yes: bool = False,
    no_input: bool = False,
    permission_timeout: float = DEFAULT_PROMPT_TIMEOUT,
) -> int:
    interactive = _stdin_is_tty() and not json_output and not no_input
    printer = EventPrinter(mode="json" if json_output else "live", theme=cfg.theme)

    async with client_for(cfg) as client:
        target = model or cfg.default_model
        # R1: `cwd=os.getcwd()` is only allowed inside workspace ∪ registered
        # roots, so register this shell's project root first (best effort: a
        # pre-R1 daemon 404s and the session is created exactly like before).
        _, register_error = await ensure_root_registered(client)
        if register_error:
            ui.note(t("cli.registerFailed", detail=register_error))
        try:
            if session_id:
                session = await client.get_session(session_id)
            else:
                session = await client.create_session(
                    title=_title(prompt), model=target, cwd=os.getcwd()
                )
        except NiniHTTPError as exc:
            if exc.status_code == 404 and session_id:
                ui.error(f"unknown session {session_id}")
                return EXIT_UNKNOWN_SESSION
            raise
        sid = str(session.get("id") or "")

        if not json_output:
            label = session.get("model") or target or t("cli.run.defaultModel")
            ui.line(f"→ {sid} · {label}", style="dim")

        broker = PermissionBroker(
            interactive=interactive,
            allow_all=yes,
            timeout=permission_timeout,
            notice=printer.notice,
        )
        # §40: a decision card is answered on the same stdin. Non-interactive
        # (`--json`, piped stdin, `--yes`, CI) answers `no_channel` at once —
        # the default notice is stderr, so `--json` stdout stays parseable.
        questions = QuestionBroker(interactive=interactive, allow_all=yes)
        guarded = with_interrupt_guard(
            lambda: run_turn(
                client,
                sid,
                prompt,
                printer,
                permissions=broker,
                questions=questions,
                timeout=timeout,
            )
        )
        result = await guarded()
        printer.finish()
        printer.summary(result, sid)

    if result.status == "error":
        ui.error(result.error or "turn failed")
        return EXIT_CONNECTION
    if result.status == "interrupted":
        return EXIT_INTERRUPTED
    if result.refusals:
        if not json_output:
            ui.warn("permission refused — the tool call did not run")
        return EXIT_REFUSED
    return EXIT_OK


def _stdin_is_tty() -> bool:
    try:
        return bool(sys.stdin.isatty())
    except (AttributeError, ValueError):
        return False


def _title(prompt: str) -> str:
    cleaned = " ".join(prompt.split())
    return cleaned[:60] or "New session"


__all__ = ["run"]
