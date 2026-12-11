#!/usr/bin/env python3
"""Build (and re-verify) the transcript-search evaluation set.

Two labels per query, both mechanical
-------------------------------------
A search query over a transcript has no single right answer, so this set
carries **two** relevance labels and the evaluator reports both. Neither is
hand-typed: both are recomputed from the database by ``LIKE`` over exactly the
corpus the index covers (``parts.type='text'``).

``expected_session_ids`` — *coverage label*
    every session with the literal string anywhere in its indexed text. This is
    the widest defensible truth: if a session mentions the string, returning it
    is never wrong. Its weakness is that it cannot rank: every row a MATCH
    returns contains the string, so any hit is "relevant" and Hit@5/MRR are 1.0
    by construction. It is used for recall **breadth** only, and the evaluator
    prints it with that caveat.

``expected_focus_session_ids`` — *focus label*
    the sessions where the string appears in a **user-authored message**
    (``messages.role='user'``). Rationale: someone searching their own history
    is usually after the conversation where *they* raised the thing, not the
    hundred agent log lines that echoed it. This is the label that can rank, and
    the one the three orderings are actually compared on.

Two sources of queries (both reproducible)
------------------------------------------
``CURATED`` — hand-read on real snippets, each tagged with *why* it is worth
asking. Kept because a human argued it is a realistic search. Its only
mechanical gate is the document-frequency window below.

``AUTO`` — sampled from the corpus with a **fixed seed** and **explicit rules**
(:data:`DISCOVERY_SEED`, :func:`discover`). Every auto query is a *delimited*
run of CJK characters found in a **user** message (so it carries a focus label
by construction), or an ASCII identifier token from a user message. Bounded
n-gram sizes keep them word-like rather than mid-word fragments; a function-
character stop set drops the ``的``/``了``/``要`` filler that a raw n-gram
sampler would otherwise emit. Adding more queries is what narrows the bootstrap
CI enough to resolve 2–3pp differences (T679), so the sampler exists to grow the
set without hand-writing 130 queries.

Selection rule (reproducible)
-----------------------------
A candidate is kept if its **session document frequency** lands in
``MIN_DF..MAX_DF``: below that a top-5 page cannot discriminate (df=0 is a
miss), above it the query is a common word ("用例", "日志") and breadth says
nothing. Auto candidates are pre-filtered on *occurrence* count (which is an
upper bound on df), then confirmed by the authoritative ``LIKE`` label; anything
that fails confirmation lands in ``rejected.json`` with the reason, so the 剔除
is auditable rather than silent.

Usage::

    # always on a *copy* of the live database
    python3 scripts/eval/search/build_queries.py --db /tmp/nini-copy.db
    python3 scripts/eval/search/build_queries.py --db /tmp/nini-copy.db --check

``--check`` re-derives every label *and* every auto query and exits non-zero on
drift (CI guard). The connection is ``PRAGMA query_only = 1`` and the live
workspace database is refused unless ``--allow-live`` is passed.
"""

from __future__ import annotations

import argparse
import collections
import json
import random
import re
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_OUT = HERE / "queries.json"
DEFAULT_REJECTED = HERE / "rejected.json"
LIVE_DB = Path.home() / ".nini" / "workspaces" / "default" / "nini.db"

#: Bounds on the coverage label's document frequency. Above ~30 the query is a
#: common word ("用例", "日志") and top-5 breadth says nothing.
MIN_DF = 1
MAX_DF = 30

#: Fixed seed for auto sampling. Changing it reshuffles every ``AUTO`` query, so
#: it is pinned here and asserted by ``--check`` (the ids would drift otherwise).
DISCOVERY_SEED = 20261211

#: Target size per kind. Curated entries count toward the target; the sampler
#: fills the rest. Short is deliberately the biggest lever: 2-char queries take
#: the LIKE path in production (``SEARCH_MIN_CHARS = 3``) and are the weakest
#: retrieval path, so they need the most samples to tell an improvement from
#: noise.
KIND_TARGETS = {"identifier": 60, "phrase": 60, "short": 60}

