"""Console output that degrades to plain text when piped or ``NO_COLOR`` is set.

Rich is only used for the interactive case; everything written to a pipe is
plain ASCII/UTF-8 without ANSI escapes so ``nini ls | grep`` stays usable.
"""

from __future__ import annotations

import os
import sys
from collections.abc import Sequence
from datetime import datetime
from typing import Any

from rich import box
from rich.cells import cell_len
from rich.console import Console
from rich.table import Table
from rich.text import Text

from nini_cli.i18n import t


def stdout_is_tty() -> bool:
    try:
        return bool(sys.stdout.isatty())
    except (AttributeError, ValueError):
        return False


def stderr_is_tty() -> bool:
    try:
        return bool(sys.stderr.isatty())
    except (AttributeError, ValueError):
        return False


def is_plain() -> bool:
    """True when output must be plain text (no ANSI, no box drawing)."""
    return bool(os.environ.get("NO_COLOR")) or not stdout_is_tty()


def console() -> Console:
    return Console(no_color=is_plain(), highlight=False, emoji=False, soft_wrap=True)


def _plain_text(value: Any) -> str:
    return Text.from_markup(str(value)).plain


def write(text: str) -> None:
    sys.stdout.write(text)
    sys.stdout.flush()


def line(text: str = "", *, style: str | None = None) -> None:
    if is_plain() or style is None:
        write(text + "\n")
    else:
        console().print(text, style=style, markup=False, highlight=False)


def error(message: str) -> None:
    """Errors go to stderr; plain mode keeps the ✗ but drops the colour."""
    if stderr_is_tty() and not os.environ.get("NO_COLOR"):
        Console(file=sys.stderr, highlight=False).print(f"[red]✗[/red] {message}")
    else:
        sys.stderr.write(f"✗ {message}\n")
    sys.stderr.flush()


def warn(message: str) -> None:
    line(f"! {message}", style="yellow")


def note(message: str) -> None:
    """Non-fatal warning on stderr, so ``--json`` stdout stays parseable."""
    if stderr_is_tty() and not os.environ.get("NO_COLOR"):
        Console(file=sys.stderr, highlight=False).print(f"[yellow]![/yellow] {message}")
    else:
        sys.stderr.write(f"! {message}\n")
    sys.stderr.flush()


def hint(message: str) -> None:
    """Advisory line on stderr — never pollutes a ``--json`` stdout."""
    sys.stderr.write(f"hint: {message}\n")
    sys.stderr.flush()


def ok(message: str) -> None:
    line(f"✓ {message}", style="green")


def unreachable(url: str, detail: object) -> None:
    """One-line connection error plus the documented advice.

    Both lines go to stderr: a command that failed to reach the daemon may still
    be expected to keep ``--json`` stdout parseable.
    """
    error(f"{t('error.connect.title')}: {url} — {detail}")
    hint(t("error.connect.body"))


def _pad(text: str, width: int) -> str:
    gap = width - cell_len(text)
    return text + " " * max(gap, 0)


def kv(pairs: Sequence[tuple[str, str]], *, title: str | None = None) -> None:
    if is_plain():
        if title:
            write(_plain_text(title) + "\n")
        width = max((cell_len(_plain_text(key)) for key, _ in pairs), default=0)
        for key, value in pairs:
            write(f"{_pad(_plain_text(key), width)}  {_plain_text(value)}\n")
        return

    table = Table.grid(padding=(0, 2))
    table.add_column(style="dim", no_wrap=True)
    table.add_column()
    for key, value in pairs:
        table.add_row(Text(str(key)), Text.from_markup(str(value)))
    if title:
        console().print(Text(title), style="bold")
    console().print(table)


def table(
    headers: Sequence[str], rows: Sequence[Sequence[Any]], *, title: str | None = None
) -> None:
    """Render a table; plain mode aligns with spaces so pipes stay readable."""
    if is_plain():
        plain_rows = [[_plain_text(cell) for cell in row] for row in rows]
        if title:
            write(_plain_text(title) + "\n")
        if not plain_rows:
            write("  ".join(headers) + "\n")
            return
        widths = [
            max(cell_len(headers[index]), *(cell_len(row[index]) for row in plain_rows))
            for index in range(len(headers))
        ]
        write("  ".join(_pad(h, w) for h, w in zip(headers, widths, strict=True)).rstrip() + "\n")
        for row in plain_rows:
            write(
                "  ".join(_pad(cell, w) for cell, w in zip(row, widths, strict=True)).rstrip()
                + "\n"
            )
        return

    table_obj = Table(box=box.SIMPLE_HEAD, header_style="bold", title=title, pad_edge=False)
    for header in headers:
        table_obj.add_column(header, no_wrap=False)
    for row in rows:
        table_obj.add_row(*(Text.from_markup(str(cell)) for cell in row))
    console().print(table_obj)


def status_cell(status: str | None) -> str:
    status = status or "unknown"
    if is_plain():
        return status
    colour = {"idle": "green", "running": "yellow", "error": "red"}.get(status, "dim")
    return f"[{colour}]{status}[/{colour}]"


def short_id(value: str | None, width: int = 12) -> str:
    if not value:
        return "-"
    return value if len(value) <= width else value[:width]


def fmt_ts(value: str | None) -> str:
    """ISO-8601 (UTC) → local ``MM-DD HH:MM``; pass through when unparseable."""
    if not value:
        return "-"
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return str(value)
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone()
    return parsed.strftime("%m-%d %H:%M")


def fmt_duration(seconds: float) -> str:
    if seconds >= 60:
        minutes, rest = divmod(seconds, 60)
        return f"{int(minutes)}m{rest:04.1f}s"
    return f"{seconds:.1f}s"


def fmt_usage(usage: dict[str, Any] | None) -> str:
    usage = usage or {}
    tokens_in = usage.get("input_tokens")
    tokens_out = usage.get("output_tokens")
    if tokens_in is None and tokens_out is None:
        return "tokens ?"
    shown_in = tokens_in if tokens_in is not None else "?"
    shown_out = tokens_out if tokens_out is not None else "?"
    return f"tokens in {shown_in} / out {shown_out}"


__all__ = [
    "console",
    "error",
    "fmt_duration",
    "fmt_ts",
    "fmt_usage",
    "hint",
    "is_plain",
    "kv",
    "line",
    "ok",
    "short_id",
    "status_cell",
    "stdout_is_tty",
    "table",
    "unreachable",
    "warn",
    "write",
]
