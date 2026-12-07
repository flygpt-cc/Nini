"""`GET /api/insights/delivery` — did mid-turn delivery get used, and lost?

Design §9 fixes four rates over the persisted event log (`turn.steered`,
`turn.steer_dropped`, `turn.finished.steers_evicted`, `turn.broken`,
`turn.started`, `prompt.queued`) and one step-lag pair. These tests pin the
arithmetic on a hand-built log, the three-state rule (a denominator under 20
withholds the number instead of printing `0 %`), the `>3 %` evict warning, the
empty-home shape, argument validation, and that the endpoint never reads rows
outside the window.
"""

from __future__ import annotations

import json
import sqlite3
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from nini_service.insights_api import DELIVERY_MIN_SAMPLE, EVICT_WARN_RATIO
from nini_service.models import iso, now


def _auth(app) -> dict[str, str]:
    return {"Authorization": f"Bearer {app.state.token}"}


def _ts(days_ago: int) -> str:
    return iso(now() - timedelta(days=days_ago))


def _write_events(db_path, events: list[tuple[int, str, str, str | None, dict]]) -> None:
    """Insert rows exactly as the daemon's event bus does (seq, ts, type, session, data)."""
    with sqlite3.connect(db_path) as conn:
        conn.executemany(
            "INSERT INTO events (seq, ts, type, session, data) VALUES (?, ?, ?, ?, ?)",
            [
                (seq, ts, type_, session, json.dumps(data, ensure_ascii=False))
                for seq, ts, type_, session, data in events
            ],
        )
        conn.commit()


class _Log:
    """A tiny event-log builder; every row lands in one session, one day ago."""

    def __init__(self) -> None:
        self.rows: list[tuple[int, str, str, str | None, dict]] = []

    def add(self, type_: str, data: dict | None = None, *, days_ago: int = 1) -> _Log:
        self.rows.append((len(self.rows) + 1, _ts(days_ago), type_, "ses_d", data or {}))
        return self

    def steered(self, count: int, *, lag: int | None = 0) -> _Log:
        for _ in range(count):
            data: dict = {"message_id": "m_x", "turn_id": "m_t", "step": 4}
            if lag is not None:
                data["submitted_step"] = 4 - lag
            self.add("turn.steered", data)
        return self

    def dropped(self, reason: str, count: int = 1) -> _Log:
        for _ in range(count):
            self.add("turn.steer_dropped", {"reason": reason, "outcome": "queued"})
        return self

    def finished(self, steers_evicted: int) -> _Log:
        return self.add("turn.finished", {"reason": "completed", "steers_evicted": steers_evicted})

    def started(self, count: int = 1) -> _Log:
        for _ in range(count):
            self.add("turn.started", {"message_id": "m_y"})
        return self


def _get(app, query: str = "days=7"):
    with TestClient(app) as client:
        return client.get(f"/api/insights/delivery?{query}", headers=_auth(app))


# --------------------------------------------------------------- empty home
def test_empty_event_log_is_zeros_and_insufficient(app):
    """A brand-new home (no delivery events at all) is a valid, all-zero body."""
    response = _get(app)

    assert response.status_code == 200, response.text
    body = response.json()

    assert body["window_days"] == 7
    assert body["generated_at"].endswith("Z")
    assert body["counts"] == {
        "steered": 0,
        "dropped": {"timeout": 0, "no_boundary": 0, "aborted": 0, "failed": 0, "user": 0},
        "broken": 0,
        "break_failed": 0,
        "evicted_total": 0,
        "queued_busy": 0,
        "turns": 0,
    }
    # Three states: an empty denominator is `insufficient` with sample 0, not
    # a confident 0 % and not a bare `null`.
    for name in ("steer_used", "steer_timeout", "steer_evict", "break"):
        assert body["rates"][name] == {"value": None, "insufficient": True, "sample": 0}
    assert body["step_lag"] == {"p50": None, "p95": None, "samples": 0}
    assert body["flags"]["steer_evict_over_budget"] is False


def test_a_missing_events_table_is_still_an_empty_board(app, tmp_path, monkeypatch):
    """No `events` table yet → `_fetch` reads "no data", never a 500."""
    db = tmp_path / "fresh.db"
    with sqlite3.connect(db) as conn:
        conn.execute("CREATE TABLE unrelated (id TEXT)")
        conn.commit()
    monkeypatch.setattr("nini_service.insights_api.event_db_path", lambda *_: db)

    response = _get(app)

    assert response.status_code == 200, response.text
    assert response.json()["counts"]["turns"] == 0


# ------------------------------------------------------------ single sample
def test_only_steered_counts_the_sample_and_withholds_the_rate(app):
    """One steer is a `sample` of 1 — a 100 % rate would be a lie."""
    with TestClient(app) as client:
        _write_events(app.state.settings.local_db_path, _Log().steered(1, lag=2).rows)
        body = client.get("/api/insights/delivery?days=7", headers=_auth(app)).json()

    assert body["counts"]["steered"] == 1
    assert body["counts"]["queued_busy"] == 0
    assert body["counts"]["evicted_total"] == 0
    # Denominator 1 < 20 → withheld, sample carried so the board can say "样本 1".
    assert body["rates"]["steer_used"] == {"value": None, "insufficient": True, "sample": 1}
    assert body["rates"]["steer_evict"] == {"value": None, "insufficient": True, "sample": 1}
    # A steer with no `submitted_step` is a sample-less lag, not a zero lag.
    assert body["step_lag"]["samples"] == 1
    assert body["step_lag"]["p50"] == 2.0
    assert body["step_lag"]["p95"] == 2.0


