"""T1376 — opencode subagent and background-job integration.

`OpenCodeHttpAdapter` now declares ``sessions.subagents`` and ``sessions.jobs``:

* ``subagent_summaries`` maps opencode child sessions (``parentID``) to the
  contract §33 aggregate, using ``/api/session/active`` for the live running
  flag and falling back to the read-only ``session_v2`` sqlite mirror when the
  HTTP service is unreachable;
* ``list_session_jobs`` maps ``GET /api/experimental/job`` rows to the daemon
  ``/api/shell/jobs`` shape, excluding ``kind='subagent'`` (those are the
  children above, never a second "background job" count), with a sqlite ``job``
  fallback;
* ``cancel_session_job`` performs the real ``POST /api/experimental/job/{id}/cancel``
  call, and ``abort`` keeps calling ``POST /api/session/{id}/interrupt``.
"""

from __future__ import annotations

import asyncio
import sqlite3
from pathlib import Path
from typing import Any

from nini_acp_bridge.live import Service
from nini_acp_bridge.opencode_http import (
    OpenCodeHttpAdapter,
    list_jobs_from_db,
    subagent_summaries_from_db,
)


def _db(path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(path)
    connection.execute(
        "create table session_v2 ("
        " id text primary key, parent_id text, agent text, title text,"
        " time_created integer not null, time_updated integer not null,"
        " time_busy integer, time_idle integer, cost real default 0,"
        " tokens_input integer default 0, tokens_output integer default 0,"
        " tokens_reasoning integer default 0, tokens_cache_read integer default 0,"
        " tokens_cache_write integer default 0, idle_outcome text)"
    )
    connection.execute(
        "create table job ("
        " notification_id text primary key, id text not null, session_id text not null,"
        " child_session_id text, kind text not null, title text, status text not null,"
        " output text, error text, recovery text not null,"
        " time_created integer not null, time_updated integer not null)"
    )
    return connection


def _session(
    connection: sqlite3.Connection,
    session_id: str,
    *,
    parent: str,
    agent: str = "explore",
    title: str = "",
    created: int = 1_000,
    updated: int = 2_000,
    busy: int | None = None,
    idle: int | None = None,
    tokens: tuple[int, int, int, int, int] = (0, 0, 0, 0, 0),
    cost: float = 0.0,
    outcome: str | None = None,
) -> None:
    connection.execute(
        "insert into session_v2 (id, parent_id, agent, title, time_created, time_updated,"
        " time_busy, time_idle, cost, tokens_input, tokens_output, tokens_reasoning,"
        " tokens_cache_read, tokens_cache_write, idle_outcome)"
        " values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (session_id, parent, agent, title, created, updated, busy, idle, cost, *tokens, outcome),
    )


def _job(
    connection: sqlite3.Connection,
    job_id: str,
    *,
    session: str,
    kind: str = "shell",
    title: str = "sleep 60",
    status: str = "running",
    child: str | None = None,
    created: int = 1_000,
) -> None:
    connection.execute(
        "insert into job values (?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            f"msg_{job_id}",
            job_id,
            session,
            child,
            kind,
            title,
            status,
            None,
            None,
            "manual",
            created,
            created,
        ),
    )


def _seed(path: Path) -> None:
    connection = _db(path)
    # T1381: a live run has **both** timestamps (busy > idle); a one-sided busy
    # row is a crashed run's leftover and must not count as running.
    _session(connection, "ses_child_run", parent="ses_parent", busy=1_100, idle=1_000)
    _session(connection, "ses_child_idle", parent="ses_parent", created=900, updated=1_500)
    _session(
        connection,
        "ses_grand_run",
        parent="ses_child_run",
        agent="review",
        busy=1_100,
        idle=1_000,
    )
    _session(
        connection,
        "ses_child_error",
        parent="ses_parent",
        created=500,
        updated=800,
        idle=900,
        outcome="failed",
    )
    _job(connection, "job_shell_run", session="ses_parent", status="running")
    _job(
        connection,
        "job_shell_done",
        session="ses_parent",
        status="completed",
        title="pnpm build",
        created=900,
    )
    _job(
        connection,
        "ses_child_run",
        session="ses_parent",
        kind="subagent",
        status="running",
        title="explore",
        child="ses_child_run",
    )
    _job(
        connection,
        "job_child_shell",
        session="ses_child_run",
        status="running",
        title="grep -r TODO .",
        created=700,
    )
    connection.commit()
    connection.close()


