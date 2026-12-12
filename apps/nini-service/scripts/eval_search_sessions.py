#!/usr/bin/env python3
"""Measure the short-query **session aggregation** (T684) on a read-only copy.

What is measured
----------------
`GET /api/search` answers a query shorter than the trigram floor from the LIKE
scan (`nini_core.store.SEARCH_MIN_CHARS = 3`; T683 moved *two CJK characters*
onto a bigram index, everything else below 3 still scans). That page is ordered
by `parts.rowid DESC` — write order — so five hits are routinely three
conversations. T684 collapses it **per session**: one item per conversation, its
newest matching message, `limit` counted in sessions.

This script compares the two projections over the frozen 180-query eval set
(`scripts/eval/search/queries.json`, same labels as T674/T679/T682/T683):

* **A** — the production per-message LIKE page, `limit + 1` rows, top-5 =
  ordered distinct sessions *of the five messages* (what the client shows today);
* **B** — the aggregated page exactly as `nini_service.search_api._session_page`
  builds it (same statement, same cursor envelope, same Python shaping).

Metrics, and what each one can and cannot say:

* `Recall@5` over the **focus** label (the literal appears in a user message of
  the session), with a paired bootstrap 95% CI over queries;
* `distinct sessions in the top 5 slots` — a *deterministic* property of the
  projection, not a statistical one (B is 5 by construction when ≥5 conversations
  match; A is whatever the message page happens to hold);
* latency p50/p95 of A's statement, B's statement, and B's whole service page
  (statement + the two epoch probes + row shaping);
* a **full cross-page walk** on the real corpus: every page after the first is
  produced from the previous page's encoded cursor, then checked for repeated
  sessions, for completeness against an independent `COUNT(DISTINCT session)`,
  and for "the item is that conversation's newest matching part".

Sample size — read this before quoting a number
------------------------------------------------
The 2-character subset is **57 queries, 53 of them labelled**. A 2pp difference
needs ~1900 of them; this set cannot resolve one, and the script prints the
measured per-query SD so the claim is checkable rather than asserted. The
deterministic metric (distinct sessions per page) is the one a release decision
may rest on; the recall delta is reported with its CI and *not* sold as a win
when the CI straddles zero.

Nothing is written: the connection is opened `mode=ro` and the script refuses the
live daemon database unless `--allow-live` is passed (don't).

Usage::

    sqlite3 "file:$HOME/.nini/workspaces/default/nini.db?mode=ro" '.backup /tmp/nini-copy.db'
    python3 apps/nini-service/scripts/eval_search_sessions.py --db /tmp/nini-copy.db
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import random
import sqlite3
import statistics
import sys
import time
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[3]
QUERIES = REPO / "scripts" / "eval" / "search" / "queries.json"
LIVE_DBS = (
    Path.home() / ".nini" / "nini.db",
    Path.home() / ".nini" / "workspaces" / "default" / "nini.db",
)

sys.path.insert(0, str(REPO))

from nini_core import store as core_store  # noqa: E402
from nini_service import search_api  # noqa: E402


class _CopyStore:
    """The three attributes `_session_page` reads, over a read-only connection.

    Not a `SqliteStore`: opening one would run the migrations and the index
    back-fill, i.e. **write** to the copy. This stands in so the measured code is
    the daemon's own (`_session_page`), not a re-implementation of it.
    """

    def __init__(self, db: Any, *, reasoning: bool = False, floor: int = 3) -> None:
        self.db = db
        self.search_mode = "fts5"
        self.search_flavor = "text+reasoning" if reasoning else "text"
        self.index_reasoning = reasoning
        self._floor = floor

    async def search_min_chars(self) -> int:
        # The LIKE-page measurement: 3 says "no index answers this length", which
        # is the state a daemon is in for a 1-char query, a non-CJK pair, and any
        # moment the bigram queue is not drained (a fresh write).
        return self._floor

    def runtime(self) -> Any:
        store = self

        class _Runtime:
            pass

        runtime = _Runtime()
        runtime.store = store
        return runtime


def like_pattern(query: str) -> str:
    """Same escaping as `nini_core.store._search_like_pattern`."""
    escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return "%" + escaped + "%"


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


def bootstrap_ci(
    diffs: list[float], seed: int = 20261212, rounds: int = 10000
) -> tuple[float, float]:
    if not diffs:
        return (float("nan"), float("nan"))
    rng = random.Random(seed)
    n = len(diffs)
    means = []
    for _ in range(rounds):
        means.append(sum(diffs[rng.randrange(n)] for _ in range(n)) / n)
    return (pct(means, 0.025), pct(means, 0.975))


def n_for_halfwidth(sd: float, half: float) -> str:
    if sd <= 0 or half <= 0:
        return "—"
    return f"{math.ceil((1.96 * sd / half) ** 2):,}"


def timed(conn: sqlite3.Connection, sql: str, params: tuple, repeats: int) -> tuple[list, float]:
    rows: list = []
    timings: list[float] = []
    for index in range(repeats + 1):  # pass 0 is a warm-up and is not timed
        started = time.perf_counter()
        rows = conn.execute(sql, params).fetchall()
        elapsed = (time.perf_counter() - started) * 1000.0
        if index:
            timings.append(elapsed)
    return rows, statistics.median(timings)


def baseline_top(
    conn: sqlite3.Connection, query: str, limit: int, repeats: int
) -> tuple[list[str], float]:
    """A — the production LIKE page; the "sessions" are a client-side dedupe."""
    sql = core_store.search_like_sql(False)
    rows, ms = timed(conn, sql, (like_pattern(query), None, None, limit + 1), repeats)
    top: list[str] = []
    for row in rows[:limit]:
        if row["session"] not in top:
            top.append(row["session"])
    return top, ms


async def aggregated_page(
    store: _CopyStore, query: str, limit: int, cursor: dict | None = None
) -> dict:
    """B — the daemon's own page function, then the cursor as the route encodes it."""
    page = await search_api._session_page(store.runtime(), query, limit, cursor)
    assert page is not None, "the copy should answer every short query from the LIKE page"
    encoded = search_api.encode_cursor(page["cursor"]) if page["has_more"] else None
    return {"page": page, "cursor": encoded}


