"""T823 — token-usage aggregation over `console_calls` (contract §55).

One data source, one shape of counters: `console_calls.usage_json` carries
`{input, output, cached, reasoning}` (the same four keys the T825 quota gate
reads through `nini_service.usage.fold_usage_rows`). `total` is
`input + output`: `input` already includes the cache hit and `output` already
includes reasoning, so summing all four would double-count.

Attribution lives on the session row, joined once per call:

* `project` — `sessions.project_id`; when that is NULL, the stored `cwd`
  resolved against `projects.path` (longest registered root wins); when no root
  holds it, the `cwd` itself; otherwise `unattributed`.
* `agent` — the engine: `sessions.agent` when set, otherwise the built-in
  `nini` engine (ADR-0006: `agent IS NULL` is every single-agent session);
  `echo` rows stay `echo` (they produce no model calls, so they do not appear
  as 0 rows). A call whose session row is gone is `unattributed`.
* `code` — the code's **public** stable `id` from `guest_users.codes[]`;
  the stored `sessions.owner_code_id` digests never leave this module
  (contract §44.3). A host call (NULL owner) or a legacy/unbound digest is
  `unattributed`.
* `user` — the `guest_users.id` owning the code; all codes of one person
  merge. The expansion is a CTE (`guest_users`, `json_each(codes)`) joined
  once, never a correlated subquery per call. A missing/unbound owner is
  `unattributed` (never merged into a real user, never guessed from a later
  session).

The aggregate reads only `console_calls` (+ an indexed join to `sessions` and
the small `guest_users`/`projects` tables). `idx_console_calls_started` is the
range scan; `events` and `messages` are never touched.
"""

from __future__ import annotations

import posixpath
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import Any

USAGE_KEYS: tuple[str, ...] = ("input", "output", "cached", "reasoning")
DIMENSIONS: tuple[str, ...] = ("project", "agent", "code", "user")
UNATTRIBUTED = "unattributed"


def _iso_utc(value: datetime) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    return value.astimezone(UTC).isoformat()


def _normalise_path(path: str) -> str:
    text = path.strip()
    if not text:
        return ""
    normalised = posixpath.normpath(text)
    return "/" if normalised == "//" else normalised


async def _table_columns(connection: Any, table: str) -> set[str] | None:
    cursor = await connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
    )
    if await cursor.fetchone() is None:
        return None
    cursor = await connection.execute(f"PRAGMA table_info({table})")
    return {str(row[1]) for row in await cursor.fetchall()}


def _col(alias: str, columns: set[str] | None, name: str) -> str:
    if columns and name in columns:
        return f"{alias}.{name}"
    return "NULL"


