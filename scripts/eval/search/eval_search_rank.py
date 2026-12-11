#!/usr/bin/env python3
"""Rank three transcript-search orderings against the frozen eval set (T674).

What is measured
----------------
`GET /api/search` ranks by ``bm25(search_parts_fts)`` with ``(rank, parts.rowid)``
as the total order (``SEARCH_MESSAGES_SQL`` in
``packages/nini-core/nini_core/store.py``). Two candidate changes are on the
table — **title weighting** and a **recency tie-break** — and this script asks
whether either retrieves better on the frozen eval set (``queries.json``; 180
real queries since T679, up from 48).

Configurations — same corpus, same candidate rows, same per-message
de-duplication; only the final ordering differs:

* ``A`` baseline — ``SEARCH_MESSAGES_SQL`` and ``SEARCH_MESSAGES_LIKE_SQL``
  **verbatim**, computed from the store module's source by AST (a literal via
  ``literal_eval``, a call such as ``search_like_sql(False)`` via its minimal
  dependency slice). It is never retyped here, so if production changes, `A`
  changes with it (that is the point of the control).
* ``B`` title-boost — sessions whose **title** contains the query are promoted
  ahead of the rest; bm25 order inside each tier. (FTS5's ``bm25()`` takes one
  weight per column and the index has a single ``body`` column, so *true*
  weighted bm25 needs a schema change; this is the no-migration approximation,
  which is the only one this card is allowed to build.) ``B`` applies the tier
  on **both** pages — that is what T679 measured.
* ``B*`` production shape — the same tier as ``B``, but **only on the index
  path**: a short query keeps A's LIKE statement verbatim (T683 pinned that
  page and the 180-query set never measured 2-char queries through this
  ordering). This is the configuration T682 actually ships, so its numbers are
  the ones a release decision may rest on.
* ``C`` recency tie-break — primary key stays bm25, ties broken by the session's
  ``updated_at`` (newest first). It never reorders two rows with different bm25.
* ``A_join`` control — `A`'s ordering plus the ``sessions`` join B/C need, so
  B/C's latency can be read net of the join.

Two label views (see ``build_queries.py``)
------------------------------------------
``focus``    — the string appears in a **user** message of the session. This is
               the view that can rank: the baseline gets it wrong sometimes.
``coverage`` — the string appears anywhere in the session's indexed text. Any
               MATCH row qualifies, so Hit@5/MRR are **1.0 by construction**;
               only Recall@5 (breadth) and zero-hit mean anything here, and the
               table says so rather than passing the structural 1.0 off as a win.

Sample size
-----------
180 queries (166 with a focus label) since T679. Every difference against the
baseline is reported with a **paired bootstrap 95% CI** over queries; a CI that
straddles zero is printed as "indistinguishable", never as an improvement. A
"判别力" block at the end backs that up with the *measured* per-query variance:
it prints the sample size needed to shrink the CI half-width to 2pp / 3pp, and
the size needed to detect the observed effect at 80% power. That is how a "still
cannot tell" verdict states what it would take, instead of hedging.

Nothing is written: the connection is opened ``query_only`` and the script
refuses the live workspace database unless ``--allow-live`` (use a copy — the
daemon holds the real file).

Usage::

    sqlite3 "file:$HOME/.nini/workspaces/default/nini.db?mode=ro" '.backup /tmp/nini-copy.db'
    python3 scripts/eval/search/eval_search_rank.py --db /tmp/nini-copy.db
    python3 scripts/eval/search/eval_search_rank.py --db /tmp/nini-copy.db --json out.json
"""

from __future__ import annotations

import argparse
import ast
import json
import math
import random
import sqlite3
import statistics
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
DEFAULT_STORE = REPO / "packages" / "nini-core" / "nini_core" / "store.py"
DEFAULT_QUERIES = HERE / "queries.json"
LIVE_DB = Path.home() / ".nini" / "workspaces" / "default" / "nini.db"

#: Title tier used by B. `?5` is the LIKE pattern, built per query.
TITLE_TIER = "CASE WHEN title LIKE ?5 ESCAPE '\\' THEN 0 ELSE 1 END"

