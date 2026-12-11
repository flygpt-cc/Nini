"""``local_retention`` — how long a transcript body may stay on this machine.

This is the CLI/TUI half of a rule the web console and the client-data package
already share (``apps/web/src/lib/retentionSetting.ts`` and
``packages/nini-client-data/src/application/sync-policy.ts``). The numbers are
copied from there, not re-invented:

    - ``'permanent'`` — never evict by age. The size bound still applies: a
      permanent retention that ignored the disk is a full disk;
    - ``3 .. N`` months — the supported range. **Below 3 is rejected, never
      clamped**: a silent "1 month → 3 months" would be the CLI lying about what
      the user asked for. The reject carries :data:`RETENTION_MIN_MONTHS` so the
      caller can name the floor;
    - absent / non-numeric / ``<= 0`` — fall back to the product default
      (:data:`RETENTION_DEFAULT_MONTHS`) and say so, because a corrupt value
      must neither silently disable eviction (``NaN`` would) nor kill startup.

Pure data + parsing on purpose: no i18n, no file IO, no clock. The config file
(:mod:`nini_cli.config`), ``nini config`` and the TUI cache all call this.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Literal

#: The "never evict by age" value (same spelling as the package's
#: ``SyncRetention`` and the web setting).
RETENTION_PERMANENT: Literal["permanent"] = "permanent"

#: Product default: six months (matches ``SYNC_DEFAULT_RETENTION_MONTHS``).
RETENTION_DEFAULT_MONTHS = 6

#: Hard floor: anything below three months is rejected (product call).
RETENTION_MIN_MONTHS = 3

#: ``~/.nini/config.toml`` key (top level, next to ``theme``).
RETENTION_CONFIG_KEY = "local_retention"

#: Environment override, same ``NINI_*`` family as ``NINI_THEME``.
RETENTION_ENV_VAR = "NINI_LOCAL_RETENTION"

#: One month as the retention clock counts it: 30 days, not a calendar month.
#: A cache cutoff must be reproducible without a timezone (same as the package).
RETENTION_MONTH_SECONDS = 30 * 24 * 60 * 60

#: Months, or :data:`RETENTION_PERMANENT`.
RetentionValue = int | Literal["permanent"]

#: Why a value did not survive parsing. ``None`` = used as given.
#:   - ``'empty'``   — nothing stored / an empty string: the default, no problem.
#:   - ``'invalid'`` — stored but not a number (or ``<= 0``): fell back to the
#:     default; the caller announces it.
RetentionFallback = None | Literal["empty", "invalid"]


@dataclass(frozen=True, slots=True)
class RetentionParse:
    """One parse result. ``ok=False`` only for a value below the floor.

    ``fallback`` is informational (the default was used); ``reason`` is the
    reject (nothing is written and the previous value stays in force).
    """

    ok: bool
    value: RetentionValue = RETENTION_DEFAULT_MONTHS
    fallback: RetentionFallback = None
    reason: None | Literal["below-min"] = None
    minimum: int = RETENTION_MIN_MONTHS


def parse_retention(raw: object) -> RetentionParse:
    """Parse one candidate value — the single validation entry point.

    Strings are accepted because both storage layers are textual (TOML,
    ``NINI_LOCAL_RETENTION``); ``'permanent'`` is case-insensitive there.
    """

    if raw is None:
        return RetentionParse(ok=True, value=RETENTION_DEFAULT_MONTHS, fallback="empty")
    if isinstance(raw, bool):
        # ``bool`` is an ``int`` subclass; ``True`` is not "1 month".
        return _invalid()
    if isinstance(raw, str):
        text = raw.strip().lower()
        if text == "":
            return RetentionParse(ok=True, value=RETENTION_DEFAULT_MONTHS, fallback="empty")
        if text == RETENTION_PERMANENT:
            return RetentionParse(ok=True, value=RETENTION_PERMANENT)
        try:
            numeric = float(text)
        except ValueError:
            return _invalid()
        return _parse_months(numeric)
    if isinstance(raw, (int, float)):
        return _parse_months(raw)
    return _invalid()


def _parse_months(value: float) -> RetentionParse:
    # ``<= 0`` is "no value" (a cleared number), not "keep nothing": the
    # documented default is the answer, and it is announced.
    if not math.isfinite(value) or value <= 0:
        return _invalid()
    months = math.trunc(value)
    if months < RETENTION_MIN_MONTHS:
        return RetentionParse(
            ok=False,
            value=RETENTION_DEFAULT_MONTHS,
            reason="below-min",
            minimum=RETENTION_MIN_MONTHS,
        )
    return RetentionParse(ok=True, value=months)


def _invalid() -> RetentionParse:
    return RetentionParse(ok=True, value=RETENTION_DEFAULT_MONTHS, fallback="invalid")


def encode_retention(value: RetentionValue) -> str:
    """Canonical storage text: ``'permanent'`` or the month count as digits."""

    return RETENTION_PERMANENT if value == RETENTION_PERMANENT else str(value)


def toml_literal(value: RetentionValue) -> str:
    """The TOML literal for the value (``"permanent"`` is a string)."""

    if value == RETENTION_PERMANENT:
        return f'"{RETENTION_PERMANENT}"'
    return str(value)


def retention_cutoff_seconds(value: RetentionValue, now: float) -> float | None:
    """The age cutoff in *seconds* on the process clock, or ``None`` for permanent.

    The TUI's cache measures ``time.monotonic()`` seconds, hence seconds here;
    the package's ``syncRetentionCutoffMs`` is the epoch-ms twin.
    """

    if value == RETENTION_PERMANENT:
        return None
    return now - value * RETENTION_MONTH_SECONDS


__all__ = [
    "RETENTION_CONFIG_KEY",
    "RETENTION_DEFAULT_MONTHS",
    "RETENTION_ENV_VAR",
    "RETENTION_MIN_MONTHS",
    "RETENTION_MONTH_SECONDS",
    "RETENTION_PERMANENT",
    "RetentionFallback",
    "RetentionParse",
    "RetentionValue",
    "encode_retention",
    "parse_retention",
    "retention_cutoff_seconds",
    "toml_literal",
]
