#!/usr/bin/env python3
"""Replay a production session through Nini's context-assembly view.

Read-only. Given one or more ``ses_*`` ids (or a sample from the eval fixture),
reads ``opencode.db`` and reports, **without any model call**:

* (a) message count / part count,
* (b) estimated transcript tokens using Nini's upper-bound estimator
  (CJK ``1.0`` token/char, everything else ``1 / 3.5`` token/char),
* (c) share of the first N messages in the total transcript (stable prefix),
* (d) the message ordinal where ``0.85 × (window - output_reserve)`` is crossed,
  resetting the accumulator at existing compaction events (``recent_keep`` +
  checkpoint), and the earlier ``0.75`` background-summary threshold.

It also compares the estimate with the **actual** prompt size of the last
assistant call (``tokens.input + tokens.cache.read``), which is production
ground truth for that call.

No conversation text is printed or written; only aggregates leave this script.

Usage::

    python3 scripts/eval/replay_context.py --session ses_abc --session ses_def
    python3 scripts/eval/replay_context.py --fixture fixtures/eval/sessions.json --limit 3
    python3 scripts/eval/replay_context.py --sessions fixtures/eval/holdout-sessions.json --limit 3
    python3 scripts/eval/replay_context.py --fixture fixtures/eval/sessions.json --limit 3 --json
"""

from __future__ import annotations

import argparse
import json
import sqlite3
from pathlib import Path

DEFAULT_DB = Path.home() / ".local/share/opencode/opencode.db"
DEFAULT_FIXTURE = Path(__file__).resolve().parents[2] / "fixtures/eval/sessions.json"

CONTEXT_WINDOW = 128_000
OUTPUT_RESERVE = 8_192
TRIGGER_RATIO = 0.85
BG_RATIO = 0.75
RECENT_KEEP = 8_000
CHECKPOINT = 1_400
PREFIX_MESSAGES = 10
ASCII_CHARS_PER_TOKEN = 3.5