#: B — title tier first, then bm25, then rowid (total order preserved).
TITLE_SQL = f"""
WITH matched AS (
    SELECT p.session AS session,
           p.message_id AS message_id,
           p.text AS body,
           bm25(search_parts_fts) AS rank,
           p.rowid AS rowid,
           s.title AS title,
           s.updated_at AS updated_at
      FROM search_parts_fts
      JOIN parts p ON p.rowid = search_parts_fts.rowid
      LEFT JOIN sessions s ON s.id = p.session
     WHERE search_parts_fts MATCH ?1
),
scored AS (
    SELECT session, message_id, body, rank, rowid, title, updated_at,
           {TITLE_TIER} AS tier
      FROM matched
),
ranked AS (
    SELECT session, message_id, body, rank, rowid, title, updated_at, tier,
           ROW_NUMBER() OVER (
               PARTITION BY message_id
               ORDER BY tier, rank, rowid
           ) AS rn
      FROM scored
)
SELECT session, message_id, body, rank, rowid
  FROM ranked
 WHERE rn = 1
   AND (?2 IS NULL OR rank > ?2 OR (rank = ?2 AND rowid > ?3))
 ORDER BY tier, rank, rowid
 LIMIT ?4
"""

#: C — bm25 unchanged; equal ranks resolved newest-session-first.
TIME_SQL = """
WITH matched AS (
    SELECT p.session AS session,
           p.message_id AS message_id,
           p.text AS body,
           bm25(search_parts_fts) AS rank,
           p.rowid AS rowid,
           s.updated_at AS updated_at
      FROM search_parts_fts
      JOIN parts p ON p.rowid = search_parts_fts.rowid
      LEFT JOIN sessions s ON s.id = p.session
     WHERE search_parts_fts MATCH ?1
),
ranked AS (
    SELECT session, message_id, body, rank, rowid, updated_at,
           ROW_NUMBER() OVER (
               PARTITION BY message_id
               ORDER BY rank, updated_at DESC, rowid
           ) AS rn
      FROM matched
)
SELECT session, message_id, body, rank, rowid
  FROM ranked
 WHERE rn = 1
   AND (?2 IS NULL OR rank > ?2 OR (rank = ?2 AND rowid > ?3))
 ORDER BY rank, updated_at DESC, rowid
 LIMIT ?4
"""

#: A_join — identical ordering to A, with the join B/C pay for.
JOIN_SQL = """
WITH matched AS (
    SELECT p.session AS session,
           p.message_id AS message_id,
           p.text AS body,
           bm25(search_parts_fts) AS rank,
           p.rowid AS rowid,
           s.updated_at AS updated_at
      FROM search_parts_fts
      JOIN parts p ON p.rowid = search_parts_fts.rowid
      LEFT JOIN sessions s ON s.id = p.session
     WHERE search_parts_fts MATCH ?1
),
ranked AS (
    SELECT session, message_id, body, rank, rowid, updated_at,
           ROW_NUMBER() OVER (
               PARTITION BY message_id ORDER BY rank, rowid
           ) AS rn
      FROM matched
)
SELECT session, message_id, body, rank, rowid
  FROM ranked
 WHERE rn = 1
   AND (?2 IS NULL OR rank > ?2 OR (rank = ?2 AND rowid > ?3))
 ORDER BY rank, rowid
 LIMIT ?4
"""

#: C on the LIKE (short-query) path. Every LIKE row has rank 0.0, so a
#: "same score -> newer first" rule is *fully* in charge here: order by the
#: session's `updated_at`. (In production this page is a `rowid DESC` keyset;
#: swapping in `updated_at` would need a new cursor shape — a real cost, which
#: is why this row is measured and then judged, not applied.)
TIME_LIKE_SQL = """
WITH matched AS (
    SELECT p.session AS session,
           p.message_id AS message_id,
           p.text AS body,
           0.0 AS rank,
           p.rowid AS rowid,
           s.updated_at AS updated_at
      FROM parts p
      LEFT JOIN sessions s ON s.id = p.session
     WHERE p.type = 'text' AND p.text LIKE ?1 ESCAPE '\\'
),
best AS (
    SELECT session, message_id, body, rank, rowid, updated_at,
           ROW_NUMBER() OVER (
               PARTITION BY message_id
               ORDER BY updated_at DESC, rowid DESC
           ) AS rn
      FROM matched
)
SELECT session, message_id, body, rank, rowid
  FROM best
 WHERE rn = 1
   AND (?3 IS NULL OR rowid < ?3)
 ORDER BY updated_at DESC, rowid DESC
 LIMIT ?4
"""

