#!/usr/bin/env python3
"""End-to-end proof for ``POST /api/import/opencode`` against the real database.

Runs the actual service (``nini_core`` runtime + sqlite) in-process, points the
importer at the developer's **real** ``~/.local/share/opencode/opencode.db``
(read-only) and asserts:

1. ``dry_run`` counts are consistent with the live database (the database is
   being written by a running opencode, so the reference is the count before and
   after the scan — the scan must fall inside that envelope);
2. importing 20 sessions into a throw-away ``NINI_HOME`` creates exactly the
   expected rows, and a second identical import creates **0** new rows while
   updating all 20 sessions;
3. three sampled messages have the same text/part order/state as the source
   JSON;
4. a full import (all sessions) finishes and prints its real elapsed time.

Exit code 0 means every assertion held. Nothing under ``~/.nini`` or the
opencode database is written; the throw-away homes are deleted unless
``--keep`` is passed.
"""

from __future__ import annotations

import argparse
import json
import shutil
import sqlite3
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from nini_core.api import SqliteRuntime
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.importers.opencode import opencode_config_path, opencode_db_path

SAMPLE_SESSIONS = 20
FULL_IMPORT_BUDGET_MS = 60_000
KEPT = ("user", "assistant", "system", "shell")

failures: list[str] = []


def check(condition: bool, message: str) -> None:
    status = "ok  " if condition else "FAIL"
    print(f"[{status}] {message}")
    if not condition:
        failures.append(message)


def connect_readonly(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only=ON")
    return conn


def db_counts(path: Path) -> dict[str, int]:
    conn = connect_readonly(path)
    try:
        sessions = conn.execute("SELECT COUNT(*) FROM session_v2").fetchone()[0]
        messages = conn.execute("SELECT COUNT(*) FROM session_message").fetchone()[0]
    finally:
        conn.close()
    return {"sessions": int(sessions), "messages": int(messages)}


def mapped_count(path: Path, session_ids: list[str]) -> int:
    conn = connect_readonly(path)
    try:
        marks = ",".join("?" for _ in session_ids)
        row = conn.execute(
            f"SELECT COUNT(*) FROM session_message WHERE session_id IN ({marks})"
            " AND type IN ('user','assistant','system','shell') AND json_valid(data)",
            tuple(session_ids),
        ).fetchone()
        return int(row[0])
    finally:
        conn.close()


def iso_from_ms(value: int) -> str:
    from datetime import UTC, datetime

    return datetime.fromtimestamp(value / 1000.0, UTC).isoformat()


def make_app(home: Path, workspace: Path, opencode_db: Path):
    import os

    os.environ["NINI_OPENCODE_DB"] = str(opencode_db)
    os.environ["NINI_OPENCODE_CONFIG"] = str(opencode_config_path())
    os.environ["NINI_MCP_CONFIG"] = str(home / "mcp.json")
    runtime = SqliteRuntime(db_path=home / "nini.db", workspace=workspace)
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off"),
        runtime=runtime,
    )
    client = TestClient(app)
    client.__enter__()
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return app, client


def import_request(client: TestClient, **body: Any) -> dict[str, Any]:
    response = client.post("/api/import/opencode", json=body)
    if response.status_code >= 400:
        raise SystemExit(f"import failed: {response.status_code} {response.text}")
    return response.json()


def pick_sessions(scan: dict[str, Any], limit: int) -> list[dict[str, Any]]:
    """A small, stable sample: non-empty sessions with the fewest messages."""
    rows = [row for row in scan["sessions"] if 1 <= int(row.get("message_count") or 0) <= 200]
    rows.sort(key=lambda row: (int(row["message_count"]), row["id"]))
    return rows[:limit]


