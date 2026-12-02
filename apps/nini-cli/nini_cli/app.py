"""Typer entrypoint. Commands are stubs until nini-service exists."""

from typing import Annotated

import typer

from nini_cli import __version__

app = typer.Typer(help="Nini — control your coding agent from anywhere.", no_args_is_help=True)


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


@app.command()
def status() -> None:
    """Show daemon status (not implemented yet)."""
    typer.echo("service not implemented yet")


def run() -> None:
    """Console-script entrypoint (`nini`)."""
    app()


if __name__ == "__main__":
    run()