#: B on the LIKE (short-query) path: title tier, then production's `rowid DESC`.
#: C on that path is identical to A: the LIKE page is already newest-first, so
#: a recency tie-break has nothing left to say — reported, not hidden.
TITLE_LIKE_SQL = f"""
WITH matched AS (
    SELECT p.session AS session,
           p.message_id AS message_id,
           p.text AS body,
           0.0 AS rank,
           p.rowid AS rowid,
           s.title AS title,
           {TITLE_TIER} AS tier
      FROM parts p
      LEFT JOIN sessions s ON s.id = p.session
     WHERE p.type = 'text' AND p.text LIKE ?1 ESCAPE '\\'
),
best AS (
    SELECT session, message_id, body, rank, rowid, tier,
           ROW_NUMBER() OVER (
               PARTITION BY message_id
               ORDER BY tier, rowid DESC
           ) AS rn
      FROM matched
)
SELECT session, message_id, body, rank, rowid
  FROM best
 WHERE rn = 1
   AND (?3 IS NULL OR rowid < ?3)
 ORDER BY tier, rowid DESC
 LIMIT ?4
"""

LABELS = {
    "focus": ("expected_focus_session_ids", "字面量出现在 user 消息里的会话"),
    "coverage": ("expected_session_ids", "字面量出现在任意一条已索引正文的会话"),
}

#: Which view each config's metric is meaningful in (see module docstring).
STRUCTURAL_CAP = {"focus": set(), "coverage": {"hit_at_5", "mrr"}}