def test_sqlite_subagent_summaries_and_jobs(tmp_path: Path) -> None:
    db = tmp_path / "opencode.db"
    _seed(db)

    summaries = subagent_summaries_from_db(["ses_parent", "ses_child_run", "ses_missing"], path=db)
    assert set(summaries) == {"ses_parent", "ses_child_run"}
    parent = summaries["ses_parent"]
    assert parent["total"] == 3
    assert parent["descendants"] == 3
    assert parent["running"] == 1  # busy > idle (both sides present)
    by_id = {child["id"]: child for child in parent["children"]}
    assert by_id["ses_child_run"]["status"] == "running"
    assert by_id["ses_child_run"]["finished_at"] is None
    assert by_id["ses_child_run"]["label"] == "explore"
    assert by_id["ses_child_idle"]["status"] == "idle"
    assert by_id["ses_child_idle"]["finished_at"].endswith("Z")
    assert by_id["ses_child_error"]["status"] == "error"
    # A child can be a parent of its own direct child.
    assert summaries["ses_child_run"]["children"][0]["id"] == "ses_grand_run"
    assert summaries["ses_child_run"]["children"][0]["label"] == "review"

    jobs = list_jobs_from_db("ses_parent", path=db)
    ids = [row["job_id"] for row in jobs]
    # `kind='subagent'` is excluded (it is listed as a child, never a job) and
    # jobs owned by descendant subagent sessions are included.
    assert ids == ["job_shell_run", "job_shell_done", "job_child_shell"]
    assert all(row["id"] == row["job_id"] for row in jobs)
    run = next(row for row in jobs if row["job_id"] == "job_shell_run")
    assert run["status"] == "running" and run["command"] == "sleep 60"
    assert run["started_at"].endswith("Z")
    done = next(row for row in jobs if row["job_id"] == "job_shell_done")
    assert done["status"] == "exited"

    # Missing DB / missing tables degrade to empty, never raise.
    missing = tmp_path / "missing.db"
    assert subagent_summaries_from_db(["ses_parent"], path=missing) == {}
    assert list_jobs_from_db("ses_parent", path=missing) == []
    empty = sqlite3.connect(tmp_path / "empty.db")
    empty.close()
    assert list_jobs_from_db("ses_parent", path=tmp_path / "empty.db") == []


def _http_adapter(handler: Any, *, db: Path | None = None) -> OpenCodeHttpAdapter:
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
    adapter.opencode_db = db
    calls: list[tuple[str, str, Any]] = []

    async def fake_request(method: str, path: str, body: Any = None) -> Any:
        calls.append((method, path, body))
        return handler(method, path, body)

    adapter._request = fake_request  # type: ignore[method-assign]
    adapter._calls = calls  # type: ignore[attr-defined]
    return adapter


def _raw_session(
    session_id: str, *, parent: str | None = None, agent: str = "explore", created: int = 1000
) -> dict[str, Any]:
    return {
        "id": session_id,
        "parentID": parent,
        "agent": agent,
        "title": f"title {session_id}",
        "cost": 0.25,
        "tokens": {"input": 10, "output": 5, "reasoning": 1, "cache": {"read": 20, "write": 2}},
        "time": {"created": created, "updated": created + 100},
    }


def test_http_subagent_summaries_use_active_map(tmp_path: Path) -> None:
    parent = "ses_parent"
    raw = [
        _raw_session("ses_child_run", parent=parent, created=2000),
        _raw_session("ses_child_idle", parent=parent, created=1000),
        _raw_session("ses_other_root"),
    ]
    # The idle child has busy > idle in this payload; only `/api/session/active`
    # is authoritative for "running right now", so it must be reported idle.
    raw[1]["time"].update({"busy": 1100, "idle": 1200})
    raw[0]["time"]["busy"] = 2001

    def handler(method: str, path: str, _body: Any) -> Any:
        if method == "GET" and path == "/api/session/active":
            return {"data": {"ses_child_run": {"type": "running"}}}
        if method == "GET" and path.startswith("/api/session?"):
            return {"data": raw, "cursor": None}
        raise AssertionError(f"unexpected {method} {path}")

    adapter = _http_adapter(handler, db=tmp_path / "missing.db")
    summaries = asyncio.run(adapter.subagent_summaries([parent, "ses_none"]))
    assert set(summaries) == {parent}
    summary = summaries[parent]
    assert summary["total"] == 2 and summary["running"] == 1
    by_id = {child["id"]: child for child in summary["children"]}
    assert by_id["ses_child_run"]["status"] == "running"
    assert by_id["ses_child_run"]["tokens"] == 38  # 10+5+1+20+2
    assert by_id["ses_child_idle"]["status"] == "idle"
    assert by_id["ses_child_idle"]["finished_at"].endswith("Z")
    assert not any("ses_other_root" in child["id"] for child in summary["children"])