def test_steer_without_submitted_step_is_not_a_lag_sample(app):
    with TestClient(app) as client:
        _write_events(app.state.settings.local_db_path, _Log().steered(3, lag=None).rows)
        body = client.get("/api/insights/delivery?days=7", headers=_auth(app)).json()

    assert body["counts"]["steered"] == 3
    assert body["step_lag"] == {"p50": None, "p95": None, "samples": 0}


# ---------------------------------------------------------------- timeout
def test_timeout_reason_feeds_its_own_bucket_and_the_rate(app):
    """`steer_timeout = dropped(timeout) / (steered + all dropped)`."""
    log = _Log().steered(25).dropped("timeout", 5).dropped("no_boundary", 1)
    with TestClient(app) as client:
        _write_events(app.state.settings.local_db_path, log.rows)
        body = client.get("/api/insights/delivery?days=7", headers=_auth(app)).json()

    assert body["counts"]["dropped"]["timeout"] == 5
    assert body["counts"]["dropped"]["no_boundary"] == 1
    assert body["counts"]["dropped"]["user"] == 0
    # 5 / (25 + 6) = 0.1613
    assert body["rates"]["steer_timeout"] == {
        "value": pytest.approx(0.1613, abs=1e-4),
        "insufficient": False,
        "sample": 31,
    }


# --------------------------------------------------------------- eviction
def test_evicted_total_is_summed_over_finished_turns(app):
    log = _Log().steered(30).finished(2).finished(3).finished(0)
    with TestClient(app) as client:
        _write_events(app.state.settings.local_db_path, log.rows)
        body = client.get("/api/insights/delivery?days=7", headers=_auth(app)).json()

    assert body["counts"]["evicted_total"] == 5
    # 5 / 30 = 0.1667 → over the 3 % budget; the flag is the board's red line.
    assert body["rates"]["steer_evict"]["value"] == pytest.approx(0.1667, abs=1e-4)
    assert body["rates"]["steer_evict"]["sample"] == 30
    assert body["flags"]["steer_evict_over_budget"] is True
    assert body["flags"]["steer_evict_threshold"] == EVICT_WARN_RATIO


def test_evict_flag_stays_quiet_at_or_below_three_percent(app):
    """20 steered with 0 evicted is 0 % — readable, and not a warning."""
    with TestClient(app) as client:
        _write_events(app.state.settings.local_db_path, _Log().steered(20).rows)
        body = client.get("/api/insights/delivery?days=7", headers=_auth(app)).json()

    assert body["rates"]["steer_evict"]["value"] == 0.0
    assert body["flags"]["steer_evict_over_budget"] is False


# ------------------------------------------------------------- break rate
def test_break_rate_uses_turn_started_as_its_denominator(app):
    log = (
        _Log()
        .started(40)
        .add("turn.broken", {"kept_partial": True})
        .add("turn.broken", {"kept_partial": True})
    )
    log.add("turn.break_failed", {"reason": "turn_stuck"})
    with TestClient(app) as client:
        _write_events(app.state.settings.local_db_path, log.rows)
        body = client.get("/api/insights/delivery?days=7", headers=_auth(app)).json()

    assert body["counts"]["turns"] == 40
    assert body["counts"]["broken"] == 2
    assert body["counts"]["break_failed"] == 1
    assert body["rates"]["break"] == {
        "value": pytest.approx(0.05),
        "insufficient": False,
        "sample": 40,
    }


# ---------------------------------------------------- three-state boundary
def test_sample_below_twenty_is_insufficient_and_twenty_is_not(app):
    """The exact cut: 19 samples → withheld; 20 samples → a value."""
    with TestClient(app) as client:
        db = app.state.settings.local_db_path
        _write_events(db, _Log().steered(DELIVERY_MIN_SAMPLE - 1).rows)
        under = client.get("/api/insights/delivery?days=7", headers=_auth(app)).json()

        # The twentieth steer flips the same window from "withheld" to a rate.
        _write_events(db, [(20, _ts(1), "turn.steered", "ses_d", {"step": 4, "submitted_step": 4})])
        at = client.get("/api/insights/delivery?days=7", headers=_auth(app)).json()

    assert under["rates"]["steer_used"] == {"value": None, "insufficient": True, "sample": 19}
    assert at["rates"]["steer_used"] == {"value": 1.0, "insufficient": False, "sample": 20}


# ------------------------------------------------------------- validation
@pytest.mark.parametrize("days", [0, 91, -1, 365])
def test_days_outside_the_window_is_422(app, days):
    response = _get(app, f"days={days}")
    assert response.status_code == 422, response.text


# ---------------------------------------------------------- window filter
def test_rows_outside_the_window_are_not_counted(app):
    log = _Log().steered(30).add("turn.started", {}, days_ago=30)
    with TestClient(app) as client:
        _write_events(app.state.settings.local_db_path, log.rows)
        body = client.get("/api/insights/delivery?days=7", headers=_auth(app)).json()

    assert body["counts"]["steered"] == 30
    assert body["counts"]["turns"] == 0, "a 30-day-old turn is outside the 7-day window"


# ------------------------------------------------------- queue vs steer
def test_prompt_queued_widens_the_steer_used_denominator(app):
    """30 steers + 10 busy-queue prompts → 30 / 40, not 30 / 30."""
    log = _Log().steered(30)
    for _ in range(10):
        log.add("prompt.queued", {"queue_id": "q_1", "position": 1})
    with TestClient(app) as client:
        _write_events(app.state.settings.local_db_path, log.rows)
        body = client.get("/api/insights/delivery?days=7", headers=_auth(app)).json()

    assert body["counts"]["queued_busy"] == 10
    assert body["rates"]["steer_used"] == {
        "value": pytest.approx(0.75),
        "insufficient": False,
        "sample": 40,
    }