def read_store_source(path: Path, source: str) -> str:
    """The store module to read the baseline SQL from.

    ``head`` (default) reads ``git show HEAD:<path>`` — the *released* code, which
    is what the running daemon is. That matters: on 2026-12-11 this working tree
    carried an unrelated in-flight change to ``store.py`` (T672, reasoning
    corpus), and a baseline taken from a dirty tree would silently measure
    somebody else's uncommitted SQL. ``worktree`` reads the file as-is, for
    deliberately measuring an uncommitted change.
    """
    if source == "worktree":
        return path.read_text(encoding="utf-8")
    try:
        rel = path.resolve().relative_to(REPO)
    except ValueError:
        return path.read_text(encoding="utf-8")
    result = subprocess.run(
        ["git", "-C", str(REPO), "show", f"HEAD:{rel.as_posix()}"],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise SystemExit(f"git show HEAD:{rel} failed: {result.stderr.strip()}")
    return result.stdout


def git_rev() -> str:
    result = subprocess.run(
        ["git", "-C", str(REPO), "rev-parse", "--short", "HEAD"],
        capture_output=True,
        text=True,
    )
    return result.stdout.strip() if result.returncode == 0 else "unknown"


WANTED_CONSTANTS = ("SEARCH_MESSAGES_SQL", "SEARCH_MESSAGES_LIKE_SQL", "SEARCH_MIN_CHARS")


def _module_defs(tree: ast.Module) -> dict[str, ast.AST]:
    """Names assigned (or defined) at module level, in source order."""
    defs: dict[str, ast.AST] = {}
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    defs[target.id] = node
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            defs[node.target.id] = node
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            defs[node.name] = node
    return defs


def _needed_nodes(tree: ast.Module, wanted: tuple[str, ...]) -> list[ast.AST]:
    """The minimal slice of module-level statements needed to compute ``wanted``.

    Only its own dependencies are pulled in (a constant whose value is a literal,
    a helper function it calls, a template it formats). Everything else — the
    ``from datetime import UTC`` that a 3.9 interpreter cannot even import, the
    ``aiosqlite`` dependency, the whole store class — is left out, so this never
    executes store code or touches a database. That is what lets the baseline be
    *computed from HEAD source* without importing the package.
    """
    defs = _module_defs(tree)
    needed: set[int] = set()
    seen: set[str] = set()
    stack = list(wanted)
    while stack:
        name = stack.pop()
        if name in seen:
            continue
        seen.add(name)
        node = defs.get(name)
        if node is None:
            continue
        needed.add(id(node))
        for child in ast.walk(node):
            if isinstance(child, ast.Name) and child.id not in seen:
                stack.append(child.id)
    return [node for node in tree.body if id(node) in needed]


def _eval_store_constants(
    src: str, origin: str, wanted: tuple[str, ...] = WANTED_CONSTANTS
) -> dict[str, Any]:
    """Compute the wanted module-level constants from store source.

    Supports both shapes the store has used: a literal
    (``SEARCH_MESSAGES_SQL = \"\"\"…\"\"\"``) and a call
    (``SEARCH_MESSAGES_LIKE_SQL = search_like_sql(False)``, since T672 /
    c239ce48). ``ast.literal_eval`` only handled the first and raised
    ``ValueError: malformed node or string: <ast.Call ...>`` on the second — the
    script simply could not run against a post-T672 tree. Literals still go
    through ``literal_eval``; non-literals are evaluated from a minimal slice of
    the same source, so the value is still *computed from HEAD*, never retyped.
    """
    tree = ast.parse(src, filename=origin)
    defs = _module_defs(tree)
    found: dict[str, Any] = {}
    for name in wanted:
        node = defs.get(name)
        if node is None:
            continue
        value_node = node.value if isinstance(node, (ast.Assign, ast.AnnAssign)) else None
        if value_node is None:
            continue
        try:
            found[name] = ast.literal_eval(value_node)
        except (ValueError, SyntaxError):
            # Not a literal: evaluate the dependency slice. Done once for all
            # non-literal names below so a helper is defined before use.
            pass
    pending = [n for n in wanted if n not in found]
    if pending:
        slice_nodes = _needed_nodes(tree, tuple(pending))
        module = ast.Module(body=slice_nodes, type_ignores=[])
        ast.fix_missing_locations(module)
        namespace: dict[str, Any] = {"__name__": "nini_eval_store", "__builtins__": __builtins__}
        try:
            # The slice is our own AST of HEAD source, not arbitrary input.
            exec(compile(module, origin, "exec"), namespace)
        except Exception as exc:  # pragma: no cover - loud, never silent
            raise SystemExit(
                f"{origin}: cannot evaluate {pending} from store source "
                f"({type(exc).__name__}: {exc}); "
                "the constant is neither a literal nor a self-contained call"
            ) from exc
        for name in pending:
            if name not in namespace:
                raise SystemExit(f"{origin}: {name} not defined by the evaluated slice")
            found[name] = namespace[name]
    missing = set(wanted) - found.keys()
    if missing:
        raise SystemExit(f"{origin}: missing constants {sorted(missing)}")
    return found


def load_store_sql(path: Path, source: str = "head") -> tuple[str, str, int]:
    """Read the production statements out of `store.py` without importing it.

    Importing would drag in ``aiosqlite`` (and, on a 3.9 interpreter,
    ``from datetime import UTC`` which does not exist there); parsing the
    module's top-level statements and evaluating just the dependency slice
    yields the *same string* and fails loudly (never silently falls back to a
    copy) if the names move. Handles both a literal and a ``Call`` value — the
    LIKE statement has been ``search_like_sql(False)`` since T672.
    """
    origin = f"{source}:{path}"
    src = read_store_source(path, source)
    found = _eval_store_constants(src, origin)
    sql_rows = found["SEARCH_MESSAGES_SQL"]
    sql_like = found["SEARCH_MESSAGES_LIKE_SQL"]
    min_chars = found["SEARCH_MIN_CHARS"]
    for name, value in (("SEARCH_MESSAGES_SQL", sql_rows), ("SEARCH_MESSAGES_LIKE_SQL", sql_like)):
        if not isinstance(value, str):
            raise SystemExit(f"{origin}: {name} is {type(value).__name__}, expected str")
    if not isinstance(min_chars, int):
        raise SystemExit(f"{origin}: SEARCH_MIN_CHARS is {type(min_chars).__name__}, expected int")
    return sql_rows, sql_like, min_chars


def check_sources(path: Path) -> int:
    """Prove the two sources agree byte-for-byte, and say which one drifts if not.

    ``head`` is authoritative for the evaluation; ``worktree`` is what
    ``--store-source worktree`` would measure. When they differ the output names
    every constant that differs, so a dirty tree can never masquerade as the
    baseline.
    """
    head_src = read_store_source(path, "head")
    work_src = read_store_source(path, "worktree")
    head = _eval_store_constants(head_src, "head")
    work = _eval_store_constants(work_src, "worktree")

    def fingerprint(value: Any) -> str:
        import hashlib

        return hashlib.sha256(repr(value).encode("utf-8")).hexdigest()[:16]

    ok = True
    print(f"HEAD = {git_rev()}")
    for name in WANTED_CONSTANTS:
        h, w = head.get(name), work.get(name)
        same = h == w
        ok = ok and same
        print(
            f"{'OK  ' if same else 'DIFF'} {name}: head={fingerprint(h)} worktree={fingerprint(w)}"
        )
    if not ok:
        print(
            "worktree store.py differs from HEAD for the constants above; "
            "the eval baseline stays on HEAD unless --store-source worktree is passed"
        )
    else:
        print("worktree and HEAD produce byte-identical baseline SQL")
    return 0 if ok else 1


def like_pattern(query: str) -> str:
    escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return "%" + escaped + "%"


def takes_tier_slot(sql: str) -> bool:
    """Does this statement have the production title-tier slot (`?6`)?

    Read off the SQL rather than retyped, because ``--store-source worktree``
    measures the statement *the tree* builds: since T682 that statement is
    six-parameter (`?2` the tier pattern, `?6` the cap), while HEAD's is still
    the four-parameter one. A config cannot know which the file holds, so the
    binding follows the SQL.
    """
    return "?6" in sql


def fts_phrase(query: str) -> str:
    """Same quoting as `_search_phrase`."""
    return '"' + query.replace('"', '""') + '"'


def n_diffs_gt1(values: list[float]) -> int:
    return 1 if len(values) > 1 else 0


def pct(values: list[float], p: float) -> float:
    if not values:
        return float("nan")
    ordered = sorted(values)
    if len(ordered) == 1:
        return ordered[0]
    k = (len(ordered) - 1) * p
    lo = int(k)
    hi = min(lo + 1, len(ordered) - 1)
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (k - lo)


def n_for_halfwidth(sd: float, half: float) -> str:
    """Sample size to shrink a CI half-width to ``half`` given per-query SD."""
    if sd <= 0 or half <= 0:
        return "—"
    return f"{math.ceil((1.96 * sd / half) ** 2):,}"


def bootstrap_ci(
    diffs: list[float], seed: int = 20261211, rounds: int = 10000
) -> tuple[float, float]:
    """Paired bootstrap 95% CI of the mean difference over queries."""
    if not diffs:
        return (float("nan"), float("nan"))
    rng = random.Random(seed)
    n = len(diffs)
    means = []
    for _ in range(rounds):
        means.append(sum(diffs[rng.randrange(n)] for _ in range(n)) / n)
    return (pct(means, 0.025), pct(means, 0.975))


def run_query(
    conn: sqlite3.Connection,
    sql: str,
    *,
    query: str,
    limit: int,
    use_index: bool,
    tier: bool,
    repeats: int,
) -> tuple[list[dict], float]:
    """Execute one page; return ``(rows, median_ms)``.

    ``tier`` says *this* statement takes the title pattern as one extra
    parameter — it is per path, not per config: ``B*`` binds it on the index
    statement and must not bind it on the (four-parameter) LIKE one.
    """
    if use_index:
        params: tuple[Any, ...] = (fts_phrase(query), None, None, limit + 1)
    else:
        params = (like_pattern(query), None, None, limit + 1)
    if tier:
        params = params + (like_pattern(query),)
    elif use_index and takes_tier_slot(sql):
        # The statement store.py builds *in this tree* (T682): `?1` phrase,
        # `?2` tier pattern, `?3`/`?4`/`?5` anchor (all NULL on a first page),
        # `?6` cap. Only reachable with `--store-source worktree`.
        params = (fts_phrase(query), like_pattern(query), None, None, None, limit + 1)

    timings: list[float] = []
    rows: list[sqlite3.Row] = []
    for i in range(repeats + 1):  # pass 0 is a warm-up and is not timed
        start = time.perf_counter()
        rows = conn.execute(sql, params).fetchall()
        elapsed = (time.perf_counter() - start) * 1000.0
        if i:
            timings.append(elapsed)
    return [dict(r) for r in rows], statistics.median(timings)


def evaluate(
    conn: sqlite3.Connection,
    queries: list[dict],
    *,
    limit: int,
    repeats: int,
    sql_rows: str,
    sql_like: str,
    min_chars: int,
) -> dict[str, dict]:
    def cfg(sql_index: str, sql_like: str, *, index: bool, like: bool) -> dict:
        return {
            "sql_index": sql_index,
            "sql_like": sql_like,
            "tier_index": index,
            "tier_like": like,
        }

    configs = {
        "A": cfg(sql_rows, sql_like, index=False, like=False),
        "B": cfg(TITLE_SQL, TITLE_LIKE_SQL, index=True, like=True),
        # The shipped shape (T682): the tier is a leading sort key on the trigram
        # page only. A short query keeps A's LIKE statement byte-for-byte.
        "B*": cfg(TITLE_SQL, sql_like, index=True, like=False),
        "C": cfg(TIME_SQL, TIME_LIKE_SQL, index=False, like=False),
        "A_join": cfg(JOIN_SQL, sql_like, index=False, like=False),
    }
    rows_by_config: dict[str, dict[str, dict]] = {}
    for name, cfg in configs.items():
        per_query: dict[str, dict] = {}
        for q in queries:
            use_index = len(q["query"]) >= min_chars
            sql = cfg["sql_index"] if use_index else cfg["sql_like"]
            rows, ms = run_query(
                conn,
                sql,
                query=q["query"],
                limit=limit,
                use_index=use_index,
                tier=cfg["tier_index"] if use_index else cfg["tier_like"],
                repeats=repeats,
            )
            top: list[str] = []
            for r in rows[:limit]:
                if r["session"] not in top:
                    top.append(r["session"])
            per_query[q["id"]] = {
                "rows": len(rows),
                "top": top,
                "top_messages": [r["message_id"] for r in rows[:limit]],
                "path": "fts5" if use_index else "like",
                "ms": ms,
            }
        rows_by_config[name] = per_query

    # Score every config under every label view, over the queries that carry
    # that label.
    results: dict[str, dict] = {}
    for view, (field, _desc) in LABELS.items():
        for name, per_query in rows_by_config.items():
            scored = []
            for q in queries:
                expected = set(q.get(field) or [])
                if not expected:
                    continue
                res = per_query[q["id"]]
                seen = res["top"]
                hits = [s for s in seen if s in expected]
                first = next((i + 1 for i, s in enumerate(seen) if s in expected), None)
                scored.append(
                    {
                        "id": q["id"],
                        "query": q["query"],
                        "kind": q["kind"],
                        "path": res["path"],
                        "rows": res["rows"],
                        "top": seen,
                        "recall": len(hits) / len(expected),
                        "hit": first is not None,
                        "mrr": (1.0 / first) if first else 0.0,
                        "ms": res["ms"],
                    }
                )
            n = len(scored)
            summary = {
                "view": view,
                "config": name,
                "n": n,
                "recall_at_5": sum(s["recall"] for s in scored) / n,
                "hit_at_5": sum(1 for s in scored if s["hit"]) / n,
                "mrr": sum(s["mrr"] for s in scored) / n,
                "zero_hit": sum(1 for s in scored if s["rows"] == 0),
                "miss_any": sum(1 for s in scored if s["recall"] < 1.0),
                "p50_ms": pct([s["ms"] for s in scored], 0.50),
                "p95_ms": pct([s["ms"] for s in scored], 0.95),
                "per_query": scored,
            }
            results[f"{view}:{name}"] = summary

        # churn + bootstrap vs A, on this view
        a = {s["id"]: s for s in results[f"{view}:A"]["per_query"]}
        for name in ("B", "B*", "C", "A_join"):
            cur = results[f"{view}:{name}"]
            churn = 0
            churn_msg = 0
            d_recall: list[float] = []
            d_mrr: list[float] = []
            for s in cur["per_query"]:
                base = a[s["id"]]
                churn += 1 if s["top"] != base["top"] else 0
                churn_msg += 1 if s.get("top_messages") != base.get("top_messages") else 0
                d_recall.append(s["recall"] - base["recall"])
                d_mrr.append(s["mrr"] - base["mrr"])
            cur["changed_top5"] = churn
            cur["changed_top5_messages"] = churn_msg
            cur["delta_recall"] = statistics.mean(d_recall)
            cur["delta_recall_ci"] = bootstrap_ci(d_recall)
            cur["delta_mrr"] = statistics.mean(d_mrr)
            cur["delta_mrr_ci"] = bootstrap_ci(d_mrr)
            cur["delta_recall_sd"] = statistics.pstdev(d_recall) if n_diffs_gt1(d_recall) else 0.0
            cur["delta_mrr_sd"] = statistics.pstdev(d_mrr) if n_diffs_gt1(d_mrr) else 0.0
    return results


def fmt_delta(value: float, ci: tuple[float, float]) -> str:
    lo, hi = ci
    verdict = "样本量不足以区分" if lo <= 0.0 <= hi else ("更好" if lo > 0 else "更差")
    return f"{value:+.3f} [{lo:+.3f},{hi:+.3f}] {verdict}"


def render(results: dict[str, dict], meta: dict) -> str:
    labels = {
        "A": "A 现状 bm25",
        "B": "B 标题加权（两通道）",
        "B*": "B* 生产口径（tier 仅索引）",
        "C": "C 时间 tie-break",
        "A_join": "A+join 对照",
    }
    out: list[str] = []
    out.append(
        f"n = {meta['n']} 条查询（focus 视图 {meta['n_focus']} 条）· limit = {meta['limit']} · "
        f"repeats = {meta['repeats']} · 索引行 = {meta['index_rows']} · db = {meta['db']}"
    )
    out.append(
        f"baseline = {meta.get('store_source', 'head')} @ {meta.get('store_rev', '?')} · "
        f"SEARCH_MIN_CHARS = {meta['min_chars']}"
    )
    for view, (_field, desc) in LABELS.items():
        out.append("")
        out.append(f"### 视图 {view} — {desc}")
        out.append("")
        out.append(
            "| cfg | Recall@5 | Hit@5 | MRR | 零命中 | p50 ms | p95 ms | 会话序变化 | "
            "消息序变化 | ΔRecall@5 vs A [95% CI] | ΔMRR vs A [95% CI] |"
        )
        out.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |")
        for name in ("A", "B", "B*", "C", "A_join"):
            r = results[f"{view}:{name}"]
            capped = STRUCTURAL_CAP[view]
            hit = f"{r['hit_at_5']:.3f}"
            mrr = f"{r['mrr']:.3f}"
            if "hit_at_5" in capped:
                hit += "*"
                mrr += "*"
            churn = "—" if name == "A" else str(r["changed_top5"])
            churn_msg = "—" if name == "A" else str(r["changed_top5_messages"])
            d_recall = "—" if name == "A" else fmt_delta(r["delta_recall"], r["delta_recall_ci"])
            d_mrr = "—" if name == "A" else fmt_delta(r["delta_mrr"], r["delta_mrr_ci"])
            out.append(
                f"| {labels[name]} | {r['recall_at_5']:.3f} | {hit} | {mrr} | {r['zero_hit']} | "
                f"{r['p50_ms']:.2f} | {r['p95_ms']:.2f} | {churn} | {churn_msg} | "
                f"{d_recall} | {d_mrr} |"
            )
        if capped:
            out.append("")
            out.append(
                "`*` 该视图下这两列是**构造恒等**（任何 MATCH 行都含该字面量），不是测量结果。"
            )
    out.append("")
    out.append("### focus 视图按 kind 分解（Recall@5 / Hit@5 / MRR，n）")
    out.append("")
    out.append("| kind | cfg | n | Recall@5 | Hit@5 | MRR | 零命中 |")
    out.append("| --- | --- | ---: | ---: | ---: | ---: | ---: |")
    for kind in ("identifier", "phrase", "short"):
        for name in ("A", "B", "B*", "C"):
            r = results[f"focus:{name}"]
            sub = [s for s in r["per_query"] if s["kind"] == kind]
            if not sub:
                continue
            n = len(sub)
            out.append(
                f"| {kind} | {name} | {n} | {sum(s['recall'] for s in sub) / n:.3f} | "
                f"{sum(1 for s in sub if s['hit']) / n:.3f} | "
                f"{sum(s['mrr'] for s in sub) / n:.3f} | "
                f"{sum(1 for s in sub if s['rows'] == 0)} |"
            )

    # Discriminability: turn the measured variance into a sample-size statement.
    out.append("")
    out.append("### 判别力 — 用实测每查询差值的 SD 反推需要多少条（focus 视图）")
    out.append("")
    out.append(
        "n 是把 CI 半宽压到 2pp / 3pp 所需的查询数（`(1.96·SD/半宽)²`）；"
        "「检出现有效应」是按 80% 功效、当前观测 |Δ| 所需的 n（`((1.96+0.84)·SD/|Δ|)²`）。"
        "SD 是逐查询配对差值的样本标准差。"
    )
    out.append("")
    out.append(
        "| cfg | 指标 | 观测 Δ | 95%CI 半宽 | SD | n@2pp 半宽 | n@3pp 半宽 | n@检出现有效应(80%) |"
    )
    out.append("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    for name in ("B", "B*", "C"):
        r = results[f"focus:{name}"]
        for metric, dkey, ckey in (
            ("Recall@5", "delta_recall", "delta_recall_ci"),
            ("MRR", "delta_mrr", "delta_mrr_ci"),
        ):
            effect = r[dkey]
            lo, hi = r[ckey]
            sd = r[f"{dkey}_sd"]
            half = (hi - lo) / 2.0
            detect = "∞"
            if sd > 0 and abs(effect) > 0:
                val = ((1.96 + 0.8416) * sd / abs(effect)) ** 2
                detect = f"{math.ceil(val):,}"
            out.append(
                f"| {name} | {metric} | {effect:+.3f} | {half:.3f} | {sd:.3f} | "
                f"{n_for_halfwidth(sd, 0.02)} | {n_for_halfwidth(sd, 0.03)} | {detect} |"
            )
    return "\n".join(out)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--db", type=Path, default=None, help="copy of nini.db (never the live file)")
    ap.add_argument("--queries", type=Path, default=DEFAULT_QUERIES)
    ap.add_argument("--store", type=Path, default=DEFAULT_STORE)
    ap.add_argument(
        "--store-source",
        choices=("head", "worktree"),
        default="head",
        help="read baseline SQL from git HEAD (released code, default) or the working tree",
    )
    ap.add_argument("--limit", type=int, default=5)
    ap.add_argument("--repeats", type=int, default=5)
    ap.add_argument("--json", type=Path, default=None)
    ap.add_argument(
        "--check-sources",
        action="store_true",
        help="compare HEAD vs worktree baseline SQL (byte-for-byte) and exit; no database needed",
    )
    ap.add_argument(
        "--allow-live",
        action="store_true",
        help="permit the live workspace db (don't)",
    )
    args = ap.parse_args(argv)

    # The source self-check does not touch a database; run it before the db guard
    # so it can be used (and in CI) without a snapshot.
    if args.check_sources:
        return check_sources(args.store)

    if args.db is None:
        print("--db is required (a copy of the workspace database)", file=sys.stderr)
        return 2
    db = args.db.resolve()
    if db == LIVE_DB.resolve() and not args.allow_live:
        print(
            f"refusing the live daemon database ({db}); copy it first "
            "(`sqlite3 'file:...?mode=ro' '.backup /tmp/nini-copy.db`) or pass --allow-live",
            file=sys.stderr,
        )
        return 2
    if not db.exists():
        print(f"db not found: {db}", file=sys.stderr)
        return 2

    sql_rows, sql_like, min_chars = load_store_sql(args.store, args.store_source)
    rev = git_rev()  # pinned once: HEAD can move while a 5-minute run is in flight
    if args.store_source == "head":
        try:
            head_src = read_store_source(args.store, "head")
            if args.store.exists() and args.store.read_text(encoding="utf-8") != head_src:
                print(
                    f"note: {args.store} differs from HEAD ({rev}); the baseline is still "
                    "HEAD (pass --store-source worktree to measure the working tree)",
                    file=sys.stderr,
                )
        except OSError:
            pass
    payload = json.loads(args.queries.read_text(encoding="utf-8"))
    queries = payload["queries"]

    conn = sqlite3.connect(str(db))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = 1")
    try:
        indexed = conn.execute("SELECT COUNT(*) FROM search_parts_fts").fetchone()[0]
    except sqlite3.OperationalError as exc:
        print(
            f"no FTS index in {db} ({exc}); use a copy the daemon has opened at least once",
            file=sys.stderr,
        )
        return 2

    results = evaluate(
        conn,
        queries,
        limit=args.limit,
        repeats=args.repeats,
        sql_rows=sql_rows,
        sql_like=sql_like,
        min_chars=min_chars,
    )
    conn.close()

    meta = {
        "n": len(queries),
        "n_focus": sum(1 for q in queries if q.get("expected_focus_session_ids")),
        "limit": args.limit,
        "repeats": args.repeats,
        "db": str(db),
        "index_rows": indexed,
        "min_chars": min_chars,
        "store_source": args.store_source,
        "store_rev": rev,
        "kinds": {
            k: sum(1 for q in queries if q["kind"] == k) for k in ("identifier", "phrase", "short")
        },
    }
    print(render(results, meta))
    if args.json:
        args.json.write_text(
            json.dumps({"meta": meta, "results": results}, ensure_ascii=False, indent=2) + "\n"
        )
        print(f"\nwrote {args.json}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