#: Chinese function characters. Any auto n-gram containing one is dropped: they
#: are grammatical glue (的了 / 要是 / 这个), not things a person searches for.
STOP_CHARS = set(
    "的了是在不有和与或就都也还要只每这那些个我你他她它们把被给从对让会能但而"
    "且吗呢吧啊么什怎何几多少上下里前后中内外时可已经如果因为所以然后仍再很太"
    "最更着过又即其此该并免请则各等含项起先真取做用按填想到去来问说讲找放拿弄"
    "干搞想觉两种三四五七八九十万百没别非"
)

#: Tokens excluded for presentation, not relevance: they are real corpus strings
#: but not something to print in an eval table handed to reviewers.
BLOCKLIST = {"傻逼", "妈的", "卧槽", "操蛋", "尼玛", "他妈的"}

#: English function words / placeholders that make useless search terms.
EN_STOP = {
    "the",
    "and",
    "for",
    "with",
    "this",
    "that",
    "from",
    "true",
    "false",
    "null",
    "none",
    "https",
    "http",
    "json",
    "text",
    "here",
    "there",
    "what",
    "when",
    "yes",
    "no",
}

IDENT_RE = re.compile(r"(?<![A-Za-z0-9_.\-])[A-Za-z][A-Za-z0-9_.\-]{2,23}(?![A-Za-z0-9_.\-])")

#: Delimited CJK runs: the match is the *whole* run between non-CJK characters,
#: so a bigram is a standalone two-character word, not a slice of a longer one.
CJK_RUN_RE = {
    n: re.compile(rf"(?<![\u4e00-\u9fff])([\u4e00-\u9fff]{{{n}}})(?![\u4e00-\u9fff])")
    for n in (2, 3, 4, 5, 6)
}

#: (query, kind, why) — ``kind`` is one of ``identifier`` (code symbol / ASCII
#: term), ``phrase`` (Chinese multi-character phrase, exercises the trigram
#: index), ``short`` (2–4 characters; 2-char queries fall back to LIKE by
#: design, ``SEARCH_MIN_CHARS = 3``).
CURATED: list[tuple[str, str, str]] = [
    # ---- identifiers / ASCII symbols -------------------------------------
    (
        "holdout-sessions",
        "identifier",
        "评测集产物路径 fixtures/eval/holdout-sessions.json，出现在三篇评测集会话",
    ),
    ("replay_context", "identifier", "scripts/eval/replay_context.py 脚本名"),
    ("cost_split", "identifier", "scripts/eval/cost_split.py 脚本名"),
    ("delivery_state", "identifier", "工作台交付状态表（nod 能力吸收 / agent 重构两篇）"),
    ("subagent_summaries", "identifier", "子代理摘要聚合接口 _subagent_summaries"),
    ("prompt_keys", "identifier", "幂等表名 prompt_keys，跨删除/迁移/重复数据多篇"),
    ("import_state", "identifier", "导入游标表名 import_state"),
    ("lazy-load", "identifier", "TUI 懒加载失败的英文描述（纯助手侧，作为无 focus 标注的对照）"),
    ("EXPLAIN QUERY PLAN", "identifier", "查询计划验证命令（含空格的多词查询）"),
    ("keyset", "identifier", "游标分页方式；N53/N110 等多篇会话"),
    ("FFmpeg", "identifier", "工具链依赖名，同时验证大小写不敏感匹配"),
    ("WebdriverIO", "identifier", "测试栈名，出现在多篇技术调研"),
    ("VACUUM", "identifier", "会话库清理动作（大写关键词）"),
    ("base64url", "identifier", "不透明游标 / 配对码哈希的编码方式"),
    ("tie-break", "identifier", "排序平局处理，出现在评测与排序讨论"),
    ("Recall@5", "identifier", "带 @ 符号的指标名（golden set 讨论），验证符号不破坏 FTS 语法"),
    ("sample_sessions", "identifier", "scripts/eval/sample_sessions.py 采样脚本名"),
    ("SwiftUI", "identifier", "客户端 UI 框架名，跨 iOS 会话"),
    ("p95", "identifier", "延迟指标写法（短 ASCII 词）"),
    # Kept in the list *because* it is rejected: an earlier ad-hoc check said this
    # had df=1, but `_` is a LIKE wildcard (it matched "search messages"). With
    # ESCAPE the literal does not exist in this corpus at all — recorded here so
    # the exclusion is visible instead of looking like cherry-picking.
    (
        "search_messages",
        "identifier",
        "store.py 搜索接口名；本库语料里没有该字面量（此前的 df=1 是 LIKE 通配符误判）",
    ),
    # ---- Chinese phrases ------------------------------------------------
    ("用例复跑", "phrase", "用例复跑结果回报（单会话专有短语）"),
    ("左滑震动", "phrase", "左滑震动断言，Flicker 手势用例（纯助手侧）"),
    ("会话假故障", "phrase", "「iOS 会话假故障」P0 标题短语（纯助手侧）"),
    ("版本缓存", "phrase", "app 版本缓存导致的 fail-closed"),
    ("分页游标", "phrase", "sessions.list 分页游标契约"),
    ("索引回填", "phrase", "索引回填没有发生（分组验证根因，纯助手侧）"),
    ("蒸馏收编", "phrase", "aitest skill 蒸馏收编批次"),
    ("门禁修复", "phrase", "Day1 门禁修复（纯助手侧）"),
    ("会话重命名", "phrase", "会话重命名端到端补齐"),
    ("事件重放", "phrase", "事件重放可复现（架构验收项，纯助手侧）"),
    ("上下文压缩", "phrase", "ADR-0004 上下文压缩策略"),
    ("桌面端配对", "phrase", "桌面端配对远程机器"),
    ("token 统计", "phrase", "token 统计口径（中文 + 空格 + 英文混排，纯助手侧）"),
    ("样本量", "phrase", "样本量不足要标 underpowered"),
    ("幂等键", "phrase", "幂等键语义，跨多篇设计会话（df 偏大，用于看 Recall@5 的分母效应）"),
    # ---- short queries (2–4 chars) --------------------------------------
    ("截屏", "short", "2 字 → 生产走 LIKE 降级；截图取证"),
    ("闪退", "short", "2 字 → LIKE 降级；启动闪退排查"),
    ("打点", "short", "2 字 → LIKE 降级；埋点/打点"),
    ("切页", "short", "2 字 → LIKE 降级；tab 切页"),
    ("串谋", "short", "2 字 → LIKE 降级；威胁模型 collusion"),
    ("快慢", "short", "2 字 → LIKE 降级；跑批快慢不定"),
    ("漏检", "short", "2 字 → LIKE 降级；漏检/假通过"),
    ("句柄", "short", "2 字 → LIKE 降级；会话/编排器句柄"),
    ("白屏", "short", "2 字 → LIKE 降级；启动白屏"),
    ("压测", "short", "2 字 → LIKE 降级；压测"),
    ("时间轴", "short", "3 字 → 恰好等于 trigram 下限，走 FTS"),
    ("哨兵", "short", "2 字 → LIKE 降级；就绪哨兵/塌方哨兵"),
    ("序列号", "short", "3 字 → FTS；事件序列号"),
    ("触发器", "short", "3 字 → FTS；索引维护触发器"),
]