def connect(db: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def count_tokens(text: str) -> float:
    """Nini ``tokens_est_hi``: CJK 1 token/char, other 1/3.5 token/char."""
    cjk = 0
    other = 0
    for char in text:
        code = ord(char)
        if (
            0x3000 <= code <= 0x9FFF
            or 0xAC00 <= code <= 0xD7AF
            or 0xF900 <= code <= 0xFAFF
            or 0xFF00 <= code <= 0xFFEF
        ):
            cjk += 1
        else:
            other += 1
    return cjk + other / ASCII_CHARS_PER_TOKEN


def _join(value) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(_join(item) for item in value)
    if isinstance(value, dict):
        return "\n".join(_join(value[key]) for key in sorted(value))
    return "" if value is None else str(value)


def message_text(kind: str, data: dict) -> str:
    if kind == "user":
        files = data.get("files") or []
        return _join(data.get("text")) + "\n" + _join(files)
    if kind == "assistant":
        pieces: list[str] = []
        for part in data.get("content") or []:
            part_type = part.get("type")
            if part_type == "text":
                pieces.append(_join(part.get("text")))
            elif part_type == "tool":
                # Reasoning is not replayed into the wire transcript, but tool
                # arguments and tool output are.
                pieces.append(_join(part.get("name")))
                state = part.get("state") or {}
                pieces.append(_join(state.get("input")))
                pieces.append(_join(state.get("content")))
        return "\n".join(pieces)
    if kind == "compaction":
        return _join(data.get("summary"))
    if kind in {"system", "synthetic", "shell"}:
        return _join(data.get("text") or data.get("command"))
    return ""


def part_count(kind: str, data: dict) -> int:
    if kind == "assistant":
        return len(data.get("content") or [])
    return 1


def replay(
    conn: sqlite3.Connection,
    session_id: str,
    *,
    prefix_messages: int,
    context_window: int,
    output_reserve: int,
    trigger_ratio: float,
    bg_ratio: float,
) -> dict:
    rows = conn.execute(
        "select type, data from session_message where session_id = ? order by seq",
        (session_id,),
    ).fetchall()

    messages: list[tuple[str, float]] = []
    parts = 0
    last_compaction = -1
    for row in rows:
        kind = row["type"]
        try:
            data = json.loads(row["data"])
        except (TypeError, ValueError):
            data = {}
        parts += part_count(kind, data)
        messages.append((kind, count_tokens(message_text(kind, data))))
        if kind == "compaction":
            last_compaction = len(messages) - 1

    total = sum(tokens for _, tokens in messages)
    prefix = sum(tokens for _, tokens in messages[:prefix_messages])
    # Current prompt = messages after the most recent compaction (a compaction
    # replaces all earlier history with summary + recent window).
    segment = sum(tokens for _, tokens in messages[last_compaction + 1 :])

    budget = max(context_window - output_reserve, 1)
    trigger_tokens = budget * trigger_ratio
    bg_tokens = budget * bg_ratio

    cumulative = 0.0
    trigger_at = None
    bg_at = None
    for index, (kind, tokens) in enumerate(messages, start=1):
        if kind == "compaction":
            # A compaction replaces history with summary + recent window.
            cumulative = min(cumulative, RECENT_KEEP + CHECKPOINT)
            continue
        cumulative += tokens
        if bg_at is None and cumulative >= bg_tokens:
            bg_at = index
        if trigger_at is None and cumulative >= trigger_tokens:
            trigger_at = index
            break

    last_assistant = next(
        (row for row in reversed(rows) if row["type"] == "assistant"),
        None,
    )
    actual_prompt = 0
    if last_assistant is not None:
        try:
            tokens = json.loads(last_assistant["data"]).get("tokens") or {}
        except (TypeError, ValueError):
            tokens = {}
        actual_prompt = int(tokens.get("input") or 0) + int(
            (tokens.get("cache") or {}).get("read") or 0
        )

    return {
        "id": session_id,
        "messages": len(messages),
        "parts": parts,
        "est_tokens": round(total),
        "est_segment_tokens": round(segment),
        "prefix_messages": prefix_messages,
        "prefix_tokens": round(prefix),
        "prefix_ratio": round(prefix / total, 4) if total else 0.0,
        "actual_last_prompt": actual_prompt,
        "actual_vs_est": round(actual_prompt / segment, 3) if segment else 0.0,
        "compact_trigger_tokens": round(trigger_tokens),
        "compact_trigger_at": trigger_at,
        "compact_trigger_pct": (
            round(trigger_at / len(messages), 3) if trigger_at and messages else 0.0
        ),
        "background_at": bg_at,
    }


def load_ids(args: argparse.Namespace, sessions_path: Path) -> list[str]:
    ids = list(args.session or [])
    if ids:
        return ids
    fixture = json.loads(sessions_path.read_text(encoding="utf-8"))
    ids = [entry["id"] for entry in fixture.get("sessions", [])]
    return ids[: args.limit]


def render_table(results: list[dict]) -> str:
    header = (
        "| session | msgs | parts | est tokens(全量) | est tokens(当前段) | prefix(10) tokens | "
        "prefix % | last actual prompt | actual/est | 0.85 触发消息# | 触发位置 % | 0.75 后台# |\n"
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
    )
    lines = [header]
    for r in results:
        lines.append(
            f"| `{r['id']}` | {r['messages']} | {r['parts']} | {r['est_tokens']:,} | "
            f"{r['est_segment_tokens']:,} | {r['prefix_tokens']:,} | "
            f"{r['prefix_ratio'] * 100:.1f}% | "
            f"{r['actual_last_prompt']:,} | {r['actual_vs_est']:.2f}× | "
            f"{r['compact_trigger_at'] or '—'} | {r['compact_trigger_pct'] * 100:.1f}% | "
            f"{r['background_at'] or '—'} |"
        )
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--session", action="append", help="session id (repeatable)")
    parser.add_argument("--fixture", type=Path, default=DEFAULT_FIXTURE)
    parser.add_argument(
        "--sessions",
        type=Path,
        help="fixture to read when --session is absent (default: fixtures/eval/sessions.json); "
        "point this at fixtures/eval/holdout-sessions.json for stage acceptance",
    )
    parser.add_argument("--limit", type=int, default=3)
    parser.add_argument("--prefix-messages", type=int, default=PREFIX_MESSAGES)
    parser.add_argument("--context-window", type=int, default=CONTEXT_WINDOW)
    parser.add_argument("--output-reserve", type=int, default=OUTPUT_RESERVE)
    parser.add_argument("--trigger-ratio", type=float, default=TRIGGER_RATIO)
    parser.add_argument("--bg-ratio", type=float, default=BG_RATIO)
    parser.add_argument("--json", action="store_true", help="emit JSON instead of markdown")
    args = parser.parse_args()

    if not args.db.exists():
        parser.error(f"database not found: {args.db}")
    sessions_path = args.sessions or args.fixture
    ids = load_ids(args, sessions_path)
    if not ids:
        parser.error("no session ids (pass --session or --fixture)")

    conn = connect(args.db)
    try:
        results = [
            replay(
                conn,
                sid,
                prefix_messages=args.prefix_messages,
                context_window=args.context_window,
                output_reserve=args.output_reserve,
                trigger_ratio=args.trigger_ratio,
                bg_ratio=args.bg_ratio,
            )
            for sid in ids
        ]
    finally:
        conn.close()

    if args.json:
        print(json.dumps({"schema": 1, "sessions": results}, ensure_ascii=False, indent=2))
    else:
        print(render_table(results))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
