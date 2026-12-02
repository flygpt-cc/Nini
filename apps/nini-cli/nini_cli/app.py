"""Typer entrypoint: ``nini`` assembles every subcommand."""

from __future__ import annotations

from typing import Annotated

import typer

from nini_cli import __version__
from nini_cli.commands import attach as attach_cmd
from nini_cli.commands import doctor as doctor_cmd
from nini_cli.commands import pair as pair_cmd
from nini_cli.commands import run as run_cmd
from nini_cli.commands import serve as serve_cmd
from nini_cli.commands import sessions as sessions_cmd
from nini_cli.commands import status as status_cmd
from nini_cli.commands import token as token_cmd

app = typer.Typer(
    help="Nini — control your coding agent from anywhere.",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)


def _version_callback(value: bool) -> None:
    if value:
        typer.echo(__version__)
        raise typer.Exit()


@app.callback()
def main(
    version: Annotated[
        bool,
        typer.Option("--version", callback=_version_callback, is_eager=True, help="Show version."),
    ] = False,
) -> None:
    """Nini command line interface."""


app.command("serve", help="Start nini-service (foreground, or --detach).")(serve_cmd.serve)
app.command("status", help="Show daemon health and info.")(status_cmd.status)
app.command("ls", help="List sessions.")(sessions_cmd.ls)
app.command("new", help="Create a session.")(sessions_cmd.new)
app.command("run", help="Send one prompt and stream the reply.")(run_cmd.run)
app.command("attach", help="Attach to a session and chat.")(attach_cmd.attach)
app.command("token", help="Show or rotate the service token.")(token_cmd.token)
app.command("pair", help="Generate a relay pairing code.")(pair_cmd.pair)
app.command("doctor", help="Check token, service, protocol, relay and workspace.")(
    doctor_cmd.doctor
)


def run() -> None:
    """Console-script entrypoint (`nini`)."""
    app()


if __name__ == "__main__":
    run()