def test_http_subagent_summaries_fall_back_to_sqlite(tmp_path: Path) -> None:
    db = tmp_path / "opencode.db"
    _seed(db)

    def handler(method: str, path: str, _body: Any) -> Any:
        raise RuntimeError("service down")

    adapter = _http_adapter(handler, db=db)
    summaries = asyncio.run(adapter.subagent_summaries(["ses_parent"]))
    assert summaries["ses_parent"]["total"] == 3
    assert summaries["ses_parent"]["running"] == 1


def test_http_jobs_list_and_cancel(tmp_path: Path) -> None:
    jobs = {
        "data": [
            {
                "kind": "shell",
                "id": "job_shell",
                "sessionID": "ses_parent",
                "status": "running",
                "title": "pnpm test",
                "command": "pnpm test --watch",
                "time": {"started": 1_000},
            },
            {
                "kind": "subagent",
                "id": "ses_child",
                "sessionID": "ses_parent",
                "status": "running",
                "title": "explore",
                "time": {"started": 900},
                "childSessionID": "ses_child",
                "agent": "explore",
                "description": "explore",
            },
            {
                "kind": "shell",
                "id": "job_done",
                "sessionID": "ses_parent",
                "status": "completed",
                "title": "build",
                "command": "pnpm build",
                "time": {"started": 800},
            },
        ]
    }

    def handler(method: str, path: str, _body: Any) -> Any:
        if method == "GET" and path.startswith("/api/experimental/job?"):
            return jobs
        if method == "POST" and path == "/api/experimental/job/job_shell/cancel":
            return None  # 204 no content
        if method == "POST" and path == "/api/session/ses_child/interrupt":
            return {"interrupted": True}
        raise AssertionError(f"unexpected {method} {path}")

    adapter = _http_adapter(handler, db=tmp_path / "missing.db")
    rows = asyncio.run(adapter.list_session_jobs("ses_parent"))
    assert [row["job_id"] for row in rows] == ["job_shell", "job_done"]
    first = rows[0]
    assert first["id"] == "job_shell"
    assert first["command"] == "pnpm test --watch"
    assert first["status"] == "running"
    assert first["started_at"].endswith("Z")
    second = rows[1]
    assert second["status"] == "exited"
    assert second["command"] == "pnpm build"
    # The request carries the session + descendants switch.
    list_call = next(call for call in adapter._calls if call[0] == "GET")
    assert "sessionID=ses_parent" in list_call[1]
    assert "descendants=true" in list_call[1]

    cancelled = asyncio.run(adapter.cancel_session_job("job_shell"))
    assert cancelled == {"ok": True, "job_id": "job_shell", "status": "cancelled"}
    assert ("POST", "/api/experimental/job/job_shell/cancel", None) in adapter._calls

    aborted = asyncio.run(adapter.abort("ses_child"))
    assert aborted is None
    assert ("POST", "/api/session/ses_child/interrupt", None) in adapter._calls


def test_http_jobs_fall_back_to_sqlite(tmp_path: Path) -> None:
    db = tmp_path / "opencode.db"
    _seed(db)

    def handler(_method: str, _path: str, _body: Any) -> Any:
        raise RuntimeError("service down")

    adapter = _http_adapter(handler, db=db)
    rows = asyncio.run(adapter.list_session_jobs("ses_parent"))
    assert {row["job_id"] for row in rows} == {
        "job_shell_run",
        "job_shell_done",
        "job_child_shell",
    }


def test_opencode_declares_subagents_and_session_jobs() -> None:
    adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
    caps = adapter.capabilities_for_wire()
    assert caps.get("sessions.subagents") is True
    assert caps.get("sessions.jobs") is True
    # T1381 / §29: the adapter publishes turn.started / turn.finished itself.
    assert caps.get("turn.events") is True


