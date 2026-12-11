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

Selection rule (reproducible)
-----------------------------
Queries are curated, not random: each entry in :data:`CURATED` was read on its
snippet in a real session and tagged with why it is worth asking. The rule for
keeping one is mechanical: its document frequency must be small enough for a
top-5 page to be discriminating (``MIN_DF..MAX_DF``). Everything else lands in
``rejected.json`` with the reason, so the 剔除 is auditable rather than silent.

Usage::

    # always on a *copy* of the live database
    python3 scripts/eval/search/build_queries.py --db /tmp/nini-copy.db
    python3 scripts/eval/search/build_queries.py --db /tmp/nini-copy.db --check

``--check`` re-derives every label and exits non-zero on drift (CI guard).
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_OUT = HERE / "queries.json"
DEFAULT_REJECTED = HERE / "rejected.json"

#: Bounds on the coverage label's document frequency. Above ~30 the query is a
#: common word ("用例", "日志") and top-5 breadth says nothing.
MIN_DF = 1
MAX_DF = 30

#: (query, kind, why) — ``kind`` is one of ``identifier`` (code symbol / ASCII
#: term), ``phrase`` (Chinese multi-character phrase, exercises the trigram
#: index), ``short`` (2–4 characters; 2-char queries fall back to LIKE by
#: design, ``SEARCH_MIN_CHARS = 3``).
CURATED: list[tuple[str, str, str]] = [
    # ---- identifiers / ASCII symbols -------------------------------------
    ("holdout-sessions", "identifier",
     "评测集产物路径 fixtures/eval/holdout-sessions.json，出现在三篇评测集会话"),
    ("replay_context", "identifier",
     "scripts/eval/replay_context.py 脚本名"),
    ("cost_split", "identifier",
     "scripts/eval/cost_split.py 脚本名"),
    ("delivery_state", "identifier",
     "工作台交付状态表（nod 能力吸收 / agent 重构两篇）"),
    ("subagent_summaries", "identifier",
     "子代理摘要聚合接口 _subagent_summaries"),
    ("prompt_keys", "identifier",
     "幂等表名 prompt_keys，跨删除/迁移/重复数据多篇"),
    ("import_state", "identifier",
     "导入游标表名 import_state"),
    ("lazy-load", "identifier",
     "TUI 懒加载失败的英文描述（纯助手侧，作为无 focus 标注的对照）"),
    ("EXPLAIN QUERY PLAN", "identifier",
     "查询计划验证命令（含空格的多词查询）"),
    ("keyset", "identifier",
     "游标分页方式；N53/N110 等多篇会话"),
    ("FFmpeg", "identifier",
     "工具链依赖名，同时验证大小写不敏感匹配"),
    ("WebdriverIO", "identifier",
     "测试栈名，出现在多篇技术调研"),
    ("VACUUM", "identifier",
     "会话库清理动作（大写关键词）"),
    ("base64url", "identifier",
     "不透明游标 / 配对码哈希的编码方式"),
    ("tie-break", "identifier",
     "排序平局处理，出现在评测与排序讨论"),
    ("Recall@5", "identifier",
     "带 @ 符号的指标名（golden set 讨论），验证符号不破坏 FTS 语法"),
    ("sample_sessions", "identifier",
     "scripts/eval/sample_sessions.py 采样脚本名"),
    ("SwiftUI", "identifier",
     "客户端 UI 框架名，跨 iOS 会话"),
    ("p95", "identifier",
     "延迟指标写法（短 ASCII 词）"),
    # Kept in the list *because* it is rejected: an earlier ad-hoc check said this
    # had df=1, but `_` is a LIKE wildcard (it matched "search messages"). With
    # ESCAPE the literal does not exist in this corpus at all — recorded here so
    # the exclusion is visible instead of looking like cherry-picking.
    ("search_messages", "identifier",
     "store.py 搜索接口名；本库语料里没有该字面量（此前的 df=1 是 LIKE 通配符误判）"),
    # ---- Chinese phrases ------------------------------------------------
    ("用例复跑", "phrase",
     "用例复跑结果回报（单会话专有短语）"),
    ("左滑震动", "phrase",
     "左滑震动断言，Flicker 手势用例（纯助手侧）"),
    ("会话假故障", "phrase",
     "「iOS 会话假故障」P0 标题短语（纯助手侧）"),
    ("版本缓存", "phrase",
     "app 版本缓存导致的 fail-closed"),
    ("分页游标", "phrase",
     "sessions.list 分页游标契约"),
    ("索引回填", "phrase",
     "索引回填没有发生（分组验证根因，纯助手侧）"),
    ("蒸馏收编", "phrase",
     "aitest skill 蒸馏收编批次"),
    ("门禁修复", "phrase",
     "Day1 门禁修复（纯助手侧）"),
    ("会话重命名", "phrase",
     "会话重命名端到端补齐"),
    ("事件重放", "phrase",
     "事件重放可复现（架构验收项，纯助手侧）"),
    ("上下文压缩", "phrase",
     "ADR-0004 上下文压缩策略"),
    ("桌面端配对", "phrase",
     "桌面端配对远程机器"),
    ("token 统计", "phrase",
     "token 统计口径（中文 + 空格 + 英文混排，纯助手侧）"),
    ("样本量", "phrase",
     "样本量不足要标 underpowered"),
    ("幂等键", "phrase",
     "幂等键语义，跨多篇设计会话（df 偏大，用于看 Recall@5 的分母效应）"),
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


def build(conn: sqlite3.Connection) -> tuple[list[dict], list[dict]]:
    kept: list[dict] = []
    rejected: list[dict] = []
    for query, kind, why in CURATED:
        rows = sessions_containing(conn, query)
        df = len(rows)
        if not (MIN_DF <= df <= MAX_DF):
            rejected.append(
                {
                    "query": query,
                    "kind": kind,
                    "df": df,
                    "reason": f"coverage df={df} outside [{MIN_DF},{MAX_DF}]",
                }
            )
            continue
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
        kept.append(
            {
                "id": f"q{len(kept) + 1:02d}",
                "query": query,
                "kind": kind,
                "expected_session_ids": [r["sid"] for r in rows],
                "expected_focus_session_ids": [r["sid"] for r in focus],
                "note": note,
                "_df": df,
            }
        )
    return kept, rejected


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--db", required=True, type=Path, help="copy of nini.db (never the live file)")
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--rejected", type=Path, default=DEFAULT_REJECTED)
    ap.add_argument("--check", action="store_true", help="verify frozen labels against the db")
    args = ap.parse_args(argv)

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
            for field in ("expected_session_ids", "expected_focus_session_ids"):
                if sorted(old[field]) != sorted(q[field]):
                    print(
                        f"DRIFT {q['id']} {q['query']!r} {field}: "
                        f"frozen={len(old[field])} db={len(q[field])}"
                    )
                    drift += 1
        print(f"{len(built)} queries checked, {drift} drifted")
        return 1 if drift else 0

    payload = {
        "generated_from": "scripts/eval/search/build_queries.py",
        "labels": {
            "expected_session_ids": "coverage: sessions with the literal anywhere in indexed text",
            "expected_focus_session_ids": "focus: of those, sessions where it appears in a user message",
        },
        "df_range": [MIN_DF, MAX_DF],
        "queries": [{k: v for k, v in q.items() if not k.startswith("_")} for q in built],
    }
    args.out.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    args.rejected.write_text(json.dumps(rejected, ensure_ascii=False, indent=2) + "\n")
    kinds: dict[str, int] = {}
    focus = 0
    for q in built:
        kinds[q["kind"]] = kinds.get(q["kind"], 0) + 1
        focus += 1 if q["expected_focus_session_ids"] else 0
    print(f"wrote {len(built)} queries to {args.out} ({kinds}); {focus} carry a focus label")
    print(f"rejected {len(rejected)} → {args.rejected}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