def build_usage_stats_query(
    *,
    console_columns: set[str] | None,
    session_columns: set[str] | None,
    has_guest_users: bool,
    start: datetime | None,
    end: datetime | None,
    include_subagents: bool,
) -> tuple[str, list[Any]]:
    """Build the grouped SQL and its positional arguments.

    Kept pure so the query plan can be asserted without opening a connection
    (the CTE expands `guest_users.codes[]` before joining, so no per-row
    subquery is executed).
    """
    console_columns = console_columns or set()
    joined_sessions = session_columns is not None
    has_started = "started_at" in console_columns
    started_expr = "cc.started_at" if has_started else "NULL"

    code_join_enabled = bool(
        has_guest_users and session_columns and "owner_code_id" in session_columns
    )
    if has_guest_users:
        code_cte = (
            "code_owner AS ("
            " SELECT json_extract(je.value, '$.code_id') AS code_id,"
            "        MIN(json_extract(je.value, '$.id')) AS code_public_id,"
            "        MIN(u.id) AS user_id"
            " FROM guest_users AS u, json_each(u.codes) AS je"
            " WHERE json_valid(u.codes)"
            "   AND json_extract(je.value, '$.code_id') IS NOT NULL"
            " GROUP BY json_extract(je.value, '$.code_id')"
            ")"
        )
    else:
        code_cte = ""
    if code_join_enabled:
        code_join = " LEFT JOIN code_owner AS co ON co.code_id = s.owner_code_id"
        code_cols = "co.code_public_id AS code_public_id, co.user_id AS user_id"
    else:
        code_join = ""
        code_cols = "NULL AS code_public_id, NULL AS user_id"

    if joined_sessions:
        session_exprs = (
            f"{_col('s', session_columns, 'id')} AS session_id,"
            f" {_col('s', session_columns, 'project_id')} AS project_id,"
            f" {_col('s', session_columns, 'cwd')} AS cwd,"
            f" {_col('s', session_columns, 'agent')} AS agent,"
            f" {_col('s', session_columns, 'owner_code_id')} AS owner_code_id"
        )
        session_join = " LEFT JOIN sessions AS s ON s.id = cc.session"
        parent_filter = (
            " AND (s.parent_id IS NULL OR s.parent_id = '')"
            if not include_subagents and "parent_id" in session_columns
            else ""
        )
    else:
        session_exprs = (
            "NULL AS session_id, NULL AS project_id, NULL AS cwd,"
            " NULL AS agent, NULL AS owner_code_id"
        )
        session_join = ""
        parent_filter = ""

    conditions: list[str] = []
    args: list[Any] = []
    if has_started and start is not None:
        # Index-friendly coarse bound: floor to the second. The exact
        # julian-day check below removes rows inside that boundary second that
        # precede `start` (and it makes `Z` / `+00:00` spellings compare by
        # instant, not by string suffix).
        floor = start.astimezone(UTC).replace(microsecond=0)
        conditions.append("cc.started_at >= ?")
        args.append(floor.strftime("%Y-%m-%dT%H:%M:%S"))
        conditions.append("julianday(cc.started_at) >= julianday(?)")
        args.append(_iso_utc(start))
    if has_started and end is not None:
        ceil = end.astimezone(UTC).replace(microsecond=0) + timedelta(seconds=1)
        conditions.append("cc.started_at < ?")
        args.append(ceil.strftime("%Y-%m-%dT%H:%M:%S"))
        conditions.append("julianday(cc.started_at) <= julianday(?)")
        args.append(_iso_utc(end))
    if parent_filter:
        conditions.append(parent_filter.strip().removeprefix("AND ").strip())

    where = f" WHERE {' AND '.join(conditions)}" if conditions else ""
    filtered = (
        "filtered AS ("
        f" SELECT cc.session AS session, {started_expr} AS started_at,"
        f" {session_exprs},"
        f" {code_cols},"
        f" CASE WHEN json_valid(cc.usage_json) THEN"
        "   MAX(COALESCE(CAST(json_extract(cc.usage_json, '$.input') AS INTEGER), 0), 0)"
        "   ELSE 0 END AS input,"
        " CASE WHEN json_valid(cc.usage_json) THEN"
        "   MAX(COALESCE(CAST(json_extract(cc.usage_json, '$.output') AS INTEGER), 0), 0)"
        "   ELSE 0 END AS output,"
        " CASE WHEN json_valid(cc.usage_json) THEN"
        "   MAX(COALESCE(CAST(json_extract(cc.usage_json, '$.cached') AS INTEGER), 0), 0)"
        "   ELSE 0 END AS cached,"
        " CASE WHEN json_valid(cc.usage_json) THEN"
        "   MAX(COALESCE(CAST(json_extract(cc.usage_json, '$.reasoning') AS INTEGER), 0), 0)"
        "   ELSE 0 END AS reasoning"
        " FROM console_calls AS cc"
        f"{session_join}{code_join}{where}"
        ")"
    )
    ctes = f"WITH {code_cte}, {filtered}" if code_cte else f"WITH {filtered}"
    query = (
        f"{ctes}"
        " SELECT project_id, cwd, agent, owner_code_id, code_public_id, user_id,"
        " session_id, COUNT(*) AS calls, COUNT(DISTINCT session) AS sessions,"
        " MIN(started_at) AS first_at, MAX(started_at) AS last_at,"
        " SUM(input) AS input, SUM(output) AS output, SUM(cached) AS cached,"
        " SUM(reasoning) AS reasoning"
        " FROM filtered"
        " GROUP BY project_id, cwd, agent, owner_code_id, code_public_id, user_id, session_id"
    )
    return query, args


async def _project_roots(connection: Any) -> list[tuple[str, str]]:
    columns = await _table_columns(connection, "projects")
    if not columns or not {"id", "path"} <= columns:
        return []
    cursor = await connection.execute("SELECT id, path FROM projects WHERE path IS NOT NULL")
    roots = [
        (_normalise_path(str(row[1])), str(row[0]))
        for row in await cursor.fetchall()
        if str(row[1]).strip()
    ]
    roots.sort(key=lambda item: len(item[0]), reverse=True)
    return roots


def _map_project(project_id: Any, cwd: Any, roots: Sequence[tuple[str, str]]) -> str:
    if isinstance(project_id, str) and project_id.strip():
        return project_id.strip()
    if not isinstance(cwd, str) or not cwd.strip():
        return UNATTRIBUTED
    directory = _normalise_path(cwd)
    for root, ident in roots:
        if root == "/":
            if directory.startswith("/"):
                return ident
        elif directory == root or directory.startswith(root + "/"):
            return ident
    return cwd


