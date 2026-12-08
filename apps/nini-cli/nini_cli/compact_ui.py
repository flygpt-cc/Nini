"""`/compact` — parsing and response reading, with no TUI imports.

The command itself lives in :mod:`nini_cli.tui.app`; this module holds the two
pieces that are pure functions so they can be pinned without a running app:

* :func:`parse_keep` — ``/compact`` → the engine default, ``/compact 12`` → 12,
  ``/compact x`` → ``None`` (the app then prints the usage line and sends
  nothing);
* :func:`summary_counts` — the two numbers the notice prints, read from the
  service body with a tolerant fallback (an older service body still renders).

`keep` is clamped into ``2..40`` exactly like the service route does, so a
client asking for ``999`` sends ``40`` rather than letting the two sides
disagree on what actually happened.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

#: How many newest request units stay verbatim when the argument is omitted.
COMPACT_DEFAULT_KEEP = 6

#: Mirrors ``COMPACT_KEEP_MIN/MAX`` in the service routes.
COMPACT_KEEP_MIN = 2
COMPACT_KEEP_MAX = 40


def parse_keep(argument: str) -> int | None:
    """``''`` → 6; ``'12'`` → 12; ``'999'`` → 40; anything else → ``None``."""

    text = argument.strip() if isinstance(argument, str) else ""
    if not text:
        return COMPACT_DEFAULT_KEEP
    try:
        value = int(text, 10)
    except ValueError:
        return None
    return max(COMPACT_KEEP_MIN, min(COMPACT_KEEP_MAX, value))


def summary_counts(payload: Any) -> tuple[int, int]:
    """``(dropped_messages, summary_chars)`` from the `/compact` answer."""

    body: Mapping[str, Any] = payload if isinstance(payload, Mapping) else {}
    return _integer(body.get("dropped_messages")), _integer(body.get("summary_chars"))


def _integer(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        return 0
    return max(0, value)


__all__ = [
    "COMPACT_DEFAULT_KEEP",
    "COMPACT_KEEP_MAX",
    "COMPACT_KEEP_MIN",
    "parse_keep",
    "summary_counts",
]
