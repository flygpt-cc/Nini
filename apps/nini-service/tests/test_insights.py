"""`GET /api/insights/context` — the aggregate the Web board reads.

The endpoint folds the persisted `message.completed` events (each carrying
`usage` and, after the instrumentation, `context.trigger`) into one read-only
body. These tests pin the arithmetic on a hand-built event log: trigger buckets,
weighted and percentile cache ratios, non-cached totals per turn, the daily
series, the session cards, the empty-week shape, argument validation and the
`insights.context` capability bit.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
from datetime import timedelta
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from nini_service.insights_api import (
    INSIGHTS_CONTEXT,
    _aggregate,
    _reader,
    _Step,
    event_db_path,
    insights_available,
)
from nini_service.models import iso, now

HEADERS = "Authorization"


def _auth(app) -> dict[str, str]:
    return {HEADERS: f"Bearer {app.state.token}"}


def _ts(days_ago: int) -> str:
    return iso(now() - timedelta(days=days_ago))


def _usage_input(input_tokens: int, cached_tokens: int) -> dict:
    return {
        "input_tokens": input_tokens,
        "output_tokens": 10,
        "reasoning_tokens": 0,
        "cached_tokens": cached_tokens,
    }


def _completed(
    *,
    input_tokens: int,
    cached_tokens: int,
    trigger: str | None,
    with_context: bool = True,
    usage: bool = True,
    usage_scope: str | None = None,
    window_moved: bool | None = None,
    floor_lost: bool | None = None,
    refetched: bool | None = None,
    rows_fetched: int | None = None,
    window_start: str | None = None,
) -> dict:
    """One `message.completed` payload as the agent now publishes it.

    The health kwargs are omitted unless given, so the helper can still build
    "old (pre-telemetry)" rows for the denominators test.
    """
    data: dict = {}
    if usage:
        data["usage"] = _usage_input(input_tokens, cached_tokens)
    if with_context:
        context: dict = {
            "messages": 60,
            "chars": 149_027,
            "limit_messages": 60,
            "limit_chars": 200_000,
            "dropped_messages": 9,
            "dropped_by_window": 0,
            "dropped_by_chars": 9,
            "truncated_messages": 3,
        }
        if trigger is not None:
            context["trigger"] = trigger
            # New key: the prefix signal the trigger was derived from.
            context["window_moved"] = trigger in ("message_count", "both")
        for key, value in (
            ("window_moved", window_moved),
            ("floor_lost", floor_lost),
            ("refetched", refetched),
            ("rows_fetched", rows_fetched),
            ("window_start", window_start),
        ):
            if value is not None:
                context[key] = value
        data["context"] = context
    if usage_scope is not None:
        data["usage_scope"] = usage_scope
    return data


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


def _seed(app) -> None:
    """A small week with every trigger bucket, a turn-scoped row and stale rows."""
    db = app.state.settings.local_db_path
    events: list[tuple[int, str, str, str | None, dict]] = [
        # -- session A: one of each trigger, plus two pre-instrumentation rows.
        (
            1,
            _ts(1),
            "message.completed",
            "ses_A",
            _completed(input_tokens=1000, cached_tokens=1000, trigger="none"),
        ),
        (
            2,
            _ts(1),
            "message.completed",
            "ses_A",
            _completed(input_tokens=1000, cached_tokens=0, trigger="char_count"),
        ),
        (
            3,
            _ts(2),
            "message.completed",
            "ses_A",
            _completed(input_tokens=2000, cached_tokens=1000, trigger="char_count"),
        ),
        # Turn boundary for session A (a turn may span several steps).
        (4, _ts(2), "turn.finished", "ses_A", {"reason": "completed", "steps": 3}),
        # input_tokens == 0: a step, but not a *measured* one (no ratio).
        (
            5,
            _ts(2),
            "message.completed",
            "ses_A",
            _completed(input_tokens=0, cached_tokens=0, trigger="message_count"),
        ),
        (
            6,
            _ts(3),
            "message.completed",
            "ses_A",
            _completed(input_tokens=500, cached_tokens=0, trigger="both"),
        ),
        # Old data: no `context` block at all → unknown.
        (
            7,
            _ts(3),
            "message.completed",
            "ses_A",
            _completed(input_tokens=500, cached_tokens=0, trigger=None, with_context=False),
        ),
        # Old data: a `context` block without `trigger` → unknown.
        (
            8,
            _ts(3),
            "message.completed",
            "ses_A",
            _completed(input_tokens=500, cached_tokens=0, trigger=None),
        ),
        # -- session B: two window-trimmed steps.
        (
            9,
            _ts(1),
            "message.completed",
            "ses_B",
            _completed(input_tokens=2000, cached_tokens=500, trigger="message_count"),
        ),
        (
            10,
            _ts(1),
            "message.completed",
            "ses_B",
            _completed(input_tokens=2000, cached_tokens=1000, trigger="message_count"),
        ),
        # -- excluded: a turn-scoped aggregate row.
        (
            11,
            _ts(1),
            "message.completed",
            "ses_C",
            _completed(
                input_tokens=9999, cached_tokens=0, trigger="char_count", usage_scope="turn"
            ),
        ),
        # -- excluded: no `usage` at all (not a model round).
        (
            12,
            _ts(1),
            "message.completed",
            "ses_C",
            _completed(input_tokens=0, cached_tokens=0, trigger="char_count", usage=False),
        ),
        # -- excluded: outside the 7-day window.
        (
            13,
            _ts(30),
            "message.completed",
            "ses_D",
            _completed(input_tokens=1000, cached_tokens=0, trigger="char_count"),
        ),
    ]
    _write_events(db, events)


# ------------------------------------------------------------------ happy path
def test_aggregates_triggers_and_cache_ratios(app):
    with TestClient(app) as client:
        _seed(app)
        response = client.get("/api/insights/context?days=7", headers=_auth(app))

    assert response.status_code == 200, response.text
    body = response.json()

    assert body["window_days"] == 7
    assert body["generated_at"].endswith("Z")

    # Nine steps with usage in the window; one of them reported no input tokens,
    # so it counts as a step but carries no cache ratio.
    assert body["steps"] == {"total": 9, "measured": 8}
    # No `sessions` table in this file at all → nothing is known to be imported.
    assert body["excluded_imported"] == 0
    assert sum(body["triggers"].values()) == body["steps"]["total"]

    # input 10 000 - 1 000 (ses_A has 6 000 in, 2 000 cached; ses_B 4 000 in,
    # 1 500 cached) → weighted 3 500 / 9 500.
    assert body["cached_ratio"]["weighted"] == pytest.approx(0.3684, abs=1e-4)
    # Per-step ratios: 1, 0, .5, 0, 0, 0, .25, .5 → p50 0.125, p90 0.65.
    assert body["cached_ratio"]["p50"] == pytest.approx(0.125)
    assert body["cached_ratio"]["p90"] == pytest.approx(0.65)
    assert body["cached_ratio"]["p50"] <= body["cached_ratio"]["p90"]

    assert body["non_cached_tokens"]["total"] == 6000
    # Turn boundaries split session A into 2 000 + 1 500; session B is one turn
    # of 2 500 → median of [1 500, 2 000, 2 500] is 2 000.
    assert body["non_cached_tokens"]["per_turn_p50"] == 2000

    assert body["triggers"] == {
        "none": 1,
        "message_count": 3,
        "char_count": 2,
        "both": 1,
        "unknown": 2,
    }
    assert sum(body["triggers"].values()) == body["steps"]["total"]

    series = {row["date"]: row for row in body["series"]}
    assert sorted(series) == [_ts(3)[:10], _ts(2)[:10], _ts(1)[:10]]
    day_one = series[_ts(1)[:10]]
    assert day_one["steps"] == 4
    assert day_one["non_cached"] == 3500
    assert day_one["cached_ratio"] == pytest.approx(0.4167, abs=1e-4)
    assert day_one["triggers"] == {
        "none": 1,
        "message_count": 2,
        "char_count": 1,
        "both": 0,
        "unknown": 0,
    }

    sessions = body["sessions"]
    assert [card["id"] for card in sessions] == ["ses_A", "ses_B"], "worst miss first"
    assert sessions[0] == {
        "id": "ses_A",
        "title": "",
        "steps": 7,
        "cached_ratio": pytest.approx(0.3636, abs=1e-4),
        "non_cached": 3500,
        # Only the buckets that happened, so a card never renders "none: 0".
        "triggers": {"none": 1, "message_count": 1, "char_count": 2, "both": 1, "unknown": 2},
    }
    assert sessions[1]["non_cached"] == 2500
    assert sessions[1]["triggers"] == {"message_count": 2}


def test_limit_caps_the_session_cards(app):
    with TestClient(app) as client:
        _seed(app)
        one = client.get("/api/insights/context?days=7&limit=1", headers=_auth(app))
        both = client.get("/api/insights/context?days=7&limit=2", headers=_auth(app))

    assert [card["id"] for card in one.json()["sessions"]] == ["ses_A"]
    assert [card["id"] for card in both.json()["sessions"]] == ["ses_A", "ses_B"]
    # `limit` only trims the cards; the totals always describe the whole window.
    assert one.json()["steps"] == both.json()["steps"] == {"total": 9, "measured": 8}


def test_turn_scoped_and_usage_less_rows_are_excluded(app):
    with TestClient(app) as client:
        db = app.state.settings.local_db_path
        _write_events(
            db,
            [
                (
                    1,
                    _ts(1),
                    "message.completed",
                    "ses_T",
                    _completed(
                        input_tokens=5000, cached_tokens=0, trigger="char_count", usage_scope="turn"
                    ),
                ),
                (
                    2,
                    _ts(1),
                    "message.completed",
                    "ses_T",
                    _completed(input_tokens=0, cached_tokens=0, trigger="char_count", usage=False),
                ),
            ],
        )
        body = client.get("/api/insights/context?days=7", headers=_auth(app)).json()

    assert body["steps"] == {"total": 0, "measured": 0}
    assert body["triggers"]["char_count"] == 0
    assert body["sessions"] == []


# ------------------------------------------------------- imported opencode rows
def _write_sessions(db_path, rows: list[tuple[str, str, str | None]]) -> None:
    """A minimal `sessions` table: id + title + the provenance column."""
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS sessions ("
            " id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', source TEXT)"
        )
        conn.executemany(
            "INSERT OR REPLACE INTO sessions (id, title, source) VALUES (?, ?, ?)", rows
        )
        conn.commit()


def test_imported_opencode_history_is_excluded_from_the_board(app):
    """One 2 870-step import must not drown the native sessions.

    `sessions.source` is the provenance column (`NULL` = local row); the
    opencode importer sets `source='opencode'` and ids like `oc_…`. The board
    counts native steps only and reports the dropped ones as
    `excluded_imported`.
    """
    with TestClient(app) as client:
        db = app.state.settings.local_db_path
        _write_sessions(
            db,
            [("ses_native", "Native", None), ("oc_abc123", "Imported", "opencode")],
        )
        _write_events(
            db,
            [
                # Native: one cached step.
                (
                    1,
                    _ts(1),
                    "message.completed",
                    "ses_native",
                    _completed(input_tokens=1000, cached_tokens=500, trigger="none"),
                ),
                # Imported: huge, no `context` block, different cache semantics.
                (
                    2,
                    _ts(1),
                    "message.completed",
                    "oc_abc123",
                    _completed(
                        input_tokens=99999, cached_tokens=0, trigger=None, with_context=False
                    ),
                ),
                (
                    3,
                    _ts(1),
                    "message.completed",
                    "oc_abc123",
                    _completed(input_tokens=88888, cached_tokens=0, trigger="char_count"),
                ),
                (4, _ts(1), "turn.finished", "oc_abc123", {"reason": "completed", "steps": 2}),
            ],
        )
        body = client.get("/api/insights/context?days=7", headers=_auth(app)).json()

    # The two imported steps are accounted for, but nowhere else.
    assert body["excluded_imported"] == 2
    assert body["steps"] == {"total": 1, "measured": 1}
    assert body["triggers"] == {
        "none": 1,
        "message_count": 0,
        "char_count": 0,
        "both": 0,
        "unknown": 0,
    }
    assert sum(body["triggers"].values()) == body["steps"]["total"]
    # Totals, series and cards only see the native step.
    assert body["non_cached_tokens"]["total"] == 500
    assert body["cached_ratio"]["weighted"] == pytest.approx(0.5)
    assert [card["id"] for card in body["sessions"]] == ["ses_native"]
    assert body["sessions"][0]["title"] == "Native"
    assert sum(row["steps"] for row in body["series"]) == 1
    assert sum(row["non_cached"] for row in body["series"]) == 500


def test_imported_rows_are_recognised_by_source_not_by_id(app):
    """`source` is the criterion: an `oc_` id whose row says NULL is native.

    Guessing from the id prefix would hide a real session the moment an
    importer changes its prefix; the column is what the store documents.
    """
    with TestClient(app) as client:
        db = app.state.settings.local_db_path
        _write_sessions(db, [("oc_looks_imported", "Actually native", None)])
        _write_events(
            db,
            [
                (
                    1,
                    _ts(1),
                    "message.completed",
                    "oc_looks_imported",
                    _completed(input_tokens=1000, cached_tokens=0, trigger="message_count"),
                ),
            ],
        )
        body = client.get("/api/insights/context?days=7", headers=_auth(app)).json()

    assert body["excluded_imported"] == 0
    assert body["steps"]["total"] == 1
    assert [card["id"] for card in body["sessions"]] == ["oc_looks_imported"]


# ------------------------------------------------------------------ empty state
def test_empty_event_log_is_all_zeros(app):
    with TestClient(app) as client:
        response = client.get("/api/insights/context", headers=_auth(app))

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["window_days"] == 7, "the documented default"
    assert body["steps"] == {"total": 0, "measured": 0}
    assert body["excluded_imported"] == 0
    assert body["cached_ratio"] == {"weighted": 0.0, "p50": 0.0, "p90": 0.0}
    assert body["non_cached_tokens"] == {"total": 0, "per_turn_p50": 0}
    assert body["triggers"] == {
        "none": 0,
        "message_count": 0,
        "char_count": 0,
        "both": 0,
        "unknown": 0,
    }
    assert body["series"] == []
    assert body["sessions"] == []


# ---------------------------------------------------------------- validation
@pytest.mark.parametrize(
    "query",
    ["days=0", "days=91", "days=-1", "limit=0", "limit=201", "limit=-5"],
)
def test_out_of_range_arguments_are_422(app, query):
    with TestClient(app) as client:
        response = client.get(f"/api/insights/context?{query}", headers=_auth(app))
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "unprocessable"


@pytest.mark.parametrize("query", ["days=1", "days=90", "limit=1", "limit=200"])
def test_range_edges_are_accepted(app, query):
    with TestClient(app) as client:
        response = client.get(f"/api/insights/context?{query}", headers=_auth(app))
    assert response.status_code == 200, response.text


def test_non_integer_arguments_are_422(app):
    with TestClient(app) as client:
        response = client.get("/api/insights/context?days=week", headers=_auth(app))
    assert response.status_code == 422


# --------------------------------------------------------------- capability bit
def test_info_advertises_the_insights_endpoint(app):
    with TestClient(app) as client:
        info = client.get("/api/info", headers=_auth(app)).json()
    assert INSIGHTS_CONTEXT in info["capabilities"]


def test_core_runtime_reads_its_own_event_log(core_live):
    """The core path (`runtime.store.db`) must aggregate a real turn, not zeros."""
    import time as clock

    import httpx

    server = core_live
    with httpx.Client(base_url=server.http, headers=server.headers, timeout=30) as api:
        session = api.post("/api/sessions", json={}).json()
        prompt = api.post(f"/api/sessions/{session['id']}/prompt", json={"text": "hello core"})
        assert prompt.status_code == 200, prompt.text

        deadline = clock.monotonic() + 15
        body: dict = {}
        while clock.monotonic() < deadline:
            body = api.get("/api/insights/context?days=1").json()
            if body["steps"]["total"] >= 1:
                break
            clock.sleep(0.1)

    assert body["steps"]["total"] >= 1, "the core event log must be readable here"
    assert body["steps"]["measured"] >= 1
    # Steps published by this build carry `context`, so nothing is "unknown".
    assert body["triggers"]["unknown"] == 0
    assert sum(body["triggers"].values()) == body["steps"]["total"]
    assert [card["id"] for card in body["sessions"]] == [session["id"]]


def test_adapter_mode_does_not_advertise_insights(tmp_path):
    class Adapter:
        kind = "adapter"

    settings = SimpleNamespace(local_db_path=tmp_path / "local.db")
    assert insights_available(Adapter()) is False
    assert event_db_path(Adapter(), settings) is None


def test_adapter_router_with_core_runtime_keeps_local_insights(tmp_path):
    """A multi-agent router serving a `transport = "core"` profile still reads
    the core store: the data is on this machine, so the boards stay available."""

    class Store:
        path = tmp_path / "core.db"

    class Core:
        kind = "core"
        store = Store()

    class Router:
        kind = "adapter"
        core_runtime = Core()

    settings = SimpleNamespace(local_db_path=tmp_path / "local.db")
    assert insights_available(Router()) is True
    assert event_db_path(Router(), settings) == tmp_path / "core.db"


def test_adapter_router_core_runtime_falls_back_to_local_db_path(tmp_path):
    class Core:
        kind = "core"

    class Router:
        kind = "adapter"
        core_runtime = Core()

    settings = SimpleNamespace(local_db_path=tmp_path / "local.db")
    assert event_db_path(Router(), settings) == tmp_path / "local.db"


def test_adapter_router_reader_reads_the_core_store(tmp_path):
    db = tmp_path / "core.db"
    with sqlite3.connect(db) as conn:
        conn.execute("CREATE TABLE events (seq INTEGER, ts TEXT, type TEXT, data TEXT)")
        conn.commit()

    class Store:
        path = db

    class Core:
        kind = "core"
        store = Store()

    class Router:
        kind = "adapter"
        core_runtime = Core()

    class Adapter:
        kind = "adapter"

    settings = SimpleNamespace(local_db_path=tmp_path / "local.db")

    async def read(runtime):
        async with _reader(runtime, settings) as connection:
            if connection is None:
                return None
            cursor = await connection.execute("SELECT COUNT(*) FROM events")
            row = await cursor.fetchone()
            return row[0]

    assert asyncio.run(read(Router())) == 0
    assert asyncio.run(read(Adapter())) is None


# --------------------------------------------------- aggregate edge behaviour
def test_unknown_trigger_bucket_absorbs_unexpected_values():
    """A `trigger` a newer core might add must not crash an older daemon."""
    rows = [
        ["ses_A", 1, _ts(1), 1000, 0, "window_and_chars"],  # future taxonomy
        ["ses_A", 2, _ts(1), 1000, 0, None],  # missing context
    ]
    body = _aggregate(
        steps=[_Step(row) for row in rows],
        boundaries={},
        titles={"ses_A": "A"},
        excluded_imported=0,
        window_days=7,
        limit=50,
        generated_at=_ts(0),
    )
    assert body["triggers"] == {
        "none": 0,
        "message_count": 0,
        "char_count": 0,
        "both": 0,
        "unknown": 2,
    }


# ------------------------------------------------------------ context health
def test_insights_context_health_counts(app):
    """Health fields count only the steps that carry them (old data is skipped)."""
    db = app.state.settings.local_db_path
    old_row = _completed(input_tokens=1000, cached_tokens=0, trigger="char_count")
    old_row["context"].pop("window_moved", None)

    events = [
        # New telemetry: two moved, two floor-lost, one refetch.
        (
            1,
            _ts(1),
            "message.completed",
            "ses_H",
            _completed(
                input_tokens=1000,
                cached_tokens=900,
                trigger="message_count",
                window_moved=True,
                floor_lost=False,
                refetched=False,
                rows_fetched=312,
                window_start="msg_a",
            ),
        ),
        (
            2,
            _ts(1),
            "message.completed",
            "ses_H",
            _completed(
                input_tokens=1000,
                cached_tokens=900,
                trigger="both",
                window_moved=True,
                floor_lost=True,
                refetched=True,
                rows_fetched=300,
                window_start="msg_b",
            ),
        ),
        (
            3,
            _ts(1),
            "message.completed",
            "ses_H",
            _completed(
                input_tokens=1000,
                cached_tokens=900,
                trigger="none",
                window_moved=False,
                floor_lost=True,
                refetched=False,
                rows_fetched=100,
                window_start="msg_c",
            ),
        ),
        # Pre-telemetry row: has a trigger but none of the health fields.
        (4, _ts(1), "message.completed", "ses_H", old_row),
        (
            5,
            _ts(1),
            "message.completed",
            "ses_H",
            _completed(
                input_tokens=1000,
                cached_tokens=900,
                trigger="none",
                window_moved=False,
                floor_lost=False,
                refetched=False,
                rows_fetched=200,
                window_start="msg_e",
            ),
        ),
    ]
    with TestClient(app) as client:
        _write_events(db, events)
        body = client.get("/api/insights/context?days=7", headers=_auth(app)).json()

    # Denominators are the four rows that carry each field; the old row is out.
    assert body["context_health"] == {
        "window_moved_steps": 2,
        "floor_lost_steps": 2,
        "refetched_steps": 1,
        "avg_rows_fetched": 228.0,
    }
    # The trigger buckets are untouched by the new block.
    assert body["steps"] == {"total": 5, "measured": 5}
    assert sum(body["triggers"].values()) == body["steps"]["total"]


def test_context_health_is_zero_when_there_are_no_steps():
    body = _aggregate(
        steps=[],
        boundaries={},
        titles={},
        excluded_imported=0,
        window_days=7,
        limit=50,
        generated_at="2026-12-06T00:00:00Z",
    )
    assert body["context_health"] == {
        "window_moved_steps": 0,
        "floor_lost_steps": 0,
        "refetched_steps": 0,
        "avg_rows_fetched": 0.0,
    }
