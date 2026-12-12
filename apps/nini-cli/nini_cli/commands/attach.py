"""``nini attach [session]`` — interactive REPL over the event stream."""

from __future__ import annotations

import asyncio
import contextvars
from typing import Annotated, Any

import typer
from nini_client import NiniClientError, NiniConnectionError, NiniHTTPError

from nini_cli import ui
from nini_cli.cli_util import client_for
from nini_cli.cli_util import config as load_cli_config
from nini_cli.commands import sessions as sessions_cmd
from nini_cli.config import Config
from nini_cli.events import EventPrinter
from nini_cli.i18n import t
from nini_cli.permissions import DEFAULT_PROMPT_TIMEOUT, PermissionBroker
from nini_cli.questions import QuestionBroker
from nini_cli.service_boot import ensure_service_or_exit, start_hint
from nini_cli.turn import run_turn, with_interrupt_guard

PROMPT = "nini> "
HELP_LINE = "commands: /new [title]  /ls  /stop  /files [path]  /exit"

_BROKER: contextvars.ContextVar[PermissionBroker | None] = contextvars.ContextVar(
    "nini_attach_permissions", default=None
)
"""One broker for the whole REPL: ``a`` (always) only lives as long as we attach."""

_QUESTIONS: contextvars.ContextVar[QuestionBroker | None] = contextvars.ContextVar(
    "nini_attach_questions", default=None
)
"""Decision cards (§40) for the whole REPL: same lifetime as ``_BROKER``."""


