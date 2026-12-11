"""`GET /api/insights/model` — the model-flow board aggregate (T691).

The endpoint folds the v10 `console_calls` telemetry into per-UTC-day metric
blocks. These tests pin the parts a wrong implementation would get plausibly
wrong while still looking fine:

* the percentile **index rule**: ``round((n-1)*p/100)`` with the builtin
  (banker's) `round`, not ``ceil(p*n)-1`` and not interpolation — the rule the
  reference panel (T693 §4) was recomputed with;
* the sample gate: ``n < 30`` withholds every percentile and says so, instead
  of printing a number drawn from 3 samples;
* which rows enter which block — failed rows count in `calls`/`errors`/
  `context` but never in speed/gen/e2e/ttft;
* `days[]` contains only days with rows (no zeros for silence), while
  `coverage` always describes the **whole** table even under `?provider=`;
* the capability bit is advertised only where the data lives.
"""

from __future__ import annotations

import json
import math
import sqlite3
import sys
from datetime import timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from nini_core.store import MIGRATIONS
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.insights_api import (
    INSIGHTS_MODEL,
    MODEL_LONG_REPLY,
    MODEL_MIN_SAMPLE,
    _rank_percentile,
)

HEADER = "Authorization"


def _auth(app) -> dict[str, str]:
    return {HEADER: f"Bearer {app.state.token}"}


def _ts(days_ago: int, *, hour: int = 12) -> str:
    from nini_service.models import iso, now

    stamp = now() - timedelta(days=days_ago)
    return iso(stamp.replace(hour=hour, minute=0, second=0, microsecond=0))


def _seed(app, rows: list[dict]) -> None:
    """Create the v10 `console_calls` table in the daemon's database and fill it."""
    path: Path = app.state.settings.local_db_path
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    try:
        for statement in (*MIGRATIONS[9], *MIGRATIONS[10]):
            conn.execute(statement)
        conn.executemany(
            "INSERT OR REPLACE INTO console_calls (call_id, session, turn, model, started_at,"
            " finished_at, request_json, prefix_json, usage_json, response_json, error,"
            " first_token_ms, duration_ms, provider)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [
                (
                    row["id"],
                    row.get("session", "ses_a"),
                    "turn_1",
                    row.get("model", "deepseek-flash"),
                    row["started_at"],
                    row.get("finished_at", row["started_at"]),
                    json.dumps(row.get("request", {})),
                    json.dumps(row.get("prefix", {})),
                    json.dumps(row.get("usage", {})),
                    json.dumps(row.get("response", {})),
                    row.get("error") or None,
                    row.get("first_token_ms"),
                    row.get("duration_ms"),
                    row.get("provider"),
                )
                for row in rows
            ],
        )
        conn.commit()
    finally:
        conn.close()


def _call(index: int, *, days_ago: int = 1, **overrides) -> dict:
    base = {
        "id": f"call_{days_ago}_{index:04d}",
        "started_at": _ts(days_ago),
        "usage": {"input": 1000 + index, "output": MODEL_LONG_REPLY + 10 * index},
        "first_token_ms": 2000,
        "duration_ms": 10000,
        "provider": "deepseek-mainland",
    }
    base.update(overrides)
    return base


# --------------------------------------------------------------- percentile rule
def test_rank_percentile_is_round_n_minus_one_not_ceil():
    """T693 worked example (n=202) and arrays where the two rank rules differ."""
    values = [float(value) for value in range(202)]
    # `(202-1)*50/100 = 100.5`, and banker's rounding takes .5 to the even 100.
    assert round((len(values) - 1) * 50 / 100) == 100
    assert _rank_percentile(values, 50) == 100.0

    # n=4, p50: round(1.5) = 2 → the 3rd value, while `ceil(0.5*4)-1` = 1 →
    # the 2nd value. This is the "off by one sample on an even n" the rule fix
    # exists for.
    small = [1.0, 2.0, 3.0, 4.0]
    ceil_index = math.ceil(0.50 * len(small)) - 1
    assert ceil_index == 1
    assert _rank_percentile(small, 50) == small[ceil_index + 1] == 3.0
    assert _rank_percentile(small, 50) != small[ceil_index]
    # n=204, p50: round(101.5) = 102 (even) vs `ceil(102)-1` = 101.
    wide = [float(value) for value in range(204)]
    assert _rank_percentile(wide, 50) == 102.0
    assert wide[math.ceil(0.50 * len(wide)) - 1] == 101.0

    # p75 / p90 on the same four values: round(2.25) = 2, round(2.7) = 3.
    assert _rank_percentile(small, 75) == 3.0
    assert _rank_percentile(small, 90) == 4.0
    assert _rank_percentile([], 50) is None


def test_rank_percentile_rounds_an_exact_half_to_even():
    """100.5 → 100 (banker's), not 101 — the whole reason the rule is not `ceil`."""
    values = [float(value) for value in range(202)]
    index = round((len(values) - 1) * 50 / 100)
    assert index == 100
    assert _rank_percentile(values, 50) == values[index]


