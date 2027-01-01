"""The assembled ``nini`` command tree (Typer + click).

Importing this module is the *slow* path (``typer`` + i18n); :mod:`nini_cli.app`
deliberately does not import it for ``nini --version``. Subcommands themselves
are still lazy: each one is a :class:`nini_cli.lazy.LazyCommand` placeholder that
imports ``nini_cli.commands.*`` only when it is actually invoked, so
``nini --help`` and ``nini status`` never load the TUI, ``nini_core`` or the
session/attach stack. See ``docs/CLI.md`` §「启动与延迟导入」.
"""

from __future__ import annotations

from typing import Annotated

import typer

from nini_cli import __version__, progress
from nini_cli.i18n import SOURCE_FLAG, clear_language, set_language, t
from nini_cli.lazy import LazyGroup
from nini_cli.startup import apply_config_language, apply_startup_language

# `nini --lang zh --help` has to answer in Chinese *before* the helps below are
# registered: Typer renders them from the string captured at import time.
apply_startup_language()


def _loader(module: str, attribute: str, name: str, help_text: str, is_group: bool):
    """Build the real click command for one table row, on first use."""

    def load():
        from importlib import import_module

        target = getattr(import_module(module), attribute)
        if is_group:
            group = typer.main.get_group(target)
            # `add_typer(..., name=, help=)` carried these on the TyperInfo;
            # a standalone group gets them here so `--help` stays identical.
            group.name = name
            group.help = help_text
            return group
        # The same single-command path `app.command(name, help=...)(fn)` takes.
        scratch = typer.Typer(add_completion=False, rich_markup_mode=None)
        scratch.command(name=name, help=help_text)(target)
        return typer.main.get_command(scratch)

    return load


#: ``(name, module, attribute, help key, is_group)`` in **help order** — Typer
#: lists subcommands in registration order, so this table is the `nini --help`
#: layout. ``is_group`` marks a nested ``typer.Typer`` (``workspace``, ``mcp``…).
_COMMANDS: tuple[tuple[str, str, str, str, bool], ...] = (
    ("serve", "nini_cli.commands.serve", "serve", "cli.help.serve", False),
    ("restart", "nini_cli.commands.restart", "restart", "cli.help.restart", False),
    ("upgrade", "nini_cli.commands.upgrade", "upgrade", "cli.help.upgrade", False),
    ("status", "nini_cli.commands.status", "status", "cli.help.status", False),
    ("ls", "nini_cli.commands.sessions", "ls", "cli.help.ls", False),
    ("search", "nini_cli.commands.search", "search", "cli.help.search", False),
    ("new", "nini_cli.commands.sessions", "new", "cli.help.new", False),
    ("run", "nini_cli.commands.run", "run", "cli.help.run", False),
    ("attach", "nini_cli.commands.attach", "attach", "cli.help.attach", False),
    ("token", "nini_cli.commands.token", "token", "cli.help.token", False),
    ("pair", "nini_cli.commands.pair", "pair", "cli.help.pair", False),
    ("doctor", "nini_cli.commands.doctor", "doctor", "cli.help.doctor", False),
    ("workspace", "nini_cli.commands.workspace", "workspace_app", "cli.help.workspace", True),
    ("identity", "nini_cli.commands.workspace", "identity_app", "cli.help.identity", True),
    ("mcp", "nini_cli.commands.mcp", "app", "cli.help.mcp", True),
    ("import", "nini_cli.commands.import_cmd", "app", "cli.help.import", True),
    ("provider", "nini_cli.commands.provider_cmd", "app", "cli.help.provider", True),
    ("model", "nini_cli.commands.provider_cmd", "model_app", "cli.help.model", True),
    ("agent", "nini_cli.commands.agent_cmd", "app", "cli.help.agent", True),
    ("skill", "nini_cli.commands.skill_cmd", "app", "cli.help.skill", True),
    ("agents", "nini_cli.commands.agents_cmd", "app", "cli.help.agents", True),
    ("config", "nini_cli.commands.config_cmd", "app", "cli.help.config", True),
    ("routine", "nini_cli.commands.routine_cmd", "app", "cli.help.routine", True),
    ("task", "nini_cli.commands.task_cmd", "app", "cli.help.task", True),
)

#: Every subcommand, in `nini --help` order — the contract the tests pin.
EXPECTED_COMMANDS: tuple[str, ...] = tuple(row[0] for row in _COMMANDS)


def _placeholder_rows():
    """Materialise the ``--help`` table once, at import (like the old code did)."""

    rows = []
    for name, module, attribute, help_key, is_group in _COMMANDS:
        help_text = t(help_key)
        rows.append((name, _loader(module, attribute, name, help_text, is_group), help_text))
    return tuple(rows)


def _lazy_group() -> type[LazyGroup]:
    """A ``TyperGroup`` subclass carrying this CLI's placeholder table."""

    return type("NiniLazyGroup", (LazyGroup,), {"placeholder_rows": _placeholder_rows()})


app = typer.Typer(
    # `cls=` is Typer's supported hook for "build my group out of this class";
    # `get_group_from_info` constructs it on every `get_command(app)` call, which
    # is how both `app()` and `typer.testing.CliRunner` see the placeholders.
    cls=_lazy_group(),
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


def _entry_is_tty() -> bool:
    """Ask :mod:`nini_cli.app`, which owns the seam tests patch (``_is_tty``)."""

    from nini_cli import app as entry

    return entry._is_tty()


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
        # Anything slower than ~0.4 s (a remote daemon, a dropped packet) says
        # so on stderr; the timer is cancelled when the invocation ends.
        waiting = progress.Connecting().start()
        ctx.call_on_close(waiting.stop)
        return

    if not _entry_is_tty():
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


def run() -> None:
    """Deprecated alias — the console script points at :func:`nini_cli.app.run`."""

    app()


__all__ = ["EXPECTED_COMMANDS", "app", "main", "run"]