def _resolve_row(
    raw: Any, dimensions: Sequence[str], roots: Sequence[tuple[str, str]]
) -> dict[str, str]:
    project_id, cwd, agent, owner_code_id, code_public_id, user_id = (
        raw[0],
        raw[1],
        raw[2],
        raw[3],
        raw[4],
        raw[5],
    )
    session_id = raw[6]
    has_session = session_id is not None
    out: dict[str, str] = {}
    for dimension in dimensions:
        if dimension == "project":
            out["project"] = _map_project(project_id, cwd, roots)
        elif dimension == "agent":
            if not has_session:
                out["agent"] = UNATTRIBUTED
            elif isinstance(agent, str) and agent.strip():
                out["agent"] = agent.strip()
            else:
                out["agent"] = "nini"
        elif dimension == "code":
            if (
                has_session
                and isinstance(owner_code_id, str)
                and owner_code_id.strip()
                and isinstance(code_public_id, str)
                and code_public_id.strip()
            ):
                out["code"] = code_public_id.strip()
            else:
                out["code"] = UNATTRIBUTED
        else:  # user
            if has_session and isinstance(user_id, str) and user_id.strip():
                out["user"] = user_id.strip()
            else:
                out["user"] = UNATTRIBUTED
    return out


def _empty_totals() -> dict[str, int]:
    return {
        "input": 0,
        "output": 0,
        "cached": 0,
        "reasoning": 0,
        "total": 0,
        "calls": 0,
        "sessions": 0,
    }


def _empty_coverage() -> dict[str, Any]:
    return {
        "from": None,
        "to": None,
        "instrumented_from": None,
        "unattributed_calls": 0,
        "unattributed_tokens": 0,
    }


async def aggregate_usage_stats(
    connection: Any,
    *,
    dimensions: Sequence[str],
    start: datetime | None = None,
    end: datetime | None = None,
    include_subagents: bool = True,
) -> dict[str, Any]:
    """Run the aggregate and fold raw session rows into the requested dimensions."""
    if connection is None:
        return {"rows": [], "totals": _empty_totals(), "coverage": _empty_coverage()}
    console_columns = await _table_columns(connection, "console_calls")
    if (
        not console_columns
        or "session" not in console_columns
        or "usage_json" not in console_columns
    ):
        return {"rows": [], "totals": _empty_totals(), "coverage": _empty_coverage()}
    session_columns = await _table_columns(connection, "sessions")
    guest_columns = await _table_columns(connection, "guest_users")
    has_guest_users = bool(guest_columns and "codes" in guest_columns and "id" in guest_columns)
    query, args = build_usage_stats_query(
        console_columns=console_columns,
        session_columns=session_columns,
        has_guest_users=has_guest_users,
        start=start,
        end=end,
        include_subagents=include_subagents,
    )
    cursor = await connection.execute(query, tuple(args))
    raw_rows = list(await cursor.fetchall())
    roots = await _project_roots(connection)

    grouped: dict[tuple[str, ...], dict[str, int]] = {}
    coverage = _empty_coverage()
    first_values: list[str] = []
    last_values: list[str] = []
    attributed_first: list[str] = []

    for raw in raw_rows:
        values = _resolve_row(raw, dimensions, roots)
        key = tuple(values[dimension] for dimension in dimensions)
        calls = int(raw[7] or 0)
        sessions = int(raw[8] or 0)
        first_at = raw[9]
        last_at = raw[10]
        counters = {
            "input": int(raw[11] or 0),
            "output": int(raw[12] or 0),
            "cached": int(raw[13] or 0),
            "reasoning": int(raw[14] or 0),
        }
        bucket = grouped.setdefault(
            key,
            {
                "input": 0,
                "output": 0,
                "cached": 0,
                "reasoning": 0,
                "total": 0,
                "calls": 0,
                "sessions": 0,
            },
        )
        for name in USAGE_KEYS:
            bucket[name] += counters[name]
        bucket["total"] += counters["input"] + counters["output"]
        bucket["calls"] += calls
        bucket["sessions"] += sessions
        if isinstance(first_at, str) and first_at:
            first_values.append(first_at)
        if isinstance(last_at, str) and last_at:
            last_values.append(last_at)
        unattributed = UNATTRIBUTED in key
        if unattributed:
            coverage["unattributed_calls"] += calls
            coverage["unattributed_tokens"] += counters["input"] + counters["output"]
        elif isinstance(first_at, str) and first_at:
            attributed_first.append(first_at)

    rows: list[dict[str, Any]] = []
    totals = _empty_totals()
    for key in sorted(
        grouped,
        key=lambda item: (
            -grouped[item]["total"],
            -grouped[item]["calls"],
            item,
        ),
    ):
        bucket = grouped[key]
        row: dict[str, Any] = dict(zip(dimensions, key, strict=True))
        row.update(bucket)
        rows.append(row)
        for field in ("input", "output", "cached", "reasoning", "total", "calls", "sessions"):
            totals[field] += bucket[field]

    coverage["from"] = min(first_values) if first_values else None
    coverage["to"] = max(last_values) if last_values else None
    coverage["instrumented_from"] = min(attributed_first) if attributed_first else None
    return {"rows": rows, "totals": totals, "coverage": coverage}


__all__ = [
    "DIMENSIONS",
    "UNATTRIBUTED",
    "USAGE_KEYS",
    "aggregate_usage_stats",
    "build_usage_stats_query",
]
