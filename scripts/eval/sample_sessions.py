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

Two complementary fixtures are produced by the same rules: a *dev* set
(``fixtures/eval/sessions.json``) used during development, and a *holdout* set
(``fixtures/eval/holdout-sessions.json``) drawn from the same database with
``--exclude`` so the two never overlap, then frozen with a ``sealed`` block and
touched only at stage acceptance.

Usage::

    python3 scripts/eval/sample_sessions.py
    python3 scripts/eval/sample_sessions.py --per-stratum 4 --out fixtures/eval/sessions.json
    python3 scripts/eval/sample_sessions.py --out fixtures/eval/holdout-sessions.json \\
        --exclude fixtures/eval/sessions.json --per-stratum 4 --assert-holdout-sealed
    python3 scripts/eval/sample_sessions.py --selftest
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import sys
import tempfile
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
DEFAULT_SEED = "nini-eval-v1"
SEED = DEFAULT_SEED
HOLDOUT_NOTE = "开发期不得查看结果；仅阶段验收跑一次"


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
    for row in conn.execute("select id, parent_id, agent, model, time_created from session_v2"):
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


def tiebreak(session_id: str, seed: str = SEED) -> str:
    return hashlib.sha1(f"{seed}:{session_id}".encode()).hexdigest()


def pick(
    candidates: list[dict],
    key,
    *,
    limit: int,
    chosen: set[str],
    reverse: bool,
    seed: str = SEED,
) -> list[str]:
    """Pick up to ``limit`` ids, preferring not-yet-chosen sessions.

    ``candidates`` is already free of excluded ids, so a holdout draw can never
    fall back onto a session that belongs to the dev set.
    """
    ordered = sorted(candidates, key=lambda s: (key(s), tiebreak(s["id"], seed)), reverse=reverse)
    fresh = [s for s in ordered if s["id"] not in chosen]
    pool = fresh if len(fresh) >= limit else ordered
    return [s["id"] for s in pool[:limit]]


def build(
    db: Path,
    per_stratum: int,
    *,
    seed: str = SEED,
    excluded: frozenset[str] | set[str] = frozenset(),
) -> dict:
    conn = connect(db)
    try:
        sessions = load_sessions(conn)
    finally:
        conn.close()

    all_sessions = list(sessions.values())
    # Percentile bands are computed on the whole database even for a holdout
    # draw, so both fixtures share one stratification rule; only the candidate
    # pool shrinks by the excluded ids.
    message_counts = [s["messages"] for s in all_sessions if s["messages"] > 0]
    p25 = percentile(message_counts, 0.25)
    p50 = percentile(message_counts, 0.50)
    p90 = percentile(message_counts, 0.90)
    pool_all = [s for s in all_sessions if s["id"] not in excluded]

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
        candidates = [s for s in pool_all if in_band(s)]
        key, reverse = band_order[stratum]
        ids = pick(candidates, key, limit=per_stratum, chosen=chosen, reverse=reverse, seed=seed)
        chosen.update(ids)
        record(stratum, ids)
        edge = "smallest" if stratum == "tiny" else "largest" if stratum == "large" else "hash"
        method[stratum] = f"message band ({stratum}); pick {edge}"

    parents = [s for s in pool_all if s["fanout"] > 0]
    ids = pick(
        parents, lambda s: s["fanout"], limit=per_stratum, chosen=chosen, reverse=True, seed=seed
    )
    chosen.update(ids)
    record("subagent-heavy", ids)
    method["subagent-heavy"] = "direct child sessions (fanout) descending"

    tool_pool = [s for s in pool_all if s["messages"] >= 20 and s["tool_calls"] > 0]
    ids = pick(
        tool_pool,
        lambda s: s["tool_calls"] / s["messages"],
        limit=per_stratum,
        chosen=chosen,
        reverse=True,
        seed=seed,
    )
    chosen.update(ids)
    record("tool-heavy", ids)
    method["tool-heavy"] = "tool parts / messages descending, min 20 messages"

    reasoning_pool = [
        s
        for s in pool_all
        if s["messages"] >= 20 and s["reasoning"] > 0 and s["output"] + s["reasoning"] > 0
    ]
    ids = pick(
        reasoning_pool,
        lambda s: s["reasoning"] / (s["output"] + s["reasoning"]),
        limit=per_stratum,
        chosen=chosen,
        reverse=True,
        seed=seed,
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
            "seed": seed,
            "percentiles": {"messages_p25": p25, "messages_p50": p50, "messages_p90": p90},
            "method": method,
            "unique_sessions": len(selected),
        },
        "sessions": selected,
    }