# ------------------------------------------------------------------- validation
@pytest.mark.parametrize("days", ["0", "91", "-1"])
def test_out_of_range_days_is_422(app, days):
    with TestClient(app) as client:
        response = client.get(f"/api/insights/model?days={days}", headers=_auth(app))
    assert response.status_code == 422
    assert response.json()["code"] == "unprocessable"


def test_a_non_integer_days_is_422(app):
    with TestClient(app) as client:
        response = client.get("/api/insights/model?days=week", headers=_auth(app))
    assert response.status_code == 422


def test_an_empty_database_is_200_with_no_days(app):
    with TestClient(app) as client:
        response = client.get("/api/insights/model?days=20", headers=_auth(app))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["days"] == []
    assert body["coverage"]["from"] is None
    assert body["coverage"]["instrumented_from"] is None
    assert body["coverage"]["truncated"] is False
    assert body["window_days"] == 20


def test_a_database_without_the_console_calls_table_is_200(app):
    """A pre-v9 file has no `console_calls` at all: "no data", not a 500.

    The stub runtime's own log file is exactly that shape (it only ever has
    `events`), so this also covers the missing-table branch for real.
    """
    with TestClient(app) as client:
        path = app.state.settings.local_db_path
        tables: set[str] = set()
        if path.exists():
            with sqlite3.connect(path) as conn:
                tables = {
                    row[0]
                    for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
                }
        assert "console_calls" not in tables
        response = client.get("/api/insights/model?days=20", headers=_auth(app))
    assert response.status_code == 200, response.text
    assert response.json()["days"] == []
    assert response.json()["coverage"]["from"] is None


# ------------------------------------------------------------------- aggregates
def test_metric_blocks_follow_the_documented_sample_gates(app):
    rows = [_call(index) for index in range(30)]
    # Two failures on the same day: counted, but never in speed/gen/ttft.
    rows += [
        _call(
            90,
            id="call_fail_1",
            error="connect_error",
            usage={"input": 5000, "output": 0},
            first_token_ms=None,
            duration_ms=100,
        ),
        _call(
            91,
            id="call_fail_2",
            error="http_400",
            usage={"input": 5000, "output": 0},
            first_token_ms=None,
            duration_ms=100,
        ),
    ]
    _seed(app, rows)

    with TestClient(app) as client:
        body = client.get("/api/insights/model?days=7", headers=_auth(app)).json()

    assert len(body["days"]) == 1
    day = body["days"][0]
    assert day["day"] == _ts(1)[:10]
    assert day["calls"] == 32
    assert day["errors"] == 2

    # speed = output / (duration/1000) with output = 500 + 10i → rate = 50 + i.
    # n=30 → p50 index round(29*0.5)=round(14.5)=14 → 64.0 (banker's picks 14,
    # not 15 — a linear/ceil implementation would report a different number).
    assert day["speed"] == {"p50": 64.0, "p75": 72.0, "p90": 76.0, "n": 30, "insufficient": False}
    # e2e shares the formula but no long-reply floor; the failed rows stay out.
    assert day["e2e"] == {"p50": 64.0, "p90": 76.0, "n": 30, "insufficient": False}
    # gen = output / ((10000-2000)/1000) = output / 8 → p50 = 640/8.
    assert day["gen"] == {"p50": 80.0, "n": 30, "insufficient": False}
    # ttft is the raw millisecond value.
    assert day["ttft"] == {"p50": 2000, "p90": 2000, "n": 30, "insufficient": False}
    # context includes the two failed rows: input 1000..1029 + 5000, 5000.
    # n=32 → p50 index round(31*0.5)=round(15.5)=16 → 1016 (banker's goes to
    # the even 16); p90 index round(31*0.9)=round(27.9)=28 → 1028.
    assert day["context"] == {"p50": 1016, "p90": 1028, "n": 32, "insufficient": False}


def test_a_day_below_the_sample_floor_withholds_every_percentile(app):
    _seed(app, [_call(index) for index in range(MODEL_MIN_SAMPLE - 1)])
    with TestClient(app) as client:
        body = client.get("/api/insights/model?days=7", headers=_auth(app)).json()

    day = body["days"][0]
    for name in ("speed", "gen", "ttft", "e2e", "context"):
        block = day[name]
        assert block["n"] == MODEL_MIN_SAMPLE - 1
        assert block["insufficient"] is True
        assert all(value is None for key, value in block.items() if key.startswith("p"))
    assert day["calls"] == MODEL_MIN_SAMPLE - 1


def test_days_without_rows_are_absent_not_zero(app):
    _seed(
        app,
        [_call(index, days_ago=3, id=f"call_d3_{index}") for index in range(3)]
        + [_call(index, days_ago=1, id=f"call_d1_{index}") for index in range(3)],
    )
    with TestClient(app) as client:
        body = client.get("/api/insights/model?days=7", headers=_auth(app)).json()

    days = [day["day"] for day in body["days"]]
    assert days == sorted(days)
    assert len(days) == 2
    assert _ts(2)[:10] not in days  # the silent day is a gap, not a 0 row


