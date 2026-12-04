#!/usr/bin/env python3
"""Sample production sessions into a privacy-safe evaluation fixture.

Reads ``opencode.db`` strictly read-only (``mode=ro``) and writes only session
ids plus aggregate counters. No prompt, completion, title, file path or error
text is copied into the fixture.

Strata (7 × 4 = up to 28 unique sessions):

* ``tiny`` / ``small`` / ``medium`` / ``large`` — message-count bands split at
  p25 / p50 / p90 (computed on the live database).
* ``subagent-heavy`` — sessions with the most direct child sessions.
* ``tool-heavy`` — highest tool-call density (tool parts / message), min 20 msgs.
* ``reasoning-heavy`` — highest reasoning share of generated tokens, min 20 msgs.

Selection inside a band is deterministic: candidates are ordered by a seeded
SHA-1 of the session id, so re-running on the same database yields the same
sample. Cross-stratum duplicates are avoided while an unseen candidate exists.

Usage::

    python3 scripts/eval/sample_sessions.py
    python3 scripts/eval/sample_sessions.py --per-stratum 4 --out fixtures/eval/sessions.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

DEFAULT_DB = Path.home() / ".local/share/opencode/opencode.db"
DEFAULT_OUT = Path(__file__).resolve().parents[2] / "fixtures/eval/sessions.json"
STRATA = (
    "tiny",
    "small",
    "medium",
    "large",
    "subagent-heavy",
    "tool-heavy",
    "reasoning-heavy",
)
SEED = "nini-eval-v1"


def percentile(values: list[int], q: float) -> int:
    """Nearest-rank percentile (same convention as the baseline queries)."""
    if not values:
        return 0
    ordered = sorted(values)
    index = min(len(ordered) - 1, int(round((len(ordered) - 1) * q)))
    return ordered[index]


def connect(db: Path) -> sqlite3.Connection:
    # mode=ro refuses writes and DDL; safe to run while opencode holds the DB.
    uri = f"file:{db}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def load_sessions(conn: sqlite3.Connection) -> dict[str, dict]:
    sessions: dict[str, dict] = {}
    for row in conn.execute(
        "select id, parent_id, agent, model, time_created from session_v2"
    ):
        sessions[row["id"]] = {
            "id": row["id"],
            "parent_id": row["parent_id"],
            "messages": 0,
            "assistant_messages": 0,
            "parts": 0,
            "tool_calls": 0,
            "reasoning_parts": 0,
            "input": 0,
            "output": 0,
            "reasoning": 0,
            "cache_read": 0,
            "agent": row["agent"],
            "model": _model_id(row["model"]),
            "created": row["time_created"],
        }

    for row in conn.execute(
        "select session_id, type, data from session_message order by session_id, seq"
    ):
        stat = sessions.get(row["session_id"])
        if stat is None:
            continue
        stat["messages"] += 1
        try:
            data = json.loads(row["data"])
        except (TypeError, ValueError):
            continue
        if row["type"] == "user":
            stat["parts"] += 1
        elif row["type"] == "assistant":
            stat["assistant_messages"] += 1
            content = data.get("content") or []
            stat["parts"] += len(content)
            for part in content:
                kind = part.get("type")
                if kind == "tool":
                    stat["tool_calls"] += 1
                elif kind == "reasoning":
                    stat["reasoning_parts"] += 1
            tokens = data.get("tokens") or {}
            cache = tokens.get("cache") or {}
            stat["input"] += int(tokens.get("input") or 0)
            stat["output"] += int(tokens.get("output") or 0)
            stat["reasoning"] += int(tokens.get("reasoning") or 0)
            stat["cache_read"] += int(cache.get("read") or 0)
        elif row["type"] == "compaction":
            stat["parts"] += 1

    children = Counter(
        row["parent_id"]
        for row in conn.execute("select parent_id from session_v2 where parent_id is not null")
    )
    for stat in sessions.values():
        stat["fanout"] = children.get(stat["id"], 0)
    return sessions


def _model_id(raw: str | None) -> str:
    if not raw:
        return "unknown"
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return raw
    if isinstance(parsed, dict):
        return str(parsed.get("id") or "unknown")
    return str(parsed)


def tiebreak(session_id: str) -> str:
    return hashlib.sha1(f"{SEED}:{session_id}".encode()).hexdigest()


def pick(candidates: list[dict], key, *, limit: int, chosen: set[str], reverse: bool) -> list[str]:
    """Pick up to ``limit`` ids, preferring not-yet-chosen sessions."""
    ordered = sorted(candidates, key=lambda s: (key(s), tiebreak(s["id"])), reverse=reverse)
    fresh = [s for s in ordered if s["id"] not in chosen]
    pool = fresh if len(fresh) >= limit else ordered
    return [s["id"] for s in pool[:limit]]


def build(db: Path, per_stratum: int) -> dict:
    conn = connect(db)
    try:
        sessions = load_sessions(conn)
    finally:
        conn.close()

    all_sessions = list(sessions.values())
    message_counts = [s["messages"] for s in all_sessions if s["messages"] > 0]
    p25 = percentile(message_counts, 0.25)
    p50 = percentile(message_counts, 0.50)
    p90 = percentile(message_counts, 0.90)

    bands = {
        "tiny": lambda s: 0 < s["messages"] <= p25,
        "small": lambda s: p25 < s["messages"] <= p50,
        "medium": lambda s: p50 < s["messages"] <= p90,
        "large": lambda s: s["messages"] > p90,
    }

    chosen: set[str] = set()
    picked_for: dict[str, list[str]] = {}
    method: dict[str, str] = {}

    def record(stratum: str, ids: list[str]) -> None:
        for sid in ids:
            picked_for.setdefault(sid, []).append(stratum)

    # tiny = smallest, large = largest (stress the ends); small / medium are a
    # deterministic pseudo-random draw so they represent the band, not its edge.
    band_order = {
        "tiny": (lambda s: s["messages"], False),
        "small": (lambda s: 0, False),
        "medium": (lambda s: 0, False),
        "large": (lambda s: s["messages"], True),
    }
    for stratum, in_band in bands.items():
        candidates = [s for s in all_sessions if in_band(s)]
        key, reverse = band_order[stratum]
        ids = pick(candidates, key, limit=per_stratum, chosen=chosen, reverse=reverse)
        chosen.update(ids)
        record(stratum, ids)
        edge = "smallest" if stratum == "tiny" else "largest" if stratum == "large" else "hash"
        method[stratum] = f"message band ({stratum}); pick {edge}"

    parents = [s for s in all_sessions if s["fanout"] > 0]
    ids = pick(parents, lambda s: s["fanout"], limit=per_stratum, chosen=chosen, reverse=True)
    chosen.update(ids)
    record("subagent-heavy", ids)
    method["subagent-heavy"] = "direct child sessions (fanout) descending"

    tool_pool = [s for s in all_sessions if s["messages"] >= 20 and s["tool_calls"] > 0]
    ids = pick(
        tool_pool,
        lambda s: s["tool_calls"] / s["messages"],
        limit=per_stratum,
        chosen=chosen,
        reverse=True,
    )
    chosen.update(ids)
    record("tool-heavy", ids)
    method["tool-heavy"] = "tool parts / messages descending, min 20 messages"

    reasoning_pool = [
        s
        for s in all_sessions
        if s["messages"] >= 20 and s["reasoning"] > 0 and s["output"] + s["reasoning"] > 0
    ]
    ids = pick(
        reasoning_pool,
        lambda s: s["reasoning"] / (s["output"] + s["reasoning"]),
        limit=per_stratum,
        chosen=chosen,
        reverse=True,
    )
    chosen.update(ids)
    record("reasoning-heavy", ids)
    method["reasoning-heavy"] = "reasoning / (output + reasoning) descending, min 20 messages"

    fields = (
        "id",
        "parent_id",
        "messages",
        "parts",
        "tool_calls",
        "input",
        "output",
        "reasoning",
        "cache_read",
        "agent",
        "model",
    )
    selected = []
    for sid in sorted(picked_for):
        stat = sessions[sid]
        entry = {key: stat[key] for key in fields}
        entry["picked_for"] = sorted(picked_for[sid], key=STRATA.index)
        selected.append(entry)

    sampled_at = datetime.now(UTC).date().isoformat()
    return {
        "schema": 1,
        "source": "opencode.db",
        "sampled_at": sampled_at,
        "selection": {
            "strata": list(STRATA),
            "per_stratum": per_stratum,
            "seed": SEED,
            "percentiles": {"messages_p25": p25, "messages_p50": p50, "messages_p90": p90},
            "method": method,
            "unique_sessions": len(selected),
        },
        "sessions": selected,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--per-stratum", type=int, default=4)
    args = parser.parse_args()

    if not args.db.exists():
        parser.error(f"database not found: {args.db}")

    fixture = build(args.db, args.per_stratum)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(fixture, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    counts = Counter(s for entry in fixture["sessions"] for s in entry["picked_for"])
    print(f"wrote {args.out} ({len(fixture['sessions'])} unique sessions)")
    for stratum in STRATA:
        print(f"  {stratum:16s} {counts[stratum]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
