"""`nini_core.schedule` — the cron subset routines are scheduled with.

The rules pinned here are the ones a user can be surprised by: cron's
"either day field may open the day" rule, Sunday being both 0 and 7, names,
steps over ranges, a schedule that can never fire (`0 0 30 2 *`) parsing but
returning nothing, and `next_fire` being *strictly* after the instant given.
"""

from __future__ import annotations

from datetime import datetime

import pytest
from nini_core.schedule import MAX_SEARCH_DAYS, Schedule, parse_schedule


def _at(text: str) -> datetime:
    return datetime.fromisoformat(text)


def test_every_minute_next_fire_is_the_next_minute() -> None:
    schedule = parse_schedule("* * * * *")
    assert schedule.next_fire(_at("2026-12-23T08:00:00")) == _at("2026-12-23T08:01:00")
    # Strictly after: a job that just fired at 08:00 must not fire again there.
    assert schedule.next_fire(_at("2026-12-23T08:00:59")) == _at("2026-12-23T08:01:00")


def test_weekday_morning_on_the_local_wall_clock() -> None:
    schedule = parse_schedule("0 8 * * 1-5")
    # 2026-12-23 is a Wednesday; Friday 08:00 → next is Monday 08:00.
    assert schedule.next_fire(_at("2026-12-25T08:00:00")) == _at("2026-12-28T08:00:00")
    assert schedule.next_fire(_at("2026-12-23T07:59:00")) == _at("2026-12-23T08:00:00")


def test_sunday_is_both_zero_and_seven() -> None:
    for expr in ("0 9 * * 0", "0 9 * * 7", "0 9 * * sun"):
        schedule = parse_schedule(expr)
        # 2026-12-27 is a Sunday.
        assert schedule.next_fire(_at("2026-12-26T12:00:00")) == _at("2026-12-27T09:00:00")


def test_names_lists_ranges_and_steps() -> None:
    schedule = parse_schedule("*/15 9-17 * dec,feb 1,3")
    assert schedule.minutes == frozenset({0, 15, 30, 45})
    assert schedule.hours == frozenset(range(9, 18))
    assert schedule.months == frozenset({12, 2})
    # cron 1 = Monday, 3 = Wednesday → Python 0 and 2
    assert schedule.weekdays == frozenset({0, 2})
    # 2026-12-02 is a Wednesday.
    assert schedule.next_fire(_at("2026-12-01T17:50:00")) == _at("2026-12-02T09:00:00")


def test_a_step_over_a_range_walks_from_the_range_start() -> None:
    schedule = parse_schedule("1-10/3 * * * *")
    assert schedule.minutes == frozenset({1, 4, 7, 10})


def test_both_day_fields_restricted_means_either_may_match() -> None:
    # "the 1st of the month OR any Monday" — cron's long-standing quirk.
    schedule = parse_schedule("0 8 1 * mon")
    assert schedule.next_fire(_at("2026-12-01T08:00:00")) == _at("2026-12-07T08:00:00")
    # 2027-01-01 is a Friday, and the 1st.
    assert schedule.next_fire(_at("2026-12-28T08:00:00")) == _at("2027-01-01T08:00:00")


def test_one_day_field_restricted_leaves_the_other_open() -> None:
    schedule = parse_schedule("0 8 13 * *")
    assert schedule.next_fire(_at("2026-12-13T08:00:00")) == _at("2027-01-13T08:00:00")
    weekday = parse_schedule("0 8 * * fri")
    assert weekday.next_fire(_at("2026-12-24T08:00:00")) == _at("2026-12-25T08:00:00")


def test_prev_fire_is_the_latest_slot_at_or_before() -> None:
    schedule = parse_schedule("0 8 * * 1-5")
    assert schedule.prev_fire(_at("2026-12-23T08:00:00")) == _at("2026-12-23T08:00:00")
    assert schedule.prev_fire(_at("2026-12-23T07:59:00")) == _at("2026-12-22T08:00:00")
    # A weekend has no slot of its own: Friday 08:00 is the latest.
    assert schedule.prev_fire(_at("2026-12-27T12:00:00")) == _at("2026-12-25T08:00:00")


def test_a_schedule_that_can_never_fire_parses_but_finds_nothing() -> None:
    schedule = parse_schedule("0 0 30 2 *")
    with pytest.raises(ValueError, match="never fires"):
        schedule.next_fire(_at("2026-12-23T00:00:00"))
    assert schedule.prev_fire(_at("2026-12-23T00:00:00")) is None
    assert MAX_SEARCH_DAYS > 366


@pytest.mark.parametrize(
    ("expr", "message"),
    [
        ("", "5 fields"),
        ("0 8 * *", "5 fields"),
        ("0 8 * * * *", "5 fields"),
        ("60 8 * * *", "minute"),
        ("0 24 * * *", "hour"),
        ("0 8 32 * *", "day-of-month"),
        ("0 8 * 13 *", "month"),
        ("0 8 * * 8", "day-of-week"),
        ("0 8 * * funday", "day-of-week"),
        ("0 8 * * 5-1", "before its start"),
        ("*/0 8 * * *", "step"),
        ("1,,2 8 * * *", "empty list item"),
        ("abc 8 * * *", "minute"),
    ],
)
def test_bad_schedules_say_which_field_is_wrong(expr: str, message: str) -> None:
    with pytest.raises(ValueError, match=message):
        parse_schedule(expr)


def test_the_expression_is_normalised() -> None:
    schedule = parse_schedule("  0   8 *  *  1-5 ")
    assert str(schedule) == "0 8 * * 1-5"
    assert isinstance(schedule, Schedule)