def report_recall(
    queries: list[dict],
    rows_a: dict[str, list[str]],
    rows_b: dict[str, list[str]],
    distinct_a: dict[str, int],
    distinct_b: dict[str, int],
    latency: dict[str, list[float]],
) -> list[str]:
    scored = []
    for query in queries:
        expected = set(query.get("expected_focus_session_ids") or [])
        if not expected:
            continue
        top_a, top_b = rows_a[query["id"]], rows_b[query["id"]]
        scored.append(
            {
                "id": query["id"],
                "query": query["query"],
                "recall_a": len([s for s in top_a if s in expected]) / len(expected),
                "recall_b": len([s for s in top_b if s in expected]) / len(expected),
            }
        )
    n = len(scored)
    recall_a = sum(row["recall_a"] for row in scored) / n
    recall_b = sum(row["recall_b"] for row in scored) / n
    diffs = [row["recall_b"] - row["recall_a"] for row in scored]
    delta = statistics.mean(diffs)
    lo, hi = bootstrap_ci(diffs)
    sd = statistics.pstdev(diffs) if n > 1 else 0.0
    out = [
        f"n = {n} 条带 focus 标签的 2 字查询（2 字共 {len(queries)} 条）· limit = 5",
        "",
        "| 指标 | A 逐消息（现状） | B 按会话（T684） | Δ [95% bootstrap CI] |",
        "| --- | ---: | ---: | --- |",
        f"| Recall@5 | {recall_a:.3f} | {recall_b:.3f} | {delta:+.3f} [{lo:+.3f},{hi:+.3f}] |",
        f"| top-5 不同会话数（确定性） | {statistics.mean(distinct_a.values()):.2f} | "
        f"{statistics.mean(distinct_b.values()):.2f} | "
        f"{statistics.mean(distinct_b.values()) - statistics.mean(distinct_a.values()):+.2f} |",
        "",
    ]
    verdict = (
        "样本量不足以区分（CI 跨 0）"
        if lo <= 0.0 <= hi
        else ("更好（CI 下界 > 0）" if lo > 0 else "更差（CI 上界 < 0）")
    )
    half = (hi - lo) / 2.0
    out += [
        f"ΔRecall@5 判定：**{verdict}**；95% CI 半宽 {half:.3f}，逐查询配对差值 SD {sd:.3f}。",
        "",
        "**判别力：57 条样本判不出 2pp。** 把 CI 半宽压到 2pp 需要",
        f"**{n_for_halfwidth(sd, 0.02)} 条** short 查询"
        f"（`(1.96·SD/0.02)²`，SD = {sd:.3f}，本副本实测的逐查询配对差值）；"
        f"压到 3pp 需要 {n_for_halfwidth(sd, 0.03)} 条。",
        "卡面引用的 **~1900 条**对应 SD≈0.44（更保守的抽样口径，`(1.96·0.44/0.02)²≈1858`）；"
        "两种口径的结论一致：**57 条判不出 2pp**，本表的 Δ 只能当方向参考，"
        "可作结论的是上面那行确定性指标。",
        "",
    ]
    for name, values in latency.items():
        out.append(f"- {name}: p50 {pct(values, 0.50):.2f} ms · p95 {pct(values, 0.95):.2f} ms")
    a_p50 = pct(latency["A 逐消息语句（现状，limit+1 行）"], 0.50)
    page_key = next(key for key in latency if key.startswith("B 整个服务页"))
    page_p50 = pct(latency[page_key], 0.50)
    out.append(
        f"- **同轮对照：B 整个服务页 p50 / A 语句 p50 = {page_p50 / a_p50:.2f}×**"
        "（≤1.0 即 LIKE 路径没有变慢；聚合在语句里完成，没有第二次扫描）"
    )
    return out