def ids_sha256(ids: list[str] | tuple[str, ...]) -> str:
    """Seal digest: sha256 over the sorted ids joined by newlines (no trailing one)."""
    return hashlib.sha256("\n".join(sorted(ids)).encode()).hexdigest()


def file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fixture_ids(path: Path) -> list[str]:
    data = json.loads(path.read_text(encoding="utf-8"))
    return [str(entry["id"]) for entry in data.get("sessions", [])]


def seal(
    fixture: dict,
    *,
    dev_set: str,
    dev_set_sha256: str,
    overlap: int,
) -> dict:
    """Attach the ``role`` + ``sealed`` blocks to a holdout fixture (in place)."""
    ids = [entry["id"] for entry in fixture["sessions"]]
    sealed = {
        "frozen": True,
        "sha256": ids_sha256(ids),
        "dev_set": dev_set,
        "dev_set_sha256": dev_set_sha256,
        "overlap": overlap,
        "generated_by": "scripts/eval/sample_sessions.py",
        "note": HOLDOUT_NOTE,
    }
    fixture["role"] = "holdout"
    ordered = {
        "schema": fixture["schema"],
        "source": fixture["source"],
        "sampled_at": fixture["sampled_at"],
        "role": fixture["role"],
        "sealed": sealed,
        "selection": fixture["selection"],
        "sessions": fixture["sessions"],
    }
    return ordered


def verify_holdout(path: Path, dev_ids: set[str]) -> list[str]:
    """Check a sealed fixture: frozen flag, digest matches the id list, no dev overlap."""
    problems: list[str] = []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return [f"cannot read {path}: {exc}"]

    sealed = data.get("sealed") or {}
    if not sealed:
        problems.append("missing 'sealed' block")
    if sealed and sealed.get("frozen") is not True:
        problems.append("sealed.frozen is not true")

    ids = [str(entry.get("id")) for entry in data.get("sessions", [])]
    if not ids:
        problems.append("no sessions listed")
    if len(ids) != len(set(ids)):
        problems.append("duplicate session ids")
    digest = ids_sha256(ids)
    if sealed.get("sha256") != digest:
        problems.append(
            f"sealed.sha256 mismatch (expected {digest[:16]}…, file has {sealed.get('sha256')})"
        )

    overlap = sorted(dev_ids & set(ids))
    if overlap:
        problems.append(f"{len(overlap)} session id(s) also in the dev set: {overlap[:3]}")
    recorded = sealed.get("overlap")
    if recorded is not None and recorded != len(overlap):
        problems.append(f"sealed.overlap says {recorded} but the real overlap is {len(overlap)}")
    return problems


def _selftest_db(path: Path) -> None:
    """Build a tiny synthetic DB with the same schema the sampler reads."""
    conn = sqlite3.connect(path)
    try:
        conn.executescript(
            """
            create table session_v2 (
                id text primary key, parent_id text, agent text, model text,
                time_created integer
            );
            create table session_message (
                session_id text, seq integer, type text, data text
            );
            """
        )
        for index in range(40):
            sid = f"ses_selftest{index:02d}"
            parent = f"ses_selftest{index - 1:02d}" if index % 3 == 1 and index > 0 else None
            conn.execute(
                "insert into session_v2 (id, parent_id, agent, model, time_created)"
                " values (?, ?, 'build', ?, 1)",
                (sid, parent, json.dumps({"id": f"model-{index % 3}"})),
            )
            for seq in range(index + 1):
                kind = "user" if seq % 2 == 0 else "assistant"
                if kind == "user":
                    data = {"text": "hi"}
                else:
                    content = [
                        {"type": "text", "text": "ok"},
                        {"type": "tool", "name": "read", "state": {"input": {}, "content": ""}},
                        {"type": "reasoning", "text": "why"},
                    ][: 3 if index >= 20 else 1]
                    data = {
                        "content": content,
                        "tokens": {
                            "input": 10 + index,
                            "output": 5,
                            "reasoning": 2 if index >= 20 else 0,
                            "cache": {"read": 1},
                        },
                    }
                conn.execute(
                    "insert into session_message (session_id, seq, type, data) values (?, ?, ?, ?)",
                    (sid, seq, kind, json.dumps(data)),
                )
        conn.commit()
    finally:
        conn.close()


