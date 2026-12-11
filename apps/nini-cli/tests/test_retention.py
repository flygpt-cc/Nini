"""``local_retention`` parsing — the same number line as web + client-data.

The rule under test (copied from ``apps/web/src/lib/retentionSetting.ts``):

* default 6 months, ``'permanent'`` allowed;
* ``3 .. N`` months; below 3 is **rejected** (``ok=False``), never clamped;
* absent / non-numeric / ``<= 0`` falls back to 6 and says it did.
"""

from __future__ import annotations

from nini_cli.retention import (
    RETENTION_DEFAULT_MONTHS,
    RETENTION_MIN_MONTHS,
    RETENTION_MONTH_SECONDS,
    RETENTION_PERMANENT,
    encode_retention,
    parse_retention,
    retention_cutoff_seconds,
    toml_literal,
)


def test_absent_value_is_the_default_six_months() -> None:
    parsed = parse_retention(None)
    assert parsed.ok
    assert parsed.value == RETENTION_DEFAULT_MONTHS == 6
    assert parsed.fallback == "empty"


def test_empty_string_is_the_default() -> None:
    parsed = parse_retention("   ")
    assert parsed.ok and parsed.value == 6 and parsed.fallback == "empty"


def test_permanent_is_accepted_in_any_case() -> None:
    for raw in (RETENTION_PERMANENT, "PERMANENT", " Permanent "):
        parsed = parse_retention(raw)
        assert parsed.ok and parsed.value == "permanent" and parsed.fallback is None


def test_below_the_floor_is_rejected_and_not_clamped() -> None:
    for raw in (2, "2", 2.9, "1"):
        parsed = parse_retention(raw)
        assert not parsed.ok, raw
        assert parsed.reason == "below-min"
        assert parsed.minimum == RETENTION_MIN_MONTHS == 3
        # Crucially: the reject does not claim "3 months" as an answer.
        assert parsed.value == RETENTION_DEFAULT_MONTHS


def test_three_months_is_the_floor_and_accepted() -> None:
    assert parse_retention(3).ok
    assert parse_retention(3).value == 3
    assert parse_retention("3.9").value == 3, "fractions truncate, like the web input"


def test_non_numeric_and_non_positive_fall_back_to_the_default() -> None:
    for raw in ("abc", 0, -4, True, object()):
        parsed = parse_retention(raw)
        assert parsed.ok, raw
        assert parsed.value == RETENTION_DEFAULT_MONTHS
        assert parsed.fallback == "invalid", raw


def test_nan_and_infinity_fall_back() -> None:
    assert parse_retention(float("nan")).fallback == "invalid"
    assert parse_retention(float("inf")).fallback == "invalid"


def test_encoding_matches_the_web_storage_text() -> None:
    assert encode_retention(6) == "6"
    assert encode_retention("permanent") == "permanent"
    assert toml_literal(6) == "6"
    assert toml_literal("permanent") == '"permanent"'


def test_permanent_has_no_age_cutoff() -> None:
    assert retention_cutoff_seconds("permanent", 1_000_000.0) is None


def test_cutoff_counts_thirty_day_months() -> None:
    now = 10_000_000.0
    assert retention_cutoff_seconds(3, now) == now - 3 * RETENTION_MONTH_SECONDS
