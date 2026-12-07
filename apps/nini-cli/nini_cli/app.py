"""Typer entrypoint: ``nini`` assembles every subcommand.

``nini_cli/__init__`` is imported first (``from nini_cli import __version__``
below), and that package sets ``TEXTUAL_DISABLE_KITTY_KEY`` before any Textual
import: iTerm2 + IME sends kitty CSI-u on candidate commit that Textual 8.2.8
would otherwise insert as literal ``^[[13;;…u``.
"""

from __future__ import annotations

from typing import Annotated

import typer

from nini_cli import __version__
from nini_cli.startup import apply_config_language, apply_startup_language

# `nini --lang zh --help` has to answer in Chinese *before* the helps below are
# registered: Typer renders them from the string captured at import time.
apply_startup_language()

from nini_cli.commands import attach as attach_cmd  # noqa: E402
from nini_cli.commands import config_cmd, import_cmd, provider_cmd  # noqa: E402
from nini_cli.commands import doctor as doctor_cmd  # noqa: E402
from nini_cli.commands import mcp as mcp_cmd  # noqa: E402
from nini_cli.commands import pair as pair_cmd  # noqa: E402
from nini_cli.commands import restart as restart_cmd  # noqa: E402
from nini_cli.commands import run as run_cmd  # noqa: E402
from nini_cli.commands import serve as serve_cmd  # noqa: E402
from nini_cli.commands import sessions as sessions_cmd  # noqa: E402
from nini_cli.commands import status as status_cmd  # noqa: E402
from nini_cli.commands import token as token_cmd  # noqa: E402
from nini_cli.commands import upgrade as upgrade_cmd  # noqa: E402
from nini_cli.commands import workspace as workspace_cmd  # noqa: E402
from nini_cli.i18n import SOURCE_FLAG, clear_language, set_language, t  # noqa: E402

app = typer.Typer(
    # Second paragraph is COPY.md `onboard.tui.body`: `nini` with no subcommand
    # opens the TUI, so the help text is where a new user meets that fact.
    help=f"{t('cli.help.root')}\n\n{t('onboard.tui.body')}",
    no_args_is_help=False,
    add_completion=False,
    rich_markup_mode=None,
)


def _version_callback(value: bool) -> None:
    if value:
        typer.echo(__version__)
        raise typer.Exit()


def _lang_callback(ctx: typer.Context, value: str | None) -> str | None:
    """``--lang zh|en``: this process only — the config file is never written."""

    if not value:
        return None
    if not set_language(value, source=SOURCE_FLAG):
        raise typer.BadParameter(t("cli.lang.invalid", value=value))
    # A CLI invocation may run several commands in one process (`CliRunner`);
    # hand the previous language back when this context closes.
    ctx.call_on_close(clear_language)
    return value.strip().lower()


def _is_tty() -> bool:
    import sys

    return bool(sys.stdin.isatty() and sys.stdout.isatty())


def _apply_configured_language(ctx: typer.Context) -> None:
    """Apply ``[appearance] language`` for the duration of this invocation.

    Read here, once per process — never from :func:`nini_cli.i18n.t`. The
    preference is dropped again when the context closes so one ``CliRunner``
    call cannot leak a language into the next.
    """

    from nini_cli.config import ConfigError, load_config

    try:
        config = load_config()
    except ConfigError:
        return
    apply_config_language(config)
    ctx.call_on_close(lambda: apply_config_language(None))


@app.callback(invoke_without_command=True)
def main(
    ctx: typer.Context,
    version: Annotated[
        bool,
        typer.Option(
            "--version", callback=_version_callback, is_eager=True, help=t("cli.help.version")
        ),
    ] = False,
    lang: Annotated[
        str | None,
        typer.Option(
            "--lang",
            callback=_lang_callback,
            is_eager=True,
            help=t("cli.help.lang"),
            metavar="<zh|en>",
        ),
    ] = None,
    project: Annotated[
        str | None,
        typer.Option(
            "--project",
            help=t("cli.help.project"),
            metavar="<name|id>",
        ),
    ] = None,
) -> None:
    """Nini command line interface.

    With no subcommand (and a real terminal) this opens the full-screen TUI.
    """
    from nini_cli.projects import set_requested_project

    _apply_configured_language(ctx)
    set_requested_project(project)
    if ctx.invoked_subcommand is not None:
        return

    if not _is_tty():
        typer.echo(ctx.get_help())
        raise typer.Exit(code=2)
    from nini_cli.service_boot import ensure_service_or_exit, last_target

    ensure_service_or_exit("nini（TUI）")
    target = last_target()
    from nini_cli.tui_main import run_tui

    raise typer.Exit(
        code=run_tui(
            service_url=target.url if target is not None else None,
            project=target.project_name if target is not None else "",
            workspace_root=(target.root or "") if target is not None else "",
        )
    )


app.command("serve", help=t("cli.help.serve"))(serve_cmd.serve)
app.command("restart", help=t("cli.help.restart"))(restart_cmd.restart)
app.command("upgrade", help=t("cli.help.upgrade"))(upgrade_cmd.upgrade)
app.command("status", help=t("cli.help.status"))(status_cmd.status)
app.command("ls", help=t("cli.help.ls"))(sessions_cmd.ls)
app.command("new", help=t("cli.help.new"))(sessions_cmd.new)
app.command("run", help=t("cli.help.run"))(run_cmd.run)
app.command("attach", help=t("cli.help.attach"))(attach_cmd.attach)
app.command("token", help=t("cli.help.token"))(token_cmd.token)
app.command("pair", help=t("cli.help.pair"))(pair_cmd.pair)
app.command("doctor", help=t("cli.help.doctor"))(doctor_cmd.doctor)
app.add_typer(
    workspace_cmd.workspace_app,
    name="workspace",
    help=t("cli.help.workspace"),
)
app.add_typer(
    workspace_cmd.identity_app,
    name="identity",
    help=t("cli.help.identity"),
)
app.add_typer(
    mcp_cmd.app,
    name="mcp",
    help=t("cli.help.mcp"),
)
app.add_typer(
    import_cmd.app,
    name="import",
    help=t("cli.help.import"),
)
app.add_typer(
    provider_cmd.app,
    name="provider",
    help=t("cli.help.provider"),
)
app.add_typer(
    provider_cmd.model_app,
    name="model",
    help=t("cli.help.model"),
)
app.add_typer(
    config_cmd.app,
    name="config",
    help=t("cli.help.config"),
)


def run() -> None:
    """Console-script entrypoint (`nini`)."""
    app()


if __name__ == "__main__":
    run()
