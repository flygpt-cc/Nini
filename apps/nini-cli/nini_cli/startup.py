"""Language bootstrap that must run *before* the catalog copy is rendered.

``nini --help`` and every command's help paragraph are registered with Typer at
import time, i.e. they call :func:`nini_cli.i18n.t` while the module is being
imported. To let ``nini --lang en --help`` print English, the flag has to be
read from ``argv`` before those registrations happen — that is what
:func:`apply_startup_language` does at the top of :mod:`nini_cli.app`.

The config file's ``[appearance] language`` is applied later, in the CLI
callback (see :func:`apply_config_language`), so importing this module has no
filesystem side effects: the test suite (and any tool that imports the app)
never picks up the developer's own ``~/.nini/config.toml``.
"""

from __future__ import annotations

import sys
from collections.abc import Sequence

from nini_cli import i18n

__all__ = ["apply_config_language", "apply_startup_language", "scan_language_flag"]


def scan_language_flag(argv: Sequence[str] | None = None) -> str | None:
    """``--lang zh`` / ``--lang=zh`` from the command line, or ``None``.

    Deliberately tiny: it only feeds the import-time bootstrap, and the real
    parsing (validation, ``--help``, ``BadParameter``) stays with Typer.
    """

    args = list(sys.argv[1:] if argv is None else argv)
    for index, argument in enumerate(args):
        if argument == "--lang" and index + 1 < len(args):
            return args[index + 1]
        if argument.startswith("--lang="):
            return argument.split("=", 1)[1]
    return None


def apply_startup_language(argv: Sequence[str] | None = None) -> str | None:
    """Honour ``--lang`` before any help text is registered; returns it if valid."""

    value = scan_language_flag(argv)
    if value is None:
        return None
    if not i18n.set_language(value, source=i18n.SOURCE_FLAG):
        return None
    return i18n.language()


def apply_config_language(config: object | None) -> str | None:
    """Apply ``[appearance] language`` (``zh``/``en``); ``auto`` clears it.

    Returns the language that became the *config preference*, or ``None`` when
    the file says ``auto`` / the object has no such attribute.
    """

    value = getattr(config, "appearance_language", None)
    i18n.set_config_preference(value if isinstance(value, str) else None)
    parsed = i18n.parse_language(value if isinstance(value, str) else None)
    return parsed if parsed in i18n.SUPPORTED else None