async def cross_page_walk(
    conn: sqlite3.Connection, store: _CopyStore, query: str, limit: int
) -> list[str]:
    """Page through one real query and prove the projection holds across pages."""
    pattern = like_pattern(query)
    types = "('text')"
    truth = conn.execute(
        f"SELECT COUNT(DISTINCT session) FROM parts WHERE type IN {types} AND text LIKE ?1 "
        "ESCAPE '\\'",
        (pattern,),
    ).fetchone()[0]
    newest = {
        row["session"]: row["message_id"]
        for row in conn.execute(
            f"""
            WITH matched AS (
                SELECT session, message_id, rowid FROM parts
                 WHERE type IN {types} AND text LIKE ?1 ESCAPE '\\'
            ), best AS (
                SELECT session, message_id, rowid,
                       ROW_NUMBER() OVER (PARTITION BY session ORDER BY rowid DESC) AS rn
                  FROM matched
            )
            SELECT session, message_id FROM best WHERE rn = 1
            """,
            (pattern,),
        )
    }
    seen: list[str] = []
    cursor: dict | None = None
    pages = 0
    dropped: list[int] = []
    while True:
        result = await aggregated_page(store, query, limit, cursor)
        page = result["page"]
        pages += 1
        assert pages < 10_000, "paging must terminate"
        seen += [item["session"] for item in page["items"]]
        if page.get("dropped"):
            dropped.append(int(page["dropped"]))
        for item in page["items"]:
            assert item["message_id"] == newest[item["session"]], (
                f"{item['session']} is not represented by its newest matching message"
            )
        if not page["has_more"]:
            break
        cursor, problem = search_api.decode_cursor(result["cursor"])
        assert problem is None, problem
    lines = [
        f"- 查询 `{query}`（limit={limit}）：{pages} 页共 {len(seen)} 条，"
        f"独立统计 {truth} 个会话；"
        f"重复会话 {len(seen) - len(set(seen))} 个；"
        f"会话覆盖 {'完整' if set(seen) == set(newest) else '不完整'}；"
        "每项均为该会话最新命中（逐项已断言）"
        + (f"；cursorDropped 出现 {len(dropped)} 次（最大 {max(dropped)}）" if dropped else ""),
    ]
    assert len(seen) == len(set(seen)), "a conversation repeated across pages"
    assert set(seen) == set(newest) and len(seen) == truth, (len(seen), truth)
    return lines