def connect(path: Path) -> sqlite3.Connection:
    # `query_only` makes "this script never writes" a property of the
    # connection, not a promise in a docstring.
    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = 1")
    return conn


def like_pattern(query: str) -> str:
    """`%query%` with LIKE metacharacters escaped (mirrors `_search_like_pattern`).

    The escaping matters: an earlier draft of this set asked for
    ``search_messages`` and got a spurious hit because ``_`` is a LIKE wildcard
    (it matched "search messages"). Every label here is computed with
    ``ESCAPE '\\'`` for that reason.
    """
    escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return "%" + escaped + "%"


def sessions_containing(conn: sqlite3.Connection, query: str) -> list[dict]:
    rows = conn.execute(
        """
        SELECT p.session AS sid,
               COALESCE(s.title, '') AS title,
               s.updated_at AS updated_at,
               COUNT(*) AS hits
          FROM parts p
          LEFT JOIN sessions s ON s.id = p.session
         WHERE p.type = 'text' AND p.text LIKE ? ESCAPE '\\'
         GROUP BY p.session
         ORDER BY hits DESC, sid
        """,
        (like_pattern(query),),
    ).fetchall()
    return [dict(r) for r in rows]


def focus_sessions(conn: sqlite3.Connection, query: str) -> list[dict]:
    rows = conn.execute(
        """
        SELECT DISTINCT p.session AS sid, COALESCE(s.title, '') AS title
          FROM parts p
          JOIN messages m ON m.id = p.message_id
          LEFT JOIN sessions s ON s.id = p.session
         WHERE p.type = 'text' AND m.role = 'user' AND p.text LIKE ? ESCAPE '\\'
         ORDER BY sid
        """,
        (like_pattern(query),),
    ).fetchall()
    return [dict(r) for r in rows]


