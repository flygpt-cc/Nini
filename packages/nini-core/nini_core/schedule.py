"""Five-field cron schedules for routines — pure logic, no dependency.

A routine is "a prompt plus a plan" (docs/ROUTINES.md): the plan is one line in
the classic crontab shape, interpreted on the **local wall clock** (a user who
writes ``0 8 * * 1-5`` means 08:00 where the machine stands, not 08:00 UTC).

Per field: ``*``, ``*/n``, ``a``, ``a-b``, ``a-b/n`` and comma lists; month and
weekday accept the usual three-letter names (``jan``…``dec``, ``sun``…``sat``).
Fields are minute, hour, day-of-month, month, day-of-week (0/7 = Sunday).
As in cron, a day matches when *both* day fields are restricted and *either*
matches; with one field left as ``*`` the other alone decides (and with both
``*`` every day matches).

``next_fire`` is strictly after the instant passed in (a job that just fired at
08:00:00 must not fire again at 08:00:00), and ``prev_fire`` is the latest
scheduled minute at or before it — the scheduler uses that to coalesce every
run a sleeping laptop missed into one.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta

#: How far ahead/back a search may go before the schedule is called impossible
#: (``0 0 30 2 *`` — 30 February — parses, matches nothing, and must not hang).
MAX_SEARCH_DAYS = 366 * 4

_MONTH_NAMES = {
    "jan": 1,
    "feb": 2,
    "mar": 3,
    "apr": 4,
    "may": 5,
    "jun": 6,
    "jul": 7,
    "aug": 8,
    "sep": 9,
    "oct": 10,
    "nov": 11,
    "dec": 12,
}
_DOW_NAMES = {"sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6}
_NAMES = {"month": _MONTH_NAMES, "day-of-week": _DOW_NAMES}

_FIELD_LABELS = ("minute", "hour", "day-of-month", "month", "day-of-week")
_STEP_RE = re.compile(r"^(\*|\d+|\d+-\d+)/(\d+)$")


def _error(field: str, raw: str, detail: str) -> ValueError:
    return ValueError(f"{field}: {detail} (got {raw!r})")


def _num(field: str, raw: str, token: str, lo: int, hi: int) -> int:
    text = token.strip().lower()
    names = _NAMES.get(field, {})
    if text in names:
        return names[text]
    if not text.isdigit():
        raise _error(field, raw, f"expected a number {lo}-{hi} or a name")
    value = int(text)
    if not lo <= value <= hi:
        raise _error(field, raw, f"value out of range {lo}-{hi}")
    return value


def _span(field: str, raw: str, token: str, lo: int, hi: int) -> list[int]:
    """One comma-separated piece → the values it covers (no step applied yet)."""
    if token.startswith("*"):
        return list(range(lo, hi + 1))
    if "-" in token:
        start_text, _, end_text = token.partition("-")
        start = _num(field, raw, start_text, lo, hi)
        end = _num(field, raw, end_text, lo, hi)
        if end < start:
            raise _error(field, raw, "range end is before its start")
        return list(range(start, end + 1))
    return [_num(field, raw, token, lo, hi)]


def _field(raw: str, field: str, lo: int, hi: int) -> frozenset[int]:
    values: set[int] = set()
    for token in raw.split(","):
        token = token.strip()
        if not token:
            raise _error(field, raw, "empty list item")
        if "/" in token:
            match = _STEP_RE.match(token)
            if match is None:
                raise _error(field, raw, "a step must be *, a number or a range before /n")
            base, step_text = match.group(1), match.group(2)
            step = int(step_text)
            if step <= 0:
                raise _error(field, raw, "step must be at least 1")
            if base == "*":
                values.update(range(lo, hi + 1, step))
            elif "-" in base:
                covered = _span(field, raw, base, lo, hi)
                values.update(covered[::step])
            else:
                start = _num(field, raw, base, lo, hi)
                values.update(range(start, hi + 1, step))
            continue
        values.update(_span(field, raw, token, lo, hi))
    if not values:
        raise _error(field, raw, "matches nothing")
    return frozenset(values)


@dataclass(frozen=True)
class Schedule:
    """A parsed 5-field schedule; all matching happens on naive local time."""

    expr: str
    minutes: frozenset[int]
    hours: frozenset[int]
    days: frozenset[int]
    months: frozenset[int]
    weekdays: frozenset[int]  # Python numbering: Monday=0 … Sunday=6
    dom_restricted: bool
    dow_restricted: bool

    def __str__(self) -> str:
        return self.expr

    # ------------------------------------------------------------- matching
    def day_matches(self, day: date) -> bool:
        if day.month not in self.months:
            return False
        dom = day.day in self.days
        dow = day.weekday() in self.weekdays
        if self.dom_restricted and self.dow_restricted:
            # Cron's "both restricted" rule: either field may open the day.
            return dom or dow
        if self.dom_restricted:
            return dom
        if self.dow_restricted:
            return dow
        return True

    def _times(self) -> list[time]:
        return [time(h, m) for h in sorted(self.hours) for m in sorted(self.minutes)]

    # --------------------------------------------------------------- search
    def next_fire(self, after: datetime) -> datetime:
        """First scheduled minute strictly after ``after`` (naive local time)."""
        start = after.replace(second=0, microsecond=0) + timedelta(minutes=1)
        times = self._times()
        day = start.date()
        for _ in range(MAX_SEARCH_DAYS):
            if self.day_matches(day):
                for moment in times:
                    candidate = datetime.combine(day, moment)
                    if candidate >= start:
                        return candidate
            day += timedelta(days=1)
        raise ValueError(f"schedule {self.expr!r} never fires in the next {MAX_SEARCH_DAYS} days")

    def prev_fire(self, at: datetime) -> datetime | None:
        """Latest scheduled minute at or before ``at``, or ``None`` if none."""
        limit = at.replace(second=0, microsecond=0)
        times = list(reversed(self._times()))
        day = limit.date()
        for _ in range(MAX_SEARCH_DAYS):
            if self.day_matches(day):
                for moment in times:
                    candidate = datetime.combine(day, moment)
                    if candidate <= limit:
                        return candidate
            day -= timedelta(days=1)
        return None


def parse_schedule(expr: str) -> Schedule:
    """Parse ``"0 8 * * 1-5"`` into a :class:`Schedule` (``ValueError`` otherwise)."""
    if not isinstance(expr, str):
        raise ValueError("schedule must be a string of 5 fields: minute hour day month weekday")
    stripped = " ".join(expr.split())
    parts = stripped.split(" ")
    if len(parts) != 5 or not stripped:
        raise ValueError(
            "schedule must have 5 fields: minute hour day-of-month month day-of-week"
            f" (got {expr!r})"
        )
    minute_raw, hour_raw, dom_raw, month_raw, dow_raw = parts
    minutes = _field(minute_raw, "minute", 0, 59)
    hours = _field(hour_raw, "hour", 0, 23)
    days = _field(dom_raw, "day-of-month", 1, 31)
    months = _field(month_raw, "month", 1, 12)
    cron_dow = _field(dow_raw, "day-of-week", 0, 7)
    # Cron: 0 and 7 are both Sunday; Python's weekday() puts Sunday at 6.
    weekdays = frozenset(6 if value in (0, 7) else value - 1 for value in cron_dow)
    return Schedule(
        expr=stripped,
        minutes=minutes,
        hours=hours,
        days=days,
        months=months,
        weekdays=weekdays,
        dom_restricted=dom_raw != "*",
        dow_restricted=dow_raw != "*",
    )
