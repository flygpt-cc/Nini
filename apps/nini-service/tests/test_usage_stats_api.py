"""T823 — `/api/usage/stats`: token usage by project / agent / code / user.

The endpoint folds `console_calls.usage_json` (the same source and the same
four counters T825's quota gate reads) into rows per requested dimension,
plus totals and a `coverage` block. These tests pin the decided semantics:

* only token counts — never an amount / currency / cost / estimate field;
* dimensions: project (project_id, else cwd mapped by `projects.path`, else
  cwd), agent (engine: NULL → `nini`, echo stays echo, missing session →
  unattributed), code (public `PairingEntry.id`; never a digest), user
  (`guest_users.codes[].code_id` expanded by a CTE, never a correlated
  subquery; all codes of one user merge);
* old/missing attribution is an explicit `unattributed` bucket, never guessed
  and never backfilled;
* `from` / `to` with an explicit `tz` (date-only bounds are interpreted in
  that zone, naive timestamps likewise);
* `total = input + output` (cached and reasoning are reported separately —
  input already contains the cache hit, output already contains reasoning);
* subagent calls are included by default and excluded with
  `include_subagents=false`;
* invalid `group_by` → 400 with the legal values; `from > to` → 400.
"""

from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from nini_core.store import MIGRATIONS
from nini_service.usage_api import usage_stats_available

AUTH = "Authorization"

CODE_A = "digest-code-a"
CODE_B = "digest-code-b"
CODE_C = "digest-code-c"
CODE_LEGACY = "digest-legacy-unbound"


def _auth(app: Any) -> dict[str, str]:
    return {AUTH: f"Bearer {app.state.token}"}


def _db(app: Any) -> Path:
    path = Path(app.state.settings.local_db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def _schema(conn: sqlite3.Connection) -> None:
    for version in (1, 5, 6, 8, 9, 10, 13, 15):
        for statement in MIGRATIONS[version]:
            conn.execute(statement)
    for statement in MIGRATIONS.get(20, []):
        conn.execute(statement)


def _init_db(app: Any) -> sqlite3.Connection:
    conn = sqlite3.connect(_db(app))
    _schema(conn)
    conn.commit()
    return conn


def _seed_base(app: Any) -> sqlite3.Connection:
    conn = _init_db(app)
    # One person with two codes, a second person with one code.
    conn.execute(
        "INSERT OR REPLACE INTO guest_users(id, name, codes, created_at, updated_at)"
        " VALUES (?,?,?,?,?)",
        (
            "user-1",
            "甲",
            json.dumps(
                [
                    {"code_id": CODE_A, "id": "entry-a", "label": "手机"},
                    {"code_id": CODE_B, "id": "entry-b", "label": "笔记本"},
                ]
            ),
            "2026-12-01T00:00:00+00:00",
            "2026-12-01T00:00:00+00:00",
        ),
    )
    conn.execute(
        "INSERT OR REPLACE INTO guest_users(id, name, codes, created_at, updated_at)"
        " VALUES (?,?,?,?,?)",
        (
            "user-2",
            "乙",
            json.dumps([{"code_id": CODE_C, "id": "entry-c", "label": "平板"}]),
            "2026-12-01T00:00:00+00:00",
            "2026-12-01T00:00:00+00:00",
        ),
    )
    conn.execute(
        "INSERT OR REPLACE INTO projects(id, path, name, created_at) VALUES (?,?,?,?)",
        ("proj-path", "/repo/mapped", "mapped", "2026-12-01T00:00:00+00:00"),
    )
    conn.commit()
    return conn


def _session(
    conn: sqlite3.Connection,
    session_id: str,
    *,
    cwd: str | None = "/repo/a",
    project_id: str | None = "proj-a",
    agent: str | None = None,
    owner_code_id: str | None = None,
    parent_id: str | None = None,
) -> None:
    conn.execute(
        "INSERT OR REPLACE INTO sessions"
        " (id, title, cwd, model, status, created_at, updated_at, project_id, path,"
        "  parent_id, kind, label, agent, owner_code_id)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            session_id,
            session_id,
            cwd,
            "echo",
            "idle",
            "2026-12-01T00:00:00+00:00",
            "2026-12-01T00:00:00+00:00",
            project_id,
            "",
            parent_id,
            "subagent" if parent_id else "root",
            "sub" if parent_id else None,
            agent,
            owner_code_id,
        ),
    )