def pick_samples(db_path: Path, session_ids: list[str]) -> list[dict[str, Any]]:
    """One user, one rich assistant (tool + text) and one system/shell message."""
    conn = connect_readonly(db_path)
    marks = ",".join("?" for _ in session_ids)
    try:

        def first(sql: str) -> dict[str, Any] | None:
            row = conn.execute(sql, tuple(session_ids)).fetchone()
            return dict(row) if row else None

        user = first(
            "SELECT id, session_id, type, seq, time_created, data FROM session_message"
            f" WHERE session_id IN ({marks}) AND type='user' AND json_valid(data)"
            " AND COALESCE(json_array_length(json_extract(data,'$.files')),0)=0"
            " ORDER BY seq LIMIT 1"
        )
        assistant = first(
            "SELECT id, session_id, type, seq, time_created, data FROM session_message"
            f" WHERE session_id IN ({marks}) AND type='assistant' AND json_valid(data)"
            ' AND data LIKE \'%"type":"tool"%\' AND data LIKE \'%"type":"text"%\''
            " ORDER BY seq LIMIT 1"
        )
        system = first(
            "SELECT id, session_id, type, seq, time_created, data FROM session_message"
            f" WHERE session_id IN ({marks}) AND type IN ('system','shell') AND json_valid(data)"
            " ORDER BY seq LIMIT 1"
        )
    finally:
        conn.close()
    return [row for row in (user, assistant, system) if row]


def expected_parts(row: dict[str, Any]) -> list[tuple[str, str | None]]:
    """Independent restatement of the mapping, straight from the source JSON."""
    data = json.loads(row["data"])
    msg_type = row["type"]
    if msg_type == "user":
        parts: list[tuple[str, str | None]] = []
        if isinstance(data.get("text"), str):
            parts.append(("text", data["text"]))
        for _item in data.get("files") or []:
            parts.append(("file", None))
        return parts
    if msg_type == "assistant":
        parts = []
        for block in data.get("content") or []:
            kind = block.get("type")
            if kind == "text":
                parts.append(("text", block.get("text")))
            elif kind == "reasoning":
                parts.append(("reasoning", block.get("text")))
            elif kind == "tool":
                parts.append(("tool", None))
        return parts
    if msg_type == "system":
        return [("text", data.get("text"))]
    if msg_type == "shell":
        return [("tool", None)]
    raise AssertionError(f"unexpected type {msg_type}")


