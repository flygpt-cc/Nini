#!/usr/bin/env python3
"""Rank three transcript-search orderings against the frozen eval set (T674).

What is measured
----------------
`GET /api/search` ranks by ``bm25(search_parts_fts)`` with ``(rank, parts.rowid)``
as the total order (``SEARCH_MESSAGES_SQL`` in
``packages/nini-core/nini_core/store.py``). Two candidate changes are on the
table — **title weighting** and a **recency tie-break** — and this script asks
whether either retrieves better on 48 real queries (``queries.json``).

Configurations — same corpus, same candidate rows, same per-message
de-duplication; only the final ordering differs:

* ``A`` baseline — ``SEARCH_MESSAGES_SQL`` **verbatim**, read out of the store
  module by AST. It is never retyped here, so if production changes, `A`
  changes with it (that is the point of the control).
* ``B`` title-boost — sessions whose **title** contains the query are promoted
  ahead of the rest; bm25 order inside each tier. (FTS5's ``bm25()`` takes one
  weight per column and the index has a single ``body`` column, so *true*
  weighted bm25 needs a schema change; this is the no-migration approximation,
  which is the only one this card is allowed to build.)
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
48 queries (34 with a focus label) is small. Every difference against the
baseline is reported with a **paired bootstrap 95% CI** over queries; a CI that
straddles zero is printed as "indistinguishable", never as an improvement.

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


def load_store_sql(path: Path, source: str = "head") -> tuple[str, str, int]:
    """Read the production statements out of `store.py` without importing it.

    Importing would drag in ``aiosqlite``; parsing the module's top-level
    constant assignments yields the *same string* and fails loudly (never
    silently falls back to a copy) if the names move.
    """
    tree = ast.parse(read_store_source(path, source))
    wanted = {"SEARCH_MESSAGES_SQL", "SEARCH_MESSAGES_LIKE_SQL", "SEARCH_MIN_CHARS"}
    found: dict[str, Any] = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            target = node.targets[0]
            if isinstance(target, ast.Name) and target.id in wanted:
                found[target.id] = ast.literal_eval(node.value)
    missing = wanted - found.keys()
    if missing:
        raise SystemExit(f"{path}: missing constants {sorted(missing)}")
    return (
        found["SEARCH_MESSAGES_SQL"],
        found["SEARCH_MESSAGES_LIKE_SQL"],
        found["SEARCH_MIN_CHARS"],
    )


def like_pattern(query: str) -> str:
    escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return "%" + escaped + "%"


def fts_phrase(query: str) -> str:
    """Same quoting as `_search_phrase`."""
    return '"' + query.replace('"', '""') + '"'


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


def bootstrap_ci(diffs: list[float], seed: int = 20261211, rounds: int = 4000) -> tuple[float, float]:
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
    title: bool,
    repeats: int,
) -> tuple[list[dict], float]:
    """Execute one page; return ``(rows, median_ms)``."""
    if use_index:
        params: tuple[Any, ...] = (fts_phrase(query), None, None, limit + 1)
    else:
        params = (like_pattern(query), None, None, limit + 1)
    if title:
        params = params + (like_pattern(query),)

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
    configs = {
        "A": {"sql_index": sql_rows, "sql_like": sql_like, "title": False},
        "B": {"sql_index": TITLE_SQL, "sql_like": TITLE_LIKE_SQL, "title": True},
        "C": {"sql_index": TIME_SQL, "sql_like": TIME_LIKE_SQL, "title": False},
        "A_join": {"sql_index": JOIN_SQL, "sql_like": sql_like, "title": False},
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
                title=cfg["title"],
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
        for name in ("B", "C", "A_join"):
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
    return results


def fmt_delta(value: float, ci: tuple[float, float]) -> str:
    lo, hi = ci
    verdict = "样本量不足以区分" if lo <= 0.0 <= hi else ("更好" if lo > 0 else "更差")
    return f"{value:+.3f} [{lo:+.3f},{hi:+.3f}] {verdict}"


def render(results: dict[str, dict], meta: dict) -> str:
    labels = {"A": "A 现状 bm25", "B": "B 标题加权", "C": "C 时间 tie-break", "A_join": "A+join 对照"}
    out: list[str] = []
    out.append(
        f"n = {meta['n']} 条查询（focus 视图 {meta['n_focus']} 条）· limit = {meta['limit']} · "
        f"repeats = {meta['repeats']} · 索引行 = {meta['index_rows']} · db = {meta['db']}"
    )
    for view, (field, desc) in LABELS.items():
        out.append("")
        out.append(f"### 视图 {view} — {desc}")
        out.append("")
        out.append("| cfg | Recall@5 | Hit@5 | MRR | 零命中 | p50 ms | p95 ms | 会话序变化 | 消息序变化 | ΔRecall@5 vs A [95% CI] | ΔMRR vs A [95% CI] |")
        out.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |")
        for name in ("A", "B", "C", "A_join"):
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
                f"{r['p50_ms']:.2f} | {r['p95_ms']:.2f} | {churn} | {churn_msg} | {d_recall} | {d_mrr} |"
            )
        if capped:
            out.append("")
            out.append("`*` 该视图下这两列是**构造恒等**（任何 MATCH 行都含该字面量），不是测量结果。")
    out.append("")
    out.append("### focus 视图按 kind 分解（Recall@5 / Hit@5 / MRR，n）")
    out.append("")
    out.append("| kind | cfg | n | Recall@5 | Hit@5 | MRR | 零命中 |")
    out.append("| --- | --- | ---: | ---: | ---: | ---: | ---: |")
    for kind in ("identifier", "phrase", "short"):
        for name in ("A", "B", "C"):
            r = results[f"focus:{name}"]
            sub = [s for s in r["per_query"] if s["kind"] == kind]
            if not sub:
                continue
            n = len(sub)
            out.append(
                f"| {kind} | {name} | {n} | {sum(s['recall'] for s in sub) / n:.3f} | "
                f"{sum(1 for s in sub if s['hit']) / n:.3f} | {sum(s['mrr'] for s in sub) / n:.3f} | "
                f"{sum(1 for s in sub if s['rows'] == 0)} |"
            )
    return "\n".join(out)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--db", required=True, type=Path)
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
    ap.add_argument("--allow-live", action="store_true", help="permit the live workspace db (don't)")
    args = ap.parse_args(argv)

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
        "kinds": {k: sum(1 for q in queries if q["kind"] == k) for k in ("identifier", "phrase", "short")},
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