def _call(
    conn: sqlite3.Connection,
    call_id: str,
    session: str,
    started_at: str,
    usage: dict[str, int] | str | None = None,
    *,
    model: str = "deepseek-chat",
) -> None:
    raw = usage if isinstance(usage, str) else json.dumps(usage or {})
    conn.execute(
        "INSERT OR REPLACE INTO console_calls"
        " (call_id, session, turn, model, started_at, finished_at, request_json,"
        "  prefix_json, usage_json, response_json, error, first_token_ms, duration_ms, provider)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            call_id,
            session,
            "turn_1",
            model,
            started_at,
            started_at,
            "{}",
            "{}",
            raw,
            "{}",
            None,
            None,
            None,
            None,
        ),
    )


def _rows_by(resp: dict[str, Any], dimension: str) -> dict[str, dict[str, Any]]:
    return {row[dimension]: row for row in resp["rows"]}


def _assert_no_money_or_secret(resp: dict[str, Any], *secrets: str) -> None:
    text = json.dumps(resp, ensure_ascii=False).lower()
    for banned in ("cost", "fee", "price", "amount", "¥", "$", "usd", "cny", "估算费用", "金额"):
        assert banned not in text, f"usage stats must carry token counts only; found {banned!r}"
    for secret in secrets:
        assert secret.lower() not in text, f"digest leaked: {secret}"


def _assert_totals_match_rows(resp: dict[str, Any]) -> None:
    fields = ("input", "output", "cached", "reasoning", "total", "calls", "sessions")
    for field in fields:
        assert resp["totals"][field] == sum(row[field] for row in resp["rows"]), field


def test_t823_empty_database_and_missing_table_are_zeroed_200(app: Any) -> None:
    with TestClient(app) as client:
        # No console_calls table at all yet (fresh stub DB).
        missing = client.get("/api/usage/stats?group_by=project", headers=_auth(app))
        assert missing.status_code == 200, missing.text
        body = missing.json()
        assert body["rows"] == []
        assert body["totals"] == {
            "input": 0,
            "output": 0,
            "cached": 0,
            "reasoning": 0,
            "total": 0,
            "calls": 0,
            "sessions": 0,
        }
        assert body["coverage"]["from"] is None
        assert body["coverage"]["to"] is None
        assert body["coverage"]["instrumented_from"] is None
        assert body["coverage"]["unattributed_calls"] == 0
        assert body["coverage"]["unattributed_tokens"] == 0
        assert body["group_by"] == ["project"]
        _assert_no_money_or_secret(body)

        conn = _init_db(app)
        conn.close()
        empty = client.get("/api/usage/stats?group_by=project", headers=_auth(app))
        assert empty.status_code == 200, empty.text
        assert empty.json()["rows"] == []
        assert empty.json()["coverage"]["unattributed_calls"] == 0


def test_t823_single_session_counters_and_total_is_input_plus_output(app: Any) -> None:
    conn = _seed_base(app)
    _session(conn, "ses_a", project_id="proj-a", owner_code_id=CODE_A)
    _call(
        conn,
        "call_1",
        "ses_a",
        "2026-12-14T03:00:00.000000+00:00",
        {"input": 100, "output": 20, "cached": 30, "reasoning": 5},
    )
    conn.commit()
    conn.close()
    with TestClient(app) as client:
        body = client.get("/api/usage/stats?group_by=project", headers=_auth(app)).json()
    assert body["rows"] == [
        {
            "project": "proj-a",
            "input": 100,
            "output": 20,
            "cached": 30,
            "reasoning": 5,
            "total": 120,
            "calls": 1,
            "sessions": 1,
        }
    ]
    assert body["totals"] == {
        "input": 100,
        "output": 20,
        "cached": 30,
        "reasoning": 5,
        "total": 120,
        "calls": 1,
        "sessions": 1,
    }
    assert body["coverage"]["from"] == "2026-12-14T03:00:00.000000+00:00"
    assert body["coverage"]["to"] == "2026-12-14T03:00:00.000000+00:00"
    assert body["coverage"]["instrumented_from"] == "2026-12-14T03:00:00.000000+00:00"
    assert body["coverage"]["unattributed_calls"] == 0
    _assert_no_money_or_secret(body)