async def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--db", type=Path, required=True, help="copy of nini.db (never the live file)"
    )
    parser.add_argument("--queries", type=Path, default=QUERIES)
    parser.add_argument("--limit", type=int, default=5)
    parser.add_argument("--repeats", type=int, default=5)
    parser.add_argument("--allow-live", action="store_true")
    args = parser.parse_args(argv)

    db = args.db.resolve()
    if any(db == live.resolve() for live in LIVE_DBS) and not args.allow_live:
        print(
            f"refusing the live daemon database ({db}); make a .backup copy first", file=sys.stderr
        )
        return 2
    if not db.exists():
        print(f"db not found: {db}", file=sys.stderr)
        return 2

    payload = json.loads(args.queries.read_text(encoding="utf-8"))
    short = [q for q in payload["queries"] if len(q["query"]) == 2]
    load = os.getloadavg()[0] if hasattr(os, "getloadavg") else float("nan")
    print(f"# T684 acceptance — 2-character subset: {len(short)} queries, db = {db}")
    print(f"# load average at start: {load:.2f}（绝对毫秒随机器负载漂，比的是 A/B 同轮对照）")

    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = 1")
    import aiosqlite  # already a daemon dependency

    adb = await aiosqlite.connect(f"file:{db}?mode=ro", uri=True)
    adb.row_factory = sqlite3.Row
    store = _CopyStore(adb)
    try:
        rows_a: dict[str, list[str]] = {}
        rows_b: dict[str, list[str]] = {}
        distinct_a: dict[str, int] = {}
        distinct_b: dict[str, int] = {}
        latency_a: list[float] = []
        latency_b: list[float] = []
        latency_page: list[float] = []
        for query in short:
            top_a, ms_a = baseline_top(conn, query["query"], args.limit, args.repeats)
            rows_a[query["id"]] = top_a
            distinct_a[query["id"]] = len(top_a)
            latency_a.append(ms_a)

            b_rows, ms_b = await _timed_aggregated(
                adb, store, query["query"], args.limit, args.repeats
            )
            rows_b[query["id"]] = [item["session"] for item in b_rows]
            distinct_b[query["id"]] = len({item["session"] for item in b_rows})
            latency_b.append(ms_b)
            latency_page.append(await _timed_page(store, query["query"], args.limit, args.repeats))
    finally:
        await adb.close()
        conn.close()

    for line in report_recall(
        short,
        rows_a,
        rows_b,
        distinct_a,
        distinct_b,
        {
            "A 逐消息语句（现状，limit+1 行）": latency_a,
            "B 按会话语句（T684）": latency_b,
            "B 整个服务页（语句 + 两个 epoch 探针 + 组装）": latency_page,
        },
    ):
        print(line)

    # Cross-page: the query with the most conversations is the one that pages.
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    adb = await aiosqlite.connect(f"file:{db}?mode=ro", uri=True)
    adb.row_factory = sqlite3.Row
    store = _CopyStore(adb)
    try:
        counts = [
            (
                conn.execute(
                    "SELECT COUNT(DISTINCT session) FROM parts WHERE type = 'text' "
                    "AND text LIKE ?1 ESCAPE '\\'",
                    (like_pattern(query["query"]),),
                ).fetchone()[0],
                query["query"],
            )
            for query in short
        ]
        counts.sort(reverse=True)
        print("\n## 跨页（真实语料，连续翻完）")
        for total, query in counts[:2]:
            for line in await cross_page_walk(conn, store, query, args.limit):
                print(line)
            print(f"  （该查询共 {total} 个会话）")
    finally:
        await adb.close()
        conn.close()
    return 0


async def _timed_aggregated(
    db: Any, store: _CopyStore, query: str, limit: int, repeats: int
) -> tuple[list[dict], float]:
    """B's statement alone (same statement `_session_page` runs), p50 of `repeats`."""
    like_sql = core_store.search_like_sql(False)
    sql = search_api._session_page_sql(like_sql)
    params = (like_pattern(query), None, None, -1, None, limit + 1)
    rows: list[Any] = []
    timings: list[float] = []
    for index in range(repeats + 1):
        started = time.perf_counter()
        cursor = await db.execute(sql, params)
        rows = list(await cursor.fetchall())
        elapsed = (time.perf_counter() - started) * 1000.0
        if index:
            timings.append(elapsed)
    items = [
        {"session": str(row["session"]), "message_id": str(row["message_id"])}
        for row in rows[:limit]
    ]
    return items, statistics.median(timings)


async def _timed_page(store: _CopyStore, query: str, limit: int, repeats: int) -> float:
    """B's whole service page (statement + epoch probes + shaping), p50 of `repeats`.

    A warm-up pass first, exactly like the statement measurement: the epoch probes
    are two index seeks behind the same page cache, and timing the first call after
    a cold open would attribute page-cache cost to the code.
    """
    timings: list[float] = []
    for index in range(repeats + 1):
        started = time.perf_counter()
        await aggregated_page(store, query, limit)
        elapsed = (time.perf_counter() - started) * 1000.0
        if index:
            timings.append(elapsed)
    return statistics.median(timings)


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
