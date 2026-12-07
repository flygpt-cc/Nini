"""Console-script entrypoint: ``nini``.

This module is what ``pyproject.toml`` ``[project.scripts]`` points at, so it is
paid for by *every* invocation and must stay import-cheap: it touches only
:mod:`nini_cli` (a version string) and ``sys``. In particular it does **not**
import ``typer``, ``nini_core`` or ``nini_client``.

``--version`` therefore short-circuits here, before the command tree (and with
it Typer, rich, httpx and the whole ``nini_cli.commands.*`` stack) is imported:

    $ PYTHONPROFILEIMPORTTIME=1 nini --version    # no nini_core / nini_client

Everything else goes through :mod:`nini_cli.cli`, which builds the Typer/click
tree out of lazy placeholders (see :mod:`nini_cli.lazy` and ``docs/CLI.md``
§「启动与延迟导入」).

``nini_cli/__init__`` is imported first, and that package sets
``TEXTUAL_DISABLE_KITTY_KEY`` before any Textual import: iTerm2 + IME sends
kitty CSI-u on candidate commit that Textual 8.2.8 would otherwise insert as
literal ``^[[13;;…u``.
"""

from __future__ import annotations

import sys

from nini_cli import __version__

#: Root options that take a value; ``--version`` after one of them is a value,
#: not the flag (``nini --project --version`` targets a project named that).
_VALUE_OPTIONS = ("--lang", "--project")


def _is_tty() -> bool:
    return bool(sys.stdin.isatty() and sys.stdout.isatty())


def _wants_version(argv: list[str]) -> bool:
    """True when ``argv`` asks for ``--version`` among the *global* options.

    Mirrors click: global options are the leading ones, before the first
    subcommand. Scanning them here is what lets the fast path skip Typer
    entirely instead of parsing the tree to discover an eager flag.
    """

    index = 0
    while index < len(argv):
        token = argv[index]
        if token == "--":
            return False
        if not token.startswith("-") or token == "-":
            return False  # a subcommand (or a stray word) starts here
        if token == "--version":
            return True
        name = token.split("=", 1)[0]
        if name in _VALUE_OPTIONS and "=" not in token:
            index += 2  # skip the option's value
            continue
        index += 1
    return False


def run() -> None:
    """Console-script entrypoint (`nini`)."""
    if _wants_version(sys.argv[1:]):
        sys.stdout.write(f"{__version__}\n")
        sys.stdout.flush()
        return
    from nini_cli.cli import app

    app()


def __getattr__(name: str):
    """Expose ``app`` without importing the tree at module import time.

    One ``from nini_cli.app import app`` call (the tests, and any embedder) must
    not undo the fast path, so the attribute is materialised on first access
    and cached on the module from then on.
    """

    if name == "app":
        from nini_cli.cli import app

        globals()["app"] = app
        return app
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


if __name__ == "__main__":
    run()