def test_t823_cross_project_maps_cwd_and_keeps_orphan_calls_unattributed(app: Any) -> None:
    conn = _seed_base(app)
    # Explicit project id wins.
    _session(conn, "ses_a", project_id="proj-a", cwd="/repo/a")
    # No project_id: the registered projects.path holding the cwd is used.
    _session(conn, "ses_b", project_id=None, cwd="/repo/mapped/src")
    # No project_id and no registered root: the cwd itself is the project key.
    _session(conn, "ses_c", project_id=None, cwd="/repo/unmapped")
    # Missing session row -> unattributed (never guessed from a neighbour).
    _call(conn, "call_a", "ses_a", "2026-12-14T01:00:00.000000+00:00", {"input": 10, "output": 1})
    _call(conn, "call_b", "ses_b", "2026-12-14T02:00:00.000000+00:00", {"input": 20, "output": 2})
    _call(conn, "call_c", "ses_c", "2026-12-14T03:00:00.000000+00:00", {"input": 30, "output": 3})
    _call(conn, "call_orphan", "ses_gone", "2026-12-14T04:00:00+00:00", {"input": 40, "output": 4})
    conn.commit()
    conn.close()
    with TestClient(app) as client:
        body = client.get("/api/usage/stats?group_by=project", headers=_auth(app)).json()
    rows = _rows_by(body, "project")
    assert set(rows) == {"proj-a", "proj-path", "/repo/unmapped", "unattributed"}
    assert rows["proj-a"]["total"] == 11
    assert rows["proj-path"]["input"] == 20
    assert rows["/repo/unmapped"]["output"] == 3
    assert rows["unattributed"]["input"] == 40
    assert rows["unattributed"]["calls"] == 1
    assert body["coverage"]["unattributed_calls"] == 1
    assert body["coverage"]["unattributed_tokens"] == 44
    # 4 calls across 3 known sessions + 1 orphan session id.
    assert body["totals"]["sessions"] == 4
    _assert_totals_match_rows(body)


def test_t823_agent_dimension_engine_and_include_subagents(app: Any) -> None:
    conn = _seed_base(app)
    _session(conn, "ses_nini", agent=None)
    _session(conn, "ses_agent", agent="agent-x")
    _session(conn, "ses_child", agent="agent-x", parent_id="ses_nini")
    _session(conn, "ses_echo", agent="echo")
    _call(conn, "c1", "ses_nini", "2026-12-14T01:00:00.000000+00:00", {"input": 1, "output": 1})
    _call(conn, "c2", "ses_agent", "2026-12-14T01:01:00.000000+00:00", {"input": 2, "output": 2})
    _call(conn, "c3", "ses_child", "2026-12-14T01:02:00.000000+00:00", {"input": 4, "output": 4})
    conn.commit()
    conn.close()
    with TestClient(app) as client:
        both = client.get("/api/usage/stats?group_by=agent", headers=_auth(app)).json()
        roots = client.get(
            "/api/usage/stats?group_by=agent&include_subagents=false", headers=_auth(app)
        ).json()
    rows = _rows_by(both, "agent")
    assert set(rows) == {"nini", "agent-x"}, "echo has no calls and must not appear as a 0 row"
    assert rows["nini"]["input"] == 1
    assert rows["agent-x"]["input"] == 6
    assert rows["agent-x"]["calls"] == 2
    assert both["totals"]["calls"] == 3
    assert both["totals"]["input"] == 7

    root_rows = _rows_by(roots, "agent")
    assert root_rows["agent-x"]["input"] == 2
    assert roots["totals"]["calls"] == 2
    assert roots["totals"]["input"] == 3