def test_speed_counts_include_the_first_token_and_gen_excludes_it(app):
    """`gen` must divide by the generation window, not the whole call."""
    _seed(
        app,
        [
            _call(
                index,
                usage={"input": 1000, "output": 2000},
                first_token_ms=9000,
                duration_ms=10000,
            )
            for index in range(30)
        ],
    )
    with TestClient(app) as client:
        day = client.get("/api/insights/model?days=7", headers=_auth(app)).json()["days"][0]

    assert day["speed"]["p50"] == 200.0  # 2000 / 10 s
    assert day["gen"]["p50"] == 2000.0  # 2000 / 1 s (10 000 − 9 000 ms)


# --------------------------------------------------------------- coverage/provider
def test_provider_filter_narrows_rows_but_not_coverage(app):
    _seed(
        app,
        [
            _call(0, days_ago=5, id="call_old_1", provider=None),
            _call(1, days_ago=5, id="call_old_2", provider=None),
            _call(2, days_ago=1, id="call_new_1", provider="deepseek-mainland"),
            _call(3, days_ago=1, id="call_new_2", provider="deepseek-mainland"),
        ],
    )
    with TestClient(app) as client:
        all_days = client.get("/api/insights/model?days=7", headers=_auth(app)).json()
        filtered = client.get(
            "/api/insights/model?days=7&provider=deepseek-mainland", headers=_auth(app)
        ).json()

    assert len(all_days["days"]) == 2
    assert all_days["coverage"]["from"] == _ts(5)
    assert filtered["provider"] == "deepseek-mainland"
    assert len(filtered["days"]) == 1, "NULL-provider rows must not match a specific id"
    assert filtered["days"][0]["calls"] == 2
    # Coverage is a property of the table, not of the filter (`window_from` is
    # the only field that follows the request clock).
    assert {key: value for key, value in filtered["coverage"].items() if key != "window_from"} == {
        key: value for key, value in all_days["coverage"].items() if key != "window_from"
    }


def test_coverage_reports_instrumentation_start_and_truncation(app):
    rows = [_call(index, days_ago=2, id=f"call_i_{index}") for index in range(3)]
    # Pre-v10 rows: no first token, no duration column value.
    rows += [
        {
            "id": f"call_old_{index}",
            "started_at": _ts(4),
            "usage": {"input": 700, "output": 100},
            "first_token_ms": None,
            "duration_ms": None,
            "provider": None,
        }
        for index in range(2)
    ]
    # A session pinned at the 500-row cap inside the window → truncated.
    rows += [
        _call(
            index,
            days_ago=1,
            id=f"call_cap_{index:04d}",
            session="ses_cap",
        )
        for index in range(500)
    ]
    _seed(app, rows)

    with TestClient(app) as client:
        body = client.get("/api/insights/model?days=7", headers=_auth(app)).json()

    coverage = body["coverage"]
    assert coverage["from"] == _ts(4), "the earliest row, not the window"
    assert coverage["instrumented_from"] == _ts(2)
    assert coverage["truncated"] is True
    assert coverage["truncated_sessions"] == 1
    assert coverage["window_from"].startswith(_ts(7)[:10])


def test_old_rows_fall_back_to_the_wall_clock_duration(app):
    _seed(
        app,
        [
            {
                "id": f"call_legacy_{index}",
                "started_at": _ts(2),
                "finished_at": _ts(2)[:11] + "12:00:10+00:00",
                "usage": {"input": 1000, "output": 1000},
                "first_token_ms": None,
                "duration_ms": None,
                "provider": None,
            }
            for index in range(30)
        ],
    )
    with TestClient(app) as client:
        day = client.get("/api/insights/model?days=7", headers=_auth(app)).json()["days"][0]

    # 10 s from the ISO strings; `gen`/`ttft` stay empty because no first token.
    assert day["speed"]["p50"] == 100.0
    assert day["gen"] == {"p50": None, "n": 0, "insufficient": True}
    assert day["ttft"] == {"p50": None, "p90": None, "n": 0, "insufficient": True}


# ---------------------------------------------------------------- capability bit
def test_info_advertises_the_model_board(app):
    with TestClient(app) as client:
        info = client.get("/api/info", headers=_auth(app)).json()
    assert INSIGHTS_MODEL in info["capabilities"]


MINIMAL_ADAPTER = r"""
import json, sys
for line in sys.stdin:
    frame = json.loads(line)
    method = frame.get("method")
    if method == "initialize":
        result = {"name": "bare", "version": "1.0.0", "capabilities": {}}
    elif method == "sessions.list":
        result = {"items": []}
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "result": {"ok": True}}), flush=True)
        break
    else:
        result = {}
    print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "result": result}), flush=True)
"""


def test_adapter_mode_does_not_advertise_the_model_board(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    script = tmp_path / "bare_agent.py"
    script.write_text(MINIMAL_ADAPTER, encoding="utf-8")
    monkeypatch.setenv("NINI_RUNTIME", "adapter")
    monkeypatch.setenv("NINI_ADAPTER_CMD", f"{sys.executable} {script}")
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings)
    with TestClient(app) as client:
        client.headers[HEADER] = f"Bearer {app.state.token}"
        info = client.get("/api/info").json()
    assert info["runtime"] == "adapter"
    assert INSIGHTS_MODEL not in info["capabilities"]