# ---------------------------------------------------------------------------
# Auto candidate discovery — deterministic function of the corpus
# ---------------------------------------------------------------------------


def _identifier_ok(tok: str) -> bool:
    """Cheap shape filters so the sampler does not emit opaque ids / stopwords."""
    if not (4 <= len(tok) <= 24):
        return False
    if not re.search(r"[a-z]", tok):
        return False
    if tok.lower() in EN_STOP:
        return False
    if re.fullmatch(r"[0-9a-f]{5,}", tok):  # git short-sha / hex blob
        return False
    if re.fullmatch(r"[A-Z0-9_]+", tok) and "_" not in tok:  # SHOUTING noise
        return False
    # long token with no separator: opaque id / protobuf name / random base62
    if len(tok) >= 14 and not re.search(r"[_.\-/]", tok):
        return False
    # medium-length no-separator token with digits and both cases: base62-ish id
    if (
        len(tok) >= 10
        and not re.search(r"[_.\-/]", tok)
        and re.search(r"[0-9]", tok)
        and re.search(r"[A-Z]", tok)
        and re.search(r"[a-z]", tok)
    ):
        return False
    return True


def discover(conn: sqlite3.Connection) -> dict[str, collections.Counter]:
    """Count, per candidate, (a) how many **user** parts it appears in and
    (b) how many parts *anywhere* contain it.

    The pool is *delimited* CJK runs of length 2/3 (short) and 4/5/6 (phrase),
    and shape-filtered ASCII identifiers, all read from **user** messages so the
    resulting query carries a focus label by construction.

    ``user_occ >= 2`` drops one-off fragments. ``cov_occ <= MAX_DF`` is an upper
    bound on session df (df counts sessions, which cannot exceed the parts that
    contain the literal), so sampling from that window avoids most post-hoc
    ``df`` rejections — a cheap guard that keeps the confirmed-label pass short.
    """
    sizes = (2, 3, 4, 5, 6)
    user_occ: dict[str, collections.Counter] = {
        "identifier": collections.Counter(),
        "short2": collections.Counter(),
        "short3": collections.Counter(),
        "phrase": collections.Counter(),
    }
    user_texts: list[str] = []
    for row in conn.execute(
        """
        SELECT m.role AS role, p.text AS text
          FROM parts p
          LEFT JOIN messages m ON m.id = p.message_id
         WHERE p.type = 'text' AND p.text IS NOT NULL
         ORDER BY p.rowid
        """
    ):
        if row["role"] != "user":
            continue
        text = row["text"]
        user_texts.append(text)
        for tok in set(IDENT_RE.findall(text)):
            if _identifier_ok(tok):
                user_occ["identifier"][tok] += 1
        for n in sizes:
            seen = set(CJK_RUN_RE[n].findall(text))
            got = [g for g in seen if g not in BLOCKLIST and not any(ch in STOP_CHARS for ch in g)]
            if not got:
                continue
            if n == 2:
                user_occ["short2"].update(got)
            elif n == 3:
                user_occ["short3"].update(got)
            else:
                user_occ["phrase"].update(got)

    # Coverage occurrence bound: only test candidates that survived pass 1.
    candidate_sets = {
        n: set(user_occ["short2" if n == 2 else "short3" if n == 3 else "phrase"]) for n in sizes
    }
    cov_occ: dict[str, collections.Counter] = {
        "short2": collections.Counter(),
        "short3": collections.Counter(),
        "phrase": collections.Counter(),
        "identifier": collections.Counter(),
    }
    for row in conn.execute(
        "SELECT text FROM parts WHERE type = 'text' AND text IS NOT NULL ORDER BY rowid"
    ):
        text = row["text"]
        for n in sizes:
            wanted = candidate_sets[n]
            if not wanted:
                continue
            got = [g for g in set(CJK_RUN_RE[n].findall(text)) if g in wanted]
            if got:
                bucket = "short2" if n == 2 else "short3" if n == 3 else "phrase"
                cov_occ[bucket].update(got)
    return {"user_occ": user_occ, "cov_occ": cov_occ}