def selftest() -> int:
    """End-to-end checks with synthetic fixtures; no production DB needed."""
    failures: list[str] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        if ok:
            print(f"  PASS  {name}")
        else:
            print(f"  FAIL  {name}{': ' + detail if detail else ''}")
            failures.append(name)

    with tempfile.TemporaryDirectory(prefix="nini-eval-selftest-") as tmp:
        root = Path(tmp)
        db = root / "fake.db"
        _selftest_db(db)
        dev = root / "dev.json"
        hold = root / "holdout.json"

        def run(*argv: str) -> int:
            return main(["--db", str(db), *argv])

        print("selftest: generating fixtures")

        # 0. backward compatibility: a plain dev run carries no holdout blocks.
        assert run("--out", str(dev), "--per-stratum", "2") == 0
        dev_data = json.loads(dev.read_text(encoding="utf-8"))
        dev_ids = [entry["id"] for entry in dev_data["sessions"]]
        check(
            "plain run writes no 'sealed'/'role' block",
            "sealed" not in dev_data and "role" not in dev_data,
        )
        check("plain run still samples unique sessions", len(dev_ids) == len(set(dev_ids)))

        # 1. --exclude really filters the dev ids out of the holdout.
        assert (
            run(
                "--out",
                str(hold),
                "--exclude",
                str(dev),
                "--per-stratum",
                "2",
                "--assert-holdout-sealed",
            )
            == 0
        )
        hold_data = json.loads(hold.read_text(encoding="utf-8"))
        hold_ids = [entry["id"] for entry in hold_data["sessions"]]
        check("--exclude drops every dev id", not (set(hold_ids) & set(dev_ids)))
        check(
            "sealed block records overlap 0 and the dev digest",
            hold_data.get("sealed", {}).get("overlap") == 0
            and hold_data["sealed"]["dev_set_sha256"] == file_sha256(dev),
        )
        check(
            "sealed.sha256 matches the id list",
            hold_data["sealed"]["sha256"] == ids_sha256(hold_ids),
        )

        # 3. a holdout that overlaps the dev set must fail the assertion.
        overlapping = json.loads(json.dumps(hold_data))
        overlapping["sessions"].append(dict(dev_data["sessions"][0]))
        overlap_ids = [entry["id"] for entry in overlapping["sessions"]]
        overlapping["sealed"]["sha256"] = ids_sha256(overlap_ids)
        overlap_path = root / "overlap.json"
        overlap_path.write_text(json.dumps(overlapping, indent=2) + "\n", encoding="utf-8")
        code = run("--out", str(overlap_path), "--exclude", str(dev), "--assert-holdout-sealed")
        check("dev/holdout overlap is rejected", code != 0, f"exit {code}")

        # 4. a sealed file is never rewritten without --force.
        before = hold.read_bytes()
        code = run("--out", str(hold), "--exclude", str(dev), "--assert-holdout-sealed")
        check(
            "sealed file + no --force is not rewritten",
            code == 0 and hold.read_bytes() == before,
        )

        # 4b. verifying a sealed fixture must not need the live database.
        code = run(
            "--out",
            str(hold),
            "--exclude",
            str(dev),
            "--assert-holdout-sealed",
            "--db",
            str(root / "does-not-exist.db"),
        )
        check("seal verification works without a database", code == 0, f"exit {code}")

        # 5. tampering with one id breaks the digest check.
        tampered = json.loads(json.dumps(hold_data))
        tampered["sessions"][0]["id"] = "ses_tampered_id"
        tamper_path = root / "tampered.json"
        tamper_path.write_text(json.dumps(tampered, indent=2) + "\n", encoding="utf-8")
        code = run("--out", str(tamper_path), "--exclude", str(dev), "--assert-holdout-sealed")
        check("tampered id fails sha256 verification", code != 0, f"exit {code}")

        # 2. same seed twice yields the same id sequence; a new seed may differ.
        first = root / "det-a.json"
        second = root / "det-b.json"
        third = root / "det-c.json"
        run("--out", str(first), "--per-stratum", "2")
        run("--out", str(second), "--per-stratum", "2", "--seed", DEFAULT_SEED)
        run("--out", str(third), "--per-stratum", "2", "--seed", "another-seed")
        ids_a = fixture_ids(first)
        ids_b = fixture_ids(second)
        check("same seed is deterministic", ids_a == ids_b)
        check("--seed is honoured", ids_a != fixture_ids(third))

    if failures:
        print(f"selftest: {len(failures)} check(s) failed")
        return 1
    print("selftest: all checks passed")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--per-stratum", type=int, default=4)
    parser.add_argument(
        "--exclude",
        type=Path,
        action="append",
        default=[],
        help="fixture whose session ids must not appear again (repeatable)",
    )
    parser.add_argument("--seed", default=DEFAULT_SEED, help="deterministic sampling seed")
    parser.add_argument(
        "--assert-holdout-sealed",
        action="store_true",
        help="validate the seal, refuse to overwrite a sealed file unless --force",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="allow regenerating an already sealed holdout (tamper check still applies)",
    )
    parser.add_argument("--selftest", action="store_true", help="run the built-in checks and exit")
    args = parser.parse_args(argv)

    if args.selftest:
        return selftest()

    if args.assert_holdout_sealed and not args.exclude:
        parser.error("--assert-holdout-sealed requires at least one --exclude fixture")

    dev_ids: set[str] = set()
    for path in args.exclude:
        if not path.exists():
            parser.error(f"exclude fixture not found: {path}")
        dev_ids.update(fixture_ids(path))
    dev_set = str(args.exclude[0]) if args.exclude else ""
    dev_set_sha = file_sha256(args.exclude[0]) if args.exclude else ""

    # Seal verification deliberately runs before the DB check: checking a frozen
    # fixture must work on a machine without opencode.db.
    if args.assert_holdout_sealed and args.out.exists():
        problems = verify_holdout(args.out, dev_ids)
        if problems:
            print(f"holdout seal check failed for {args.out}:", file=sys.stderr)
            for problem in problems:
                print(f"  - {problem}", file=sys.stderr)
            return 1
        if not args.force:
            print(f"{args.out} is sealed and intact — refusing to rewrite (use --force to regen)")
            return 0

    if not args.db.exists():
        parser.error(f"database not found: {args.db}")

    # Excluded ids never enter the candidate pool, so the fresh draw cannot
    # overlap the dev set; the assertion below is a belt-and-braces check.
    fixture = build(
        args.db,
        args.per_stratum,
        seed=args.seed,
        excluded=frozenset(dev_ids) if dev_ids else frozenset(),
    )
    fixture_ids_now = [entry["id"] for entry in fixture["sessions"]]

    if args.exclude:
        overlap = dev_ids & set(fixture_ids_now)
        if overlap and args.assert_holdout_sealed:
            print(f"refusing to seal: {len(overlap)} id(s) overlap the dev set", file=sys.stderr)
            return 1
        fixture["selection"]["excluded_from"] = [str(path) for path in args.exclude]
        fixture = seal(
            fixture,
            dev_set=dev_set,
            dev_set_sha256=dev_set_sha,
            overlap=len(overlap),
        )
        expected = args.per_stratum * len(STRATA)
        if len(fixture_ids_now) < expected:
            print(
                f"warning: only {len(fixture_ids_now)} unique sessions for {expected} slots",
                file=sys.stderr,
            )

    if args.assert_holdout_sealed:
        problems: list[str] = []
        if not fixture.get("sealed"):
            problems.append("fresh fixture has no sealed block")
        else:
            if fixture["sealed"]["sha256"] != ids_sha256(fixture_ids_now):
                problems.append("fresh sealed.sha256 does not match its id list")
            if fixture["sealed"]["overlap"] != 0:
                problems.append(f"fresh overlap is {fixture['sealed']['overlap']}")
        if problems:
            print("fresh holdout failed its own seal check:", file=sys.stderr)
            for problem in problems:
                print(f"  - {problem}", file=sys.stderr)
            return 1

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(fixture, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    counts = Counter(s for entry in fixture["sessions"] for s in entry["picked_for"])
    print(f"wrote {args.out} ({len(fixture['sessions'])} unique sessions)")
    for stratum in STRATA:
        print(f"  {stratum:16s} {counts[stratum]}")
    if fixture.get("sealed"):
        print(f"  sealed.sha256 {fixture['sealed']['sha256']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