def stored_message(
    nini_db: Path, oc_message_id: str
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    conn = sqlite3.connect(nini_db)
    conn.row_factory = sqlite3.Row
    try:
        message = conn.execute(
            "SELECT * FROM messages WHERE id=?", (f"oc_{oc_message_id}",)
        ).fetchone()
        parts = conn.execute(
            "SELECT * FROM parts WHERE message_id=? ORDER BY idx", (f"oc_{oc_message_id}",)
        ).fetchall()
    finally:
        conn.close()
    return (dict(message) if message else {}, [dict(part) for part in parts])


def count_rows(nini_db: Path, source: str = "opencode") -> dict[str, int]:
    conn = sqlite3.connect(nini_db)
    try:
        sessions = conn.execute(
            "SELECT COUNT(*) FROM sessions WHERE source=?", (source,)
        ).fetchone()[0]
        messages = conn.execute(
            "SELECT COUNT(*) FROM messages WHERE source=?", (source,)
        ).fetchone()[0]
        parts = conn.execute("SELECT COUNT(*) FROM parts WHERE source=?", (source,)).fetchone()[0]
    finally:
        conn.close()
    return {"sessions": sessions, "messages": messages, "parts": parts}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--limit", type=int, default=SAMPLE_SESSIONS)
    parser.add_argument("--no-full", action="store_true", help="skip the full import")
    parser.add_argument("--keep", action="store_true", help="keep the temp homes")
    args = parser.parse_args()

    db_path = opencode_db_path()
    if not db_path.exists():
        raise SystemExit(f"opencode database not found: {db_path}")
    size_mb = db_path.stat().st_size / (1024 * 1024)
    print(f"source: {db_path} ({size_mb:.0f} MB)")
    print(f"nini:   {Path(__file__).resolve().parents[1]}")

    started = time.perf_counter()
    before = db_counts(db_path)
    print(f"live db before scan: {before}")

    tmp = Path(tempfile.mkdtemp(prefix="nini-e2e-import-"))
    workspace = tmp / "ws"
    workspace.mkdir()
    home = tmp / "home"
    app, client = make_app(home, workspace, db_path)
    full_tmp: Path | None = None
    try:
        info = client.get("/api/info").json()
        check(info["importing"] is False, "GET /api/info reports importing=false before any run")
        check("import.opencode" in info["capabilities"], "capability import.opencode advertised")

        # ---------------------------------------------------------- dry run
        scan_started = time.perf_counter()
        scan = import_request(client, dry_run=True, include_config=True)
        scan_ms = (time.perf_counter() - scan_started) * 1000
        after_scan = db_counts(db_path)
        print(f"live db after scan:  {after_scan}")
        print(
            f"dry run: sessions={scan['sessions_scanned']} messages={scan['messages_scanned']} "
            f"mapped={scan['messages_imported']} skipped={scan['messages_skipped']} "
            f"parts={scan['parts_imported']} elapsed={scan_ms:.0f} ms"
        )
        print(f"dry run config: {scan['config']}")
        check(
            before["sessions"] <= scan["sessions_scanned"] <= after_scan["sessions"],
            f"dry-run sessions ({scan['sessions_scanned']}) match live db envelope "
            f"[{before['sessions']}, {after_scan['sessions']}]",
        )
        check(
            before["messages"] <= scan["messages_scanned"] <= after_scan["messages"],
            f"dry-run messages ({scan['messages_scanned']}) match live db envelope "
            f"[{before['messages']}, {after_scan['messages']}]",
        )
        check(
            len(scan["sessions"]) == scan["sessions_scanned"],
            "dry-run sessions[] lists every scanned session",
        )
        first = scan["sessions"][0]
        check(
            {"id", "title", "directory", "created_at", "message_count", "imported"} <= set(first),
            "dry-run session rows carry the desktop fields "
            "(id/title/directory/created_at/message_count/imported)",
        )

        # ------------------------------------------------------- 20 sessions
        chosen = pick_sessions(scan, args.limit)
        check(len(chosen) == args.limit, f"picked {len(chosen)} sessions for the sample import")
        ids = [row["id"] for row in chosen]
        expected_messages = mapped_count(db_path, ids)
        print(f"sample sessions: {len(ids)} (expected mapped messages: {expected_messages})")

        run_started = time.perf_counter()
        report = import_request(client, session_ids=ids, include_config=False)
        run_ms = (time.perf_counter() - run_started) * 1000
        print(
            f"sample import: sessions +{report['sessions_imported']} "
            f"~{report['sessions_updated']} messages +{report['messages_imported']} "
            f"parts +{report['parts_imported']} elapsed={run_ms:.0f} ms "
            f"(reported {report['elapsed_ms']} ms)"
        )
        check(report["sessions_imported"] == args.limit, "sample import created every session")
        check(report["sessions_updated"] == 0, "sample import updated nothing on a fresh home")
        check(
            report["messages_imported"] == expected_messages,
            f"sample import messages == expected mapped count ({expected_messages})",
        )
        rows = count_rows(home / "nini.db")
        print(f"sample db rows: {rows}")
        check(rows["sessions"] == args.limit, "nini db holds exactly the imported sessions")
        check(
            rows["messages"] == report["messages_imported"],
            "nini db message rows == report.messages_imported",
        )
        check(
            rows["parts"] == report["parts_imported"],
            "nini db part rows == report.parts_imported",
        )

        # ------------------------------------------------------ re-import
        again = import_request(client, session_ids=ids, include_config=False)
        print(
            f"re-import: sessions +{again['sessions_imported']} "
            f"~{again['sessions_updated']} messages +{again['messages_imported']} "
            f"parts +{again['parts_imported']} read={again['messages_read']}"
        )
        check(again["sessions_imported"] == 0, "re-import creates 0 new sessions")
        check(
            again["sessions_updated"] == args.limit,
            f"re-import updates all {args.limit} sessions",
        )
        check(again["messages_imported"] == 0, "re-import creates 0 new messages")
        check(again["parts_imported"] == 0, "re-import creates 0 new parts")
        check(again["messages_read"] == 0, "re-import reads 0 rows (cursor holds)")
        check(count_rows(home / "nini.db") == rows, "re-import leaves every row count unchanged")

        status = client.get("/api/import/opencode/status").json()
        print(f"status: {status}")
        check(
            status["counts"] == {"sessions": args.limit, "messages": report["messages_imported"]},
            "status counts match the database",
        )
        check(status["last_run_at"] is not None, "status reports last_run_at")

        # -------------------------------------------------------- sampling
        samples = pick_samples(db_path, ids)
        check(len(samples) == 3, "found a user + assistant + system/shell message to sample")
        for row in samples:
            message, parts = stored_message(home / "nini.db", row["id"])
            expected = expected_parts(row)
            actual = [
                (
                    part["type"],
                    None if part["type"] == "tool" else part["text"],
                )
                for part in parts
            ]
            label = f"{row['type']} {row['id']}"
            check(bool(message), f"{label}: message exists in nini db")
            check(
                [item[0] for item in actual] == [item[0] for item in expected],
                f"{label}: part order/types match source ({[i[0] for i in expected]})",
            )
            check(
                [item[1] for item in actual] == [item[1] for item in expected],
                f"{label}: text parts match source byte-for-byte",
            )
            expected_role = {
                "user": "user",
                "assistant": "assistant",
                "system": "system",
                "shell": "system",
            }[row["type"]]
            check(message.get("role") == expected_role, f"{label}: role maps to {expected_role}")
            check(
                message.get("created_at") == iso_from_ms(row["time_created"]),
                f"{label}: created_at matches time_created",
            )
            if row["type"] == "shell":
                state = json.loads(parts[0]["data"])["state"]
                source = json.loads(row["data"])
                check(
                    state["exit"] == source["exit"] and state["status"] == source["status"],
                    f"{label}: shell state copied",
                )
            if row["type"] == "assistant":
                source = json.loads(row["data"])
                tool_blocks = [b for b in source["content"] if b.get("type") == "tool"]
                if tool_blocks:
                    tool_part = next(part for part in parts if part["type"] == "tool")
                    stored = json.loads(tool_part["data"])
                    check(
                        stored["tool"]["name"] == tool_blocks[0]["name"],
                        f"{label}: tool name copied",
                    )
                    check(
                        stored["state"] == tool_blocks[0]["state"],
                        f"{label}: tool state copied verbatim",
                    )

        # ----------------------------------------------------- full import
        if not args.no_full:
            full_tmp = Path(tempfile.mkdtemp(prefix="nini-e2e-import-full-"))
            full_ws = full_tmp / "ws"
            full_ws.mkdir()
            full_home = full_tmp / "home"
            _app2, client2 = make_app(full_home, full_ws, db_path)
            try:
                full_started = time.perf_counter()
                full = import_request(client2, include_config=False)
                full_ms = (time.perf_counter() - full_started) * 1000
                size = (full_home / "nini.db").stat().st_size / (1024 * 1024)
                print(
                    f"FULL import: sessions +{full['sessions_imported']} "
                    f"messages +{full['messages_imported']} parts +{full['parts_imported']} "
                    f"in {full_ms:.0f} ms (reported {full['elapsed_ms']} ms), "
                    f"nini.db={size:.0f} MB"
                )
                print(
                    f"FULL scan: scanned={full['sessions_scanned']} sessions / "
                    f"{full['messages_scanned']} messages, "
                    f"skipped={full['messages_skipped']} {full['skipped_types']}"
                )
                check(
                    full["sessions_imported"] == full["sessions_scanned"],
                    "full import created every scanned session",
                )
                # The source database is live (a running opencode keeps appending),
                # so compare against what was actually read, not the scan snapshot.
                check(
                    full["messages_imported"] + sum(full["skipped_types"].values())
                    == full["messages_read"],
                    "full import: imported + skipped == messages actually read",
                )
                check(
                    full["messages_read"] >= full["messages_scanned"] - 5,
                    "full import read every message the scan counted (±live writes)",
                )
                check(
                    sum(full["skipped_types"].values()) == full["messages_skipped"]
                    or abs(sum(full["skipped_types"].values()) - full["messages_skipped"]) <= 5,
                    "full import: skipped type counters match the scan (±live writes)",
                )
                full_rows = count_rows(full_home / "nini.db")
                check(
                    full_rows["messages"] == full["messages_imported"]
                    and full_rows["parts"] == full["parts_imported"],
                    "full import row counts match the report",
                )
                check(
                    full_ms < FULL_IMPORT_BUDGET_MS,
                    f"full import under {FULL_IMPORT_BUDGET_MS / 1000:.0f}s ({full_ms:.0f} ms)",
                )
            finally:
                shutil.rmtree(full_tmp, ignore_errors=True)
                full_tmp = None
    finally:
        client.__exit__(None, None, None)
        if not args.keep:
            shutil.rmtree(tmp, ignore_errors=True)
            if full_tmp is not None:
                shutil.rmtree(full_tmp, ignore_errors=True)
        else:
            print(f"kept: {tmp}")
        print(f"total wall time: {time.perf_counter() - started:.1f}s")

    if failures:
        print(f"\n{len(failures)} check(s) FAILED:")
        for item in failures:
            print(f"  - {item}")
        return 1
    print("\nall import checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