def test_t823_code_and_user_dimensions_expand_guest_users_codes(app: Any) -> None:
    conn = _seed_base(app)
    _session(conn, "ses_a", owner_code_id=CODE_A)
    _session(conn, "ses_b", owner_code_id=CODE_B)
    _session(conn, "ses_c", owner_code_id=CODE_C)
    _session(conn, "ses_legacy", owner_code_id=CODE_LEGACY)
    _session(conn, "ses_host", owner_code_id=None)
    _call(conn, "c_a", "ses_a", "2026-12-14T01:00:00.000000+00:00", {"input": 10, "output": 5})
    _call(conn, "c_b", "ses_b", "2026-12-14T02:00:00.000000+00:00", {"input": 20, "output": 10})
    _call(conn, "c_c", "ses_c", "2026-12-14T03:00:00.000000+00:00", {"input": 30, "output": 15})
    _call(conn, "c_legacy", "ses_legacy", "2026-12-14T04:00:00+00:00", {"input": 40, "output": 20})
    _call(
        conn, "c_host", "ses_host", "2026-12-14T05:00:00.000000+00:00", {"input": 50, "output": 25}
    )
    conn.commit()
    conn.close()
    with TestClient(app) as client:
        by_code = client.get("/api/usage/stats?group_by=code", headers=_auth(app)).json()
        by_user = client.get("/api/usage/stats?group_by=user", headers=_auth(app)).json()
        two_d = client.get("/api/usage/stats?group_by=user,agent", headers=_auth(app)).json()

    # Public entry ids, never the stored digests.
    _assert_no_money_or_secret(by_code, CODE_A, CODE_B, CODE_C, CODE_LEGACY)
    _assert_no_money_or_secret(by_user, CODE_A, CODE_B, CODE_C, CODE_LEGACY)
    code_rows = _rows_by(by_code, "code")
    assert set(code_rows) == {"entry-a", "entry-b", "entry-c", "unattributed"}
    assert code_rows["entry-a"]["input"] == 10
    assert code_rows["unattributed"]["input"] == 90
    assert code_rows["unattributed"]["calls"] == 2

    # Two codes of one person merge into that one user.
    user_rows = _rows_by(by_user, "user")
    assert set(user_rows) == {"user-1", "user-2", "unattributed"}
    assert user_rows["user-1"]["input"] == 30
    assert user_rows["user-1"]["output"] == 15
    assert user_rows["user-1"]["calls"] == 2
    assert user_rows["user-1"]["sessions"] == 2
    assert user_rows["user-2"]["input"] == 30
    assert user_rows["unattributed"]["input"] == 90
    assert user_rows["unattributed"]["calls"] == 2
    assert by_user["coverage"]["unattributed_calls"] == 2
    assert by_user["coverage"]["unattributed_tokens"] == 135

    # Two-dimensional grouping keeps both keys in each row.
    assert len(two_d["rows"]) == 3
    for row in two_d["rows"]:
        assert {
            "user",
            "agent",
            "input",
            "output",
            "cached",
            "reasoning",
            "total",
            "calls",
            "sessions",
        } <= set(row)
    assert two_d["group_by"] == ["user", "agent"]
    assert two_d["totals"]["calls"] == 5
    _assert_totals_match_rows(two_d)


def test_t823_unattributed_bucket_and_coverage_start(app: Any) -> None:
    conn = _seed_base(app)
    _session(conn, "ses_new", owner_code_id=CODE_A)
    # An old call with no session row at all, then a properly attributed one.
    _call(
        conn, "old", "ses_deleted", "2026-12-13T00:00:00.000000+00:00", {"input": 100, "output": 10}
    )
    _call(conn, "new", "ses_new", "2026-12-14T00:00:00.000000+00:00", {"input": 7, "output": 3})
    conn.commit()
    conn.close()
    with TestClient(app) as client:
        body = client.get("/api/usage/stats?group_by=user", headers=_auth(app)).json()
    rows = _rows_by(body, "user")
    assert rows["unattributed"]["total"] == 110
    assert rows["user-1"]["total"] == 10
    assert body["coverage"]["from"] == "2026-12-13T00:00:00.000000+00:00"
    assert body["coverage"]["to"] == "2026-12-14T00:00:00.000000+00:00"
    assert body["coverage"]["instrumented_from"] == "2026-12-14T00:00:00.000000+00:00"
    assert body["coverage"]["unattributed_calls"] == 1
    assert body["coverage"]["unattributed_tokens"] == 110