def sample_pool(
    counter: collections.Counter,
    seed: int,
    k: int,
    *,
    coverage: collections.Counter | None = None,
) -> list[str]:
    """Seeded shuffle of the in-window candidates, first ``k`` returned.

    ``min_occ=2`` semantics are baked into ``counter`` (user-part occurrences).
    When ``coverage`` is given, a candidate is only eligible if it appears in at
    most ``MAX_DF`` covered parts anywhere (an upper bound on session df).
    """
    keys = []
    for q, occ in counter.items():
        if occ < 2 or occ > MAX_DF:
            continue
        if coverage is not None and coverage.get(q, 0) > MAX_DF:
            continue
        keys.append(q)
    keys.sort()
    rng = random.Random(seed)
    rng.shuffle(keys)
    return keys[:k]


def _make_entry(
    idx: int, query: str, kind: str, why: str, source: str, conn: sqlite3.Connection
) -> tuple[dict | None, dict | None]:
    """Label one query; return ``(entry, rejection)``.

    ``entry`` is None when the query must be dropped; ``rejection`` then carries
    the reason. Exactly one of the two is non-None.
    """
    rows = sessions_containing(conn, query)
    df = len(rows)
    if not (MIN_DF <= df <= MAX_DF):
        return None, {
            "query": query,
            "kind": kind,
            "source": source,
            "df": df,
            "reason": f"coverage df={df} outside [{MIN_DF},{MAX_DF}]",
        }
    focus = focus_sessions(conn, query)
    coverage_titles = " | ".join(r["title"] for r in rows)
    note = (
        f"{why}。标注口径：coverage = 正文 parts.type='text' 中含该字面量的全部会话"
        f"（LIKE 复算，df={df}，命中 {sum(r['hits'] for r in rows)} 条 part）；"
        f"focus = 其中该字面量出现在 user 消息里的会话（{len(focus)} 个）。"
        f"命中会话标题：{coverage_titles}"
    )
    if not focus:
        note += "；该词只出现在助手/系统文本，无 focus 标注（仅进 coverage 视图）"
    return (
        {
            "id": f"q{idx:02d}",
            "query": query,
            "kind": kind,
            "source": source,
            "expected_session_ids": [r["sid"] for r in rows],
            "expected_focus_session_ids": [r["sid"] for r in focus],
            "note": note,
            "_df": df,
        },
        None,
    )


def build(conn: sqlite3.Connection) -> tuple[list[dict], list[dict]]:
    kept: list[dict] = []
    rejected: list[dict] = []
    seen: set[str] = set()

    def key(q: str) -> str:
        # case-insensitive for ASCII, like SQLite's LIKE; CJK unaffected.
        return q.casefold()

    # 1) curated first — ids q001.. stay backwards compatible with the 48-set.
    for query, kind, why in CURATED:
        if key(query) in seen:
            continue
        entry, rej = _make_entry(len(kept) + 1, query, kind, why, "curated", conn)
        if rej is not None:
            rejected.append(rej)
            continue
        seen.add(key(query))
        kept.append(entry)

    # 2) auto-fill each kind to its target, deterministic order.
    pools = discover(conn)
    user_occ = pools["user_occ"]
    cov_occ = pools["cov_occ"]
    per_kind_need = {
        kind: max(0, KIND_TARGETS[kind] - sum(1 for q in kept if q["kind"] == kind))
        for kind in KIND_TARGETS
    }
    # short is deliberately all 2-char: that is the LIKE path
    # (``SEARCH_MIN_CHARS = 3``) and the measured weak spot. 3-char FTS short
    # queries already exist in CURATED (时间轴 / 序列号 / 触发器).
    short_target = per_kind_need["short"]
    plan = [
        (
            "identifier",
            "auto:user-identifier",
            "自动采样：用户消息里的 ASCII 标识符（形状过滤后按种子随机取）",
            sample_pool(
                user_occ["identifier"], DISCOVERY_SEED + 1, per_kind_need["identifier"] * 6
            ),
        ),
        (
            "short",
            "auto:user-cjk2",
            "自动采样：用户消息里被标点/空格分隔的 2 字中文词（走 LIKE 降级路径）",
            sample_pool(
                user_occ["short2"],
                DISCOVERY_SEED + 2,
                short_target * 3,
                coverage=cov_occ["short2"],
            ),
            short_target,
        ),
        (
            "phrase",
            "auto:user-cjk4-6",
            "自动采样：用户消息里被分隔的 4–6 字中文短语",
            sample_pool(
                user_occ["phrase"],
                DISCOVERY_SEED + 4,
                per_kind_need["phrase"] * 2,
                coverage=cov_occ["phrase"],
            ),
        ),
    ]
    for row in plan:
        kind, source, why, candidates = row[0], row[1], row[2], row[3]
        want = row[4] if len(row) > 4 else per_kind_need[kind]
        if want <= 0:
            continue
        got = 0
        for query in candidates:
            if got >= want:
                break
            if key(query) in seen:
                rejected.append(
                    {
                        "query": query,
                        "kind": kind,
                        "source": source,
                        "reason": "duplicate of an already-kept query",
                    }
                )
                continue
            entry, rej = _make_entry(len(kept) + 1, query, kind, why, source, conn)
            if rej is not None:
                rejected.append(rej)
                continue
            seen.add(key(query))
            kept.append(entry)
            got += 1
        per_kind_need[kind] -= got

    # 3) re-id in final order so ids are stable regardless of how many we kept.
    for i, q in enumerate(kept, start=1):
        q["id"] = f"q{i:02d}"
    return kept, rejected