def attach(
    session: Annotated[
        str | None, typer.Argument(help="Session id (defaults to the most recent one).")
    ] = None,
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
    """Attach to a session and chat; Ctrl-C interrupts the turn, /exit leaves."""
    if yes and no_input:
        ui.error("--yes and --no-input contradict each other")
        raise typer.Exit(2)

    cfg = load_cli_config()
    ensure_service_or_exit("nini attach", no_auto_start=no_auto_start, config=cfg)
    try:
        current = asyncio.run(_open(cfg, session))
    except NiniConnectionError as exc:
        ui.unreachable(cfg.service_url, exc)
        ui.hint(start_hint())
        raise typer.Exit(1) from exc
    except NiniHTTPError as exc:
        if exc.status_code == 404 and session:
            ui.error(f"unknown session {session}")
            raise typer.Exit(3) from exc
        ui.error(f"cannot attach: {exc}")
        raise typer.Exit(1) from exc
    except NiniClientError as exc:
        ui.error(f"cannot attach: {exc}")
        raise typer.Exit(1) from exc

    # The REPL is line-driven, so approvals read from the same stdin unless the
    # caller explicitly asked for no input.
    _BROKER.set(
        PermissionBroker(
            interactive=not no_input,
            allow_all=yes,
            timeout=permission_timeout,
        )
    )
    # §40: a question is answered from the same stdin as an approval. Without a
    # TTY (or with --yes) the broker answers `no_channel` immediately and says so
    # on stderr — it never blocks the REPL on input nobody can give.
    _QUESTIONS.set(QuestionBroker(interactive=not no_input, allow_all=yes))
    sid = str(current.get("id") or "")
    _header(current)
    _history(cfg, sid)
    raise typer.Exit(_repl(cfg, sid))


def _header(session: dict[str, Any]) -> None:
    label = session.get("model") or t("cli.run.defaultModel")
    ui.line(
        t(
            "cli.attach.header",
            session=session.get("id"),
            title=session.get("title") or t("tui.newSession"),
            model=label,
        ),
        style="bold",
    )


def _repl(cfg: Config, sid: str) -> int:
    while True:
        try:
            raw = input(PROMPT)
        except EOFError:
            ui.write("\n")
            return 0
        except KeyboardInterrupt:
            ui.write("\n")
            continue
        text = raw.strip()
        if not text:
            continue
        if text.startswith("/"):
            done, sid = _slash(cfg, text, sid)
            if done:
                return 0
            continue
        _turn(cfg, sid, text)
    return 0  # pragma: no cover - loop only exits through return


def _slash(cfg: Config, line: str, sid: str) -> tuple[bool, str]:
    head, _, tail = line.partition(" ")
    command = head.lower()
    argument = tail.strip()

    if command in {"/exit", "/quit"}:
        return True, sid
    if command == "/help":
        ui.line(HELP_LINE)
        return False, sid
    if command == "/new":
        session = _safe(cfg, _create(cfg, argument or None))
        if session:
            sid = str(session.get("id") or sid)
            ui.ok(
                t(
                    "cli.attach.newSession",
                    session=sid,
                    title=session.get("title") or t("tui.newSession"),
                )
            )
        return False, sid
    if command == "/ls":
        _safe(cfg, sessions_cmd.render_session_list(cfg, 20))
        return False, sid
    if command == "/stop":
        if _safe(cfg, _abort(cfg, sid)) is not None:
            ui.line("aborted", style="yellow")
        return False, sid
    if command == "/files":
        _safe(cfg, _print_files(cfg, argument or "."))
        return False, sid
    ui.warn(f"unknown command {command}; {HELP_LINE}")
    return False, sid


def _turn(cfg: Config, sid: str, text: str) -> None:
    printer = EventPrinter(mode="live", theme=cfg.theme)
    broker = _BROKER.get() or PermissionBroker(interactive=True)
    broker.notice = printer.notice  # type: ignore[method-assign]
    questions = _QUESTIONS.get() or QuestionBroker(interactive=True)

    async def go():
        async with client_for(cfg) as client:

            async def turn():
                return await run_turn(
                    client, sid, text, printer, permissions=broker, questions=questions
                )

            return await with_interrupt_guard(turn)()

    try:
        result = asyncio.run(go())
    except KeyboardInterrupt:
        printer.finish()
        ui.line("interrupted", style="yellow")
        return
    except (NiniConnectionError, NiniClientError) as exc:
        printer.finish()
        ui.error(f"turn failed: {exc}")
        return
    printer.finish()
    if result.status == "interrupted":
        ui.line("interrupted", style="yellow")
        return
    if result.status == "error":
        ui.error(result.error or "turn failed")
        return
    if result.refusals:
        ui.warn("permission refused — the tool call did not run")
    printer.summary(result, sid)


# --------------------------------------------------------------------- async bits
async def _open(cfg: Config, session_id: str | None) -> dict[str, Any]:
    async with client_for(cfg) as client:
        if session_id:
            return await client.get_session(session_id)
        sessions = await client.list_sessions(limit=1)
        if sessions:
            return sessions[0]
        return await client.create_session(title="attach")


async def _create(cfg: Config, title: str | None) -> dict[str, Any]:
    async with client_for(cfg) as client:
        return await client.create_session(title=title or "New session")


async def _abort(cfg: Config, session_id: str) -> bool:
    async with client_for(cfg) as client:
        await client.abort(session_id)
    return True


async def _print_files(cfg: Config, path: str) -> None:
    async with client_for(cfg) as client:
        tree = await client.files_tree(path=path, depth=2)
    if isinstance(tree, list):
        entries = tree
    else:
        entries = tree.get("children") or tree.get("entries") or tree.get("items") or []
    if not entries:
        ui.line("(empty)")
        return
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        kind = "d" if entry.get("type") == "dir" else "f"
        ui.line(f"{kind} {entry.get('path') or entry.get('name')}")


def _history(cfg: Config, session_id: str, limit: int = 6) -> None:
    try:
        messages = asyncio.run(_snapshot_messages(cfg, session_id))
    except (NiniConnectionError, NiniClientError):
        return
    for message in messages[-limit:]:
        role = message.get("role")
        parts = message.get("parts") or []
        text = "".join(
            part.get("text") or ""
            for part in parts
            if isinstance(part, dict) and part.get("type") == "text"
        )
        if not text.strip():
            continue
        who = "you" if role == "user" else "nini"
        ui.line(f"{who}: {_ellipsis(text, 160)}", style="dim")


async def _snapshot_messages(cfg: Config, session_id: str) -> list[dict[str, Any]]:
    async with client_for(cfg) as client:
        snapshot = await client.snapshot(session_id)
    return list(snapshot.get("messages") or [])


def _safe(cfg: Config, coroutine) -> Any:
    try:
        return asyncio.run(coroutine)
    except NiniConnectionError as exc:
        ui.unreachable(cfg.service_url, exc)
    except NiniClientError as exc:
        ui.error(str(exc))
    return None


def _ellipsis(value: str, width: int) -> str:
    cleaned = " ".join(value.split())
    return cleaned if len(cleaned) <= width else cleaned[: width - 1] + "…"


__all__ = ["attach"]