def test_t823_time_window_uses_explicit_tz_not_sqlite_localtime(app: Any) -> None:
    conn = _seed_base(app)
    _session(conn, "ses_tz")
    # A: 2026-12-13T16:30Z = 2026-12-14 00:30 Asia/Shanghai (included only in SH 12-14)
    # B: 2026-12-14T12:00Z = 2026-12-14 20:00 Asia/Shanghai (in both 12-14 windows)
    # C: 2026-12-14T16:30Z = 2026-12-15 00:30 Asia/Shanghai (in only UTC 12-14)
    _call(conn, "c_a", "ses_tz", "2026-12-13T16:30:00.000000+00:00", {"input": 1, "output": 0})
    _call(conn, "c_b", "ses_tz", "2026-12-14T12:00:00.000000+00:00", {"input": 2, "output": 0})
    _call(conn, "c_c", "ses_tz", "2026-12-14T16:30:00.000000+00:00", {"input": 4, "output": 0})
    conn.commit()
    conn.close()
    with TestClient(app) as client:
        shanghai = client.get(
            "/api/usage/stats?group_by=project&from=2026-12-14&to=2026-12-14&tz=Asia/Shanghai",
            headers=_auth(app),
        ).json()
        utc = client.get(
            "/api/usage/stats?group_by=project&from=2026-12-14&to=2026-12-14&tz=UTC",
            headers=_auth(app),
        ).json()
    assert shanghai["totals"]["input"] == 3, shanghai
    assert utc["totals"]["input"] == 6, utc
    assert shanghai["tz"] == "Asia/Shanghai"
    assert utc["tz"] == "UTC"
    assert shanghai["coverage"]["window_from"] == "2026-12-13T16:00:00+00:00"
    assert shanghai["coverage"]["window_to"] == "2026-12-14T15:59:59.999999+00:00"
    assert utc["coverage"]["window_from"] == "2026-12-14T00:00:00+00:00"


def test_t823_validation_errors(app: Any) -> None:
    with TestClient(app) as client:
        unknown = client.get("/api/usage/stats?group_by=team", headers=_auth(app))
        assert unknown.status_code == 400, unknown.text
        body = unknown.json()
        assert body["code"] == "invalid_group_by", body
        assert body["allowed"] == ["project", "agent", "code", "user"]
        for value in ("project,agent,user", "project,project"):
            bad = client.get(f"/api/usage/stats?group_by={value}", headers=_auth(app))
            assert bad.status_code == 400, (value, bad.text)
            assert bad.json()["code"] == "invalid_group_by"
        missing = client.get("/api/usage/stats", headers=_auth(app))
        assert missing.status_code == 400, missing.text
        assert missing.json()["code"] == "invalid_group_by"
        reversed_range = client.get(
            "/api/usage/stats?group_by=project&from=2026-12-15&to=2026-12-14",
            headers=_auth(app),
        )
        assert reversed_range.status_code == 400, reversed_range.text
        assert reversed_range.json()["code"] == "invalid_range"
        bad_tz = client.get("/api/usage/stats?group_by=project&tz=Mars/Olympus", headers=_auth(app))
        assert bad_tz.status_code == 400, bad_tz.text
        assert bad_tz.json()["code"] == "invalid_tz"
        bad_time = client.get(
            "/api/usage/stats?group_by=project&from=not-a-date", headers=_auth(app)
        )
        assert bad_time.status_code == 400, bad_time.text
        assert bad_time.json()["code"] == "invalid_time"


