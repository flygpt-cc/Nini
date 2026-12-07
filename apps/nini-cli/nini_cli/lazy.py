"""Lazy ``click`` members for the ``nini`` command tree.

``nini --version`` used to pay for the whole command tree: importing
:mod:`nini_cli.app` pulled ``nini_cli.commands.*`` in, which dragged in
``nini_core`` (project registry), ``nini_client`` (HTTP + websockets) and
``textual``. Measured with ``PYTHONPROFILEIMPORTTIME=1 nini --version`` that was
~1s of imports for a branch that only prints a version string.

The tree is therefore assembled from *placeholders*: a :class:`LazyCommand`
carries the command name and its (already localised) one-line help — everything
``nini --help`` needs — and imports its module only when the command actually
runs. :class:`LazyGroup` does the swap in ``resolve_command``, the one hook
click calls between "the user typed this name" and "make a context for it".

Why a group *class* (``typer.Typer(cls=...)``) instead of patching the built
group: ``typer.testing.CliRunner`` and ``Typer.__call__`` both call
``typer.main.get_command(app)`` themselves, so the placeholders have to appear
inside whatever group Typer builds for the app.

Two invariants the rest of the CLI relies on:

* ``--help`` output is unchanged: names, order (Typer keeps registration order)
  and short help all come from the placeholders, never from an import.
* a resolved command replaces its placeholder in ``group.commands`` so a second
  lookup in the same invocation does not import twice.
"""

from __future__ import annotations

from collections.abc import Callable

import click
from typer.core import TyperGroup

#: ``(name, loader, help)`` — what a root group installs instead of commands.
Placeholder = tuple[str, Callable[[], click.Command], str]


class LazyCommand(click.Command):
    """Placeholder for a subcommand whose module has not been imported yet.

    It is a real :class:`click.Command` with no parameters, so help rendering
    (``cmd.help`` / ``cmd.get_short_help_str()``) works without importing the
    module. Click only reaches for parameters after
    :meth:`LazyGroup.resolve_command` swapped this object for the real command.
    """

    def __init__(self, name: str, loader, *, help: str | None = None) -> None:
        super().__init__(name=name, help=help, params=[], add_help_option=False)
        self._loader = loader

    def resolve(self) -> click.Command:
        """Import the module and build the real click command/group."""

        return self._loader()


class LazyGroup(TyperGroup):
    """A Typer group that starts as placeholders and resolves them on demand.

    ``placeholder_rows`` is filled in by the subclass :func:`nini_cli.cli
    ._lazy_group` builds, so one table drives the whole ``--help`` layout.
    """

    placeholder_rows: tuple[Placeholder, ...] = ()

    def __init__(self, **attrs) -> None:
        super().__init__(**attrs)
        if not self.commands:  # the root group only; nested Typer groups are real
            for name, loader, help_text in self.placeholder_rows:
                self.add_command(LazyCommand(name, loader, help=help_text))

    def resolve_command(
        self, ctx: click.Context, args: list[str]
    ) -> tuple[str | None, click.Command | None, list[str]]:
        name, cmd, rest = super().resolve_command(ctx, args)
        if isinstance(cmd, LazyCommand):
            cmd = cmd.resolve()
            if name is not None:
                self.commands[name] = cmd
        return name, cmd, rest


__all__ = ["LazyCommand", "LazyGroup", "Placeholder"]