def _autos(kept: list[dict]) -> list[dict]:
    return [{k: v for k, v in q.items() if not k.startswith("_")} for q in kept]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--db", required=True, type=Path, help="copy of nini.db (never the live file)")
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--rejected", type=Path, default=DEFAULT_REJECTED)
    ap.add_argument("--check", action="store_true", help="verify frozen labels against the db")
    ap.add_argument(
        "--allow-live",
        action="store_true",
        help="permit the live workspace db (don't)",
    )
    args = ap.parse_args(argv)

    db = args.db.resolve()
    if db == LIVE_DB.resolve() and not args.allow_live:
        print(
            f"refusing the live daemon database ({db}); copy it first "
            "(`sqlite3 'file:...?mode=ro' '.backup /tmp/nini-copy.db`) or pass --allow-live",
            file=sys.stderr,
        )
        return 2
    if not args.db.exists():
        print(f"db not found: {args.db}", file=sys.stderr)
        return 2
    conn = connect(args.db)
    built, rejected = build(conn)
    conn.close()

    if args.check:
        frozen = json.loads(args.out.read_text())["queries"]
        by_id = {q["id"]: q for q in frozen}
        drift = 0
        for q in built:
            old = by_id.get(q["id"])
            if old is None:
                print(f"DRIFT {q['id']} {q['query']!r}: missing from {args.out.name}")
                drift += 1
                continue
            if old.get("query") != q["query"] or old.get("kind") != q["kind"]:
                print(
                    f"DRIFT {q['id']}: frozen={old.get('query')!r}/{old.get('kind')} "
                    f"db={q['query']!r}/{q['kind']}"
                )
                drift += 1
            for field in ("expected_session_ids", "expected_focus_session_ids"):
                if sorted(old[field]) != sorted(q[field]):
                    print(
                        f"DRIFT {q['id']} {q['query']!r} {field}: "
                        f"frozen={len(old[field])} db={len(q[field])}"
                    )
                    drift += 1
        for qid in set(by_id) - {q["id"] for q in built}:
            print(f"DRIFT {qid}: frozen but not re-derived from db")
            drift += 1
        print(f"{len(built)} queries checked, {drift} drifted")
        return 1 if drift else 0

    payload = {
        "generated_from": "scripts/eval/search/build_queries.py",
        "labels": {
            "expected_session_ids": "coverage: sessions with the literal anywhere in indexed text",
            "expected_focus_session_ids": (
                "focus: of those, sessions where it appears in a user message"
            ),
        },
        "df_range": [MIN_DF, MAX_DF],
        "discovery_seed": DISCOVERY_SEED,
        "kind_targets": KIND_TARGETS,
        "queries": _autos(built),
    }
    args.out.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    args.rejected.write_text(json.dumps(rejected, ensure_ascii=False, indent=2) + "\n")
    kinds: dict[str, int] = collections.Counter(q["kind"] for q in built)
    focus = sum(1 for q in built if q["expected_focus_session_ids"])
    print(f"wrote {len(built)} queries to {args.out} ({dict(kinds)}); {focus} carry a focus label")
    print(f"rejected {len(rejected)} → {args.rejected}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