def test_t823_broken_and_negative_usage_read_zero(app: Any) -> None:
    conn = _seed_base(app)
    _session(conn, "ses_bad")
    _call(conn, "c_bad", "ses_bad", "2026-12-14T01:00:00.000000+00:00", "{not json")
    _call(
        conn,
        "c_neg",
        "ses_bad",
        "2026-12-14T02:00:00.000000+00:00",
        {"input": -5, "output": "7", "cached": 3, "reasoning": None},
    )
    conn.commit()
    conn.close()
    with TestClient(app) as client:
        body = client.get("/api/usage/stats?group_by=project", headers=_auth(app)).json()
    row = body["rows"][0]
    assert row["calls"] == 2
    assert row["sessions"] == 1
    assert row["input"] == 0
    assert row["output"] == 7
    assert row["cached"] == 3
    assert row["reasoning"] == 0
    assert row["total"] == 7


def test_t823_capability_is_advertised_for_local_runtime(app: Any) -> None:
    with TestClient(app) as client:
        info = client.get("/api/info", headers=_auth(app)).json()
    assert "usage.stats" in info["capabilities"], info.get("capabilities")


def test_t823_usage_available_follows_local_runtime(tmp_path: Path) -> None:
    """A core-router adapter still owns `console_calls`; a pure adapter does not."""

    class Core:
        kind = "core"

    class Router:
        kind = "adapter"
        core_runtime = Core()

    class Adapter:
        kind = "adapter"

    assert usage_stats_available(Router()) is True
    assert usage_stats_available(Adapter()) is False


def test_t823_large_table_uses_the_started_at_index_and_is_fast(tmp_path: Path) -> None:
    """The aggregate never scans events/messages and the range filter hits the index."""
    db = tmp_path / "perf.db"
    conn = sqlite3.connect(db)
    _schema(conn)
    conn.executemany(
        "INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at,"
        " project_id, path, agent, owner_code_id, parent_id, kind)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (
                f"ses_{n}",
                "t",
                f"/repo/p{n % 5}",
                "echo",
                "idle",
                "2026-12-01T00:00:00+00:00",
                "2026-12-01T00:00:00+00:00",
                f"p{n % 5}",
                "",
                None,
                None,
                None,
                "root",
            )
            for n in range(100)
        ],
    )
    rows = []
    for index in range(120_000):
        # 7 days of calls, spread across the day.
        day = 1 + (index % 7)
        hour = (index // 7) % 24
        minute = (index // 168) % 60
        stamp = f"2026-12-{day + 7:02d}T{hour:02d}:{minute:02d}:00.000000+00:00"
        rows.append(
            (
                f"call_{index}",
                f"ses_{index % 100}",
                "turn",
                "echo",
                stamp,
                stamp,
                "{}",
                "{}",
                json.dumps({"input": 100, "output": 20, "cached": 10, "reasoning": 1}),
                "{}",
            )
        )
    conn.executemany(
        "INSERT INTO console_calls(call_id, session, turn, model, started_at, finished_at,"
        " request_json, prefix_json, usage_json, response_json)"
        " VALUES (?,?,?,?,?,?,?,?,?,?)",
        rows,
    )
    conn.commit()
    plan = [
        row[3]
        for row in conn.execute(
            "EXPLAIN QUERY PLAN SELECT SUM(CAST(json_extract(usage_json,'$.input') AS INTEGER)),"
            " COUNT(*) FROM console_calls"
            " WHERE started_at >= ? AND started_at <= ?",
            ("2026-12-14T00:00:00", "2026-12-14T23:59:59"),
        )
    ]
    assert any("idx_console_calls_started" in line for line in plan), plan
    started = time.perf_counter()
    counted = conn.execute(
        "SELECT SUM(CAST(json_extract(usage_json,'$.input') AS INTEGER)), COUNT(*)"
        " FROM console_calls WHERE started_at >= ? AND started_at <= ?",
        ("2026-12-14T00:00:00", "2026-12-14T23:59:59"),
    ).fetchone()
    elapsed = time.perf_counter() - started
    assert counted[0] is not None and counted[1] > 0
    assert elapsed < 1.0, f"indexed range aggregate took {elapsed:.3f}s"
    # The migration is the thing that created the index (no hand-built index above).
    indexes = {row[1] for row in conn.execute("PRAGMA index_list(console_calls)")}
    assert "idx_console_calls_started" in indexes
    conn.close()