def test_dirty_busy_without_idle_is_not_running(tmp_path: Path) -> None:
    """T1381: busy set + idle NULL is a crashed run, not a live one."""
    from nini_acp_bridge.opencode_http import session_of
    from nini_protocol import SessionStatus

    db = tmp_path / "opencode.db"
    connection = _db(db)
    _session(connection, "ses_dirty", parent="ses_parent", busy=1_100, idle=None)
    _session(connection, "ses_live", parent="ses_parent", busy=1_100, idle=1_000)
    connection.commit()
    connection.close()

    summaries = subagent_summaries_from_db(["ses_parent"], path=db)
    by_id = {child["id"]: child for child in summaries["ses_parent"]["children"]}
    assert by_id["ses_dirty"]["status"] != "running"
    assert by_id["ses_live"]["status"] == "running"
    assert summaries["ses_parent"]["running"] == 1

    # Pure mapper: same rule, and an explicit `running` override still wins.
    dirty = {"id": "ses_dirty", "time": {"created": 1, "updated": 2, "busy": 10}}
    assert session_of(dirty).status is SessionStatus.IDLE
    assert session_of(dirty, running=True).status is SessionStatus.RUNNING
    assert (
        session_of({"id": "ses_live", "time": {"busy": 20, "idle": 10}}).status
        is SessionStatus.RUNNING
    )


def test_list_sessions_and_get_session_prefer_the_active_map(tmp_path: Path) -> None:
    """T1381: `/api/session/active` decides running; dirty busy rows are idle."""
    from nini_protocol import SessionStatus

    dirty = {
        "id": "ses_dirty",
        "title": "dirty",
        "time": {"created": 1, "updated": 2, "busy": 10, "idle": None},
    }
    live = {
        "id": "ses_live",
        "title": "live",
        "time": {"created": 1, "updated": 2, "busy": None, "idle": None},
    }
    quiet = {
        "id": "ses_quiet",
        "title": "quiet",
        "time": {"created": 1, "updated": 2, "busy": 20, "idle": 20},
    }

    def handler(method: str, path: str, _body: Any) -> Any:
        if method == "GET" and path == "/api/session/active":
            return {"data": {"ses_live": {"type": "running"}}}
        if method == "GET" and path.startswith("/api/session?limit="):
            return {"data": [dirty, live, quiet], "cursor": None}
        if method == "GET" and path == "/api/session/ses_dirty":
            return {"data": dirty}
        if method == "GET" and path == "/api/session/ses_live":
            return {"data": live}
        raise AssertionError(f"unexpected {method} {path}")

    adapter = _http_adapter(handler, db=tmp_path / "missing.db")
    sessions = asyncio.run(adapter.list_sessions(50))
    status = {session.id: session.status for session in sessions}
    assert status == {
        "ses_dirty": SessionStatus.IDLE,
        "ses_live": SessionStatus.RUNNING,
        "ses_quiet": SessionStatus.IDLE,
    }
    # get_session uses the same active map, not the row's dirty timestamps.
    assert asyncio.run(adapter.get_session("ses_dirty")).status is SessionStatus.IDLE
    assert asyncio.run(adapter.get_session("ses_live")).status is SessionStatus.RUNNING


def test_list_sessions_falls_back_to_timestamps_when_active_probe_fails(
    tmp_path: Path,
) -> None:
    """T1381: no active map → busy > idle (both present); one-sided busy is idle."""
    from nini_protocol import SessionStatus

    rows = [
        {"id": "ses_run", "time": {"created": 1, "updated": 2, "busy": 20, "idle": 10}},
        {"id": "ses_dirty", "time": {"created": 1, "updated": 2, "busy": 20}},
    ]

    def handler(method: str, path: str, _body: Any) -> Any:
        if method == "GET" and path == "/api/session/active":
            raise RuntimeError("active probe down")
        if method == "GET" and path.startswith("/api/session?limit="):
            return {"data": rows, "cursor": None}
        raise AssertionError(f"unexpected {method} {path}")

    adapter = _http_adapter(handler, db=tmp_path / "missing.db")
    sessions = asyncio.run(adapter.list_sessions(50))
    status = {session.id: session.status for session in sessions}
    assert status == {
        "ses_run": SessionStatus.RUNNING,
        "ses_dirty": SessionStatus.IDLE,
    }
