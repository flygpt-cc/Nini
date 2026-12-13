"""Offline v5 merge: dedupe, event renumbering, uploads, backups, safety.

Every database here lives in ``tmp_path``. The tests never touch ``~/.nini`` and
never start a daemon; a fake ``service.pid``/lock is how the "refuse while
running" path is exercised.
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import time
from pathlib import Path

import pytest
from nini_core.migrate import (
    AlreadyMigrated,
    DaemonRunning,
    Source,
    apply,
    db_stats,
    discover_sources,
    ensure_v5,
    plan,
    repo_root,
    scan_uploads,
)
from nini_core.store import MIGRATIONS, SCHEMA_VERSION, SqliteStore

pytestmark = pytest.mark.asyncio

NOW = "2026-12-03T12:00:00Z"
STAMP = "20261203T120000Z"


# ---------------------------------------------------------------------------
# fixtures
# ---------------------------------------------------------------------------


def create_db(
    path: Path,
    *,
    version: int = 4,
    sessions: tuple[dict, ...] = (),
    messages: tuple[dict, ...] = (),
    parts: tuple[dict, ...] = (),
    events: tuple[dict, ...] = (),
    permissions: tuple[dict, ...] = (),
    prompt_keys: tuple[dict, ...] = (),
) -> Path:
    """A real nini database at ``version`` (1..7), filled with the given rows."""
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    try:
        for current in range(1, version + 1):
            for statement in MIGRATIONS[current]:
                conn.execute(statement)
        conn.execute(f"PRAGMA user_version={version}")
        for row in sessions:
            _insert(conn, "sessions", row)
        for row in messages:
            _insert(conn, "messages", row)
        for row in parts:
            _insert(conn, "parts", row)
        for row in events:
            _insert(conn, "events", row)
        for row in permissions:
            _insert(conn, "permissions", row)
        for row in prompt_keys:
            _insert(conn, "prompt_keys", row)
        conn.commit()
    finally:
        conn.close()
    return path


def _insert(conn: sqlite3.Connection, table: str, row: dict) -> None:
    columns = ", ".join(row)
    placeholders = ", ".join("?" * len(row))
    conn.execute(
        f"INSERT OR REPLACE INTO {table}({columns}) VALUES({placeholders})", list(row.values())
    )


def session(session_id: str, *, updated: str, cwd: str | None = "/tmp/ws", **extra) -> dict:
    row = {
        "id": session_id,
        "title": f"session {session_id}",
        "cwd": cwd,
        "model": "echo",
        "status": "idle",
        "created_at": "2026-01-01T00:00:00+00:00",
        "updated_at": updated,
    }
    row.update(extra)
    return row


def message(message_id: str, session_id: str, content: str, *, created: str) -> dict:
    return {
        "id": message_id,
        "session": session_id,
        "role": "user",
        "content": content,
        "data": "{}",
        "created_at": created,
    }


def part(part_id: str, message_id: str, session_id: str, text: str, *, idx: int = 0) -> dict:
    return {
        "id": part_id,
        "message_id": message_id,
        "session": session_id,
        "idx": idx,
        "type": "text",
        "text": text,
        "data": "{}",
        "created_at": "2026-01-01T00:00:01+00:00",
    }


def event(seq: int, session_id: str | None, *, type_: str, ts: str, data: str = "{}") -> dict:
    return {"seq": seq, "v": 1, "type": type_, "session": session_id, "data": data, "ts": ts}


def make_source(
    tmp_path: Path, name: str, *, version: int = 4, project_path: str | None = None, **rows
) -> Source:
    home = tmp_path / name
    db = create_db(home / "nini.db", version=version, **rows)
    return Source(name=name, db=db, home=home, project_path=project_path)


def read_rows(db: Path, sql: str, args: tuple = ()) -> list[tuple]:
    conn = sqlite3.connect(f"{db.as_uri()}?mode=ro", uri=True)
    try:
        return conn.execute(sql, args).fetchall()
    finally:
        conn.close()


def writable(db: Path) -> sqlite3.Connection:
    return sqlite3.connect(db)


# ---------------------------------------------------------------------------
# schema versions
# ---------------------------------------------------------------------------


async def test_v3_database_upgrades_to_v5_in_place(tmp_path: Path) -> None:
    db = create_db(
        tmp_path / "old.db",
        version=3,
        sessions=(session("ses_old", updated="2026-01-01T00:00:00+00:00"),),
        messages=(message("msg_old", "ses_old", "hi", created="2026-01-01T00:00:01+00:00"),),
    )
    store = SqliteStore(db)
    await store.open()
    try:
        assert SCHEMA_VERSION >= 5
        assert await store.schema_version() == SCHEMA_VERSION
        row = await store.get_session("ses_old")
        assert row is not None and row["project_id"] is None
    finally:
        await store.close()
    tables = {
        name for (name,) in read_rows(db, "SELECT name FROM sqlite_master WHERE type='table'")
    }
    assert "projects" in tables
    columns = {row[1] for row in read_rows(db, "PRAGMA table_info(sessions)")}
    assert {"project_id", "path", "pinned_at", "agent"} <= columns
    indexes = {row[1] for row in read_rows(db, "PRAGMA index_list(sessions)")}
    assert "idx_sessions_project_updated" in indexes


async def test_v4_database_upgrades_and_keeps_rows(tmp_path: Path) -> None:
    db = create_db(
        tmp_path / "v4.db",
        version=4,
        sessions=(session("ses_v4", updated="2026-02-01T00:00:00+00:00", pinned_at=None),),
    )
    conn = writable(db)
    try:
        assert ensure_v5(conn) == SCHEMA_VERSION
        assert ensure_v5(conn) == SCHEMA_VERSION  # idempotent
        count = conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
    finally:
        conn.close()
    assert count == 1


async def test_existing_projects_table_is_not_recreated(tmp_path: Path) -> None:
    db = create_db(tmp_path / "half.db", version=4)
    conn = writable(db)
    try:
        conn.execute(
            "CREATE TABLE projects(id TEXT PRIMARY KEY, path TEXT UNIQUE, name TEXT NOT NULL"
            " DEFAULT '', git_common_dir TEXT, remote TEXT, created_at TEXT NOT NULL,"
            " last_used TEXT)"
        )
        conn.execute("ALTER TABLE sessions ADD COLUMN project_id TEXT")
        conn.commit()
        ensure_v5(conn)
        columns = {row[1] for row in conn.execute("PRAGMA table_info(sessions)")}
    finally:
        conn.close()
    assert {"project_id", "path"} <= columns


# ---------------------------------------------------------------------------
# schema v7: parts(session, type) index for the subagent rollup
# ---------------------------------------------------------------------------


def _subagent_fixture(children: int = 50, parts_per_child: int = 100) -> tuple[tuple, tuple]:
    """A parent plus `children` subagents, `parts_per_child` parts each.

    Every other part is a tool part so the rollup has real work to skip over,
    and the total (5k by default) is large enough that a plan over `parts`
    without the composite index is measurably slower.
    """
    sessions: list[dict] = [
        session("ses_p", updated="2026-03-01T00:00:00+00:00"),
    ]
    parts: list[dict] = []
    for cid in range(children):
        sessions.append(
            session(
                f"ses_c{cid}",
                updated=f"2026-03-01T00:00:{cid % 60:02d}+00:00",
                parent_id="ses_p",
                kind="subagent",
            )
        )
        for index in range(parts_per_child):
            parts.append(
                {
                    "id": f"prt_{cid}_{index}",
                    "message_id": f"msg_{cid}",
                    "session": f"ses_c{cid}",
                    "idx": index,
                    "type": "tool" if index % 2 else "text",
                    "text": "x",
                    "data": "{}",
                    "created_at": "2026-03-01T00:00:01+00:00",
                }
            )
    return tuple(sessions), tuple(parts)


async def test_v6_database_upgrades_to_v7_adding_parts_index(tmp_path: Path) -> None:
    """v6→v7 is additive: the index appears, no row changes, reopen is a no-op."""
    sessions, parts = _subagent_fixture()
    db = create_db(tmp_path / "v6.db", version=6, sessions=sessions, parts=parts)
    before_parts = read_rows(db, "SELECT COUNT(*) FROM parts")[0][0]
    before_sessions = read_rows(db, "SELECT COUNT(*) FROM sessions")[0][0]
    assert read_rows(db, "PRAGMA user_version")[0][0] == 6

    store = SqliteStore(db)
    await store.open()
    try:
        assert SCHEMA_VERSION >= 7
        assert await store.schema_version() == SCHEMA_VERSION
        cursor = await store.db.execute("PRAGMA index_list(parts)")
        named = [row[1] for row in await cursor.fetchall() if row[1] == "idx_parts_session_type"]
        assert named == ["idx_parts_session_type"]  # exists exactly once
    finally:
        await store.close()

    assert read_rows(db, "SELECT COUNT(*) FROM parts")[0][0] == before_parts
    assert read_rows(db, "SELECT COUNT(*) FROM sessions")[0][0] == before_sessions
    assert read_rows(db, "PRAGMA user_version")[0][0] == SCHEMA_VERSION

    # Second open of an already-current file neither re-stamps nor duplicates the index.
    again = SqliteStore(db)
    await again.open()
    try:
        assert await again.schema_version() == SCHEMA_VERSION
        cursor = await again.db.execute("PRAGMA index_list(parts)")
        names = [row[1] for row in await cursor.fetchall()]
        assert names.count("idx_parts_session_type") == 1
    finally:
        await again.close()


async def test_v10_database_upgrades_to_v11_adding_questions_table(tmp_path: Path) -> None:
    """v10→v11 is additive: the decision-card table appears, rows are untouched."""
    db = create_db(
        tmp_path / "v10.db",
        version=10,
        sessions=(session("ses_old", updated="2026-01-01T00:00:00+00:00"),),
    )
    before = read_rows(db, "SELECT COUNT(*) FROM sessions")[0][0]
    assert read_rows(db, "PRAGMA user_version")[0][0] == 10

    store = SqliteStore(db)
    await store.open()
    try:
        tables = {
            name for (name,) in read_rows(db, "SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert "questions" in tables
        assert await store.list_questions() == []
        assert read_rows(db, "SELECT COUNT(*) FROM sessions")[0][0] == before
        assert await store.schema_version() == SCHEMA_VERSION
    finally:
        await store.close()


async def test_tool_count_query_uses_parts_session_type_index(tmp_path: Path) -> None:
    """The subagent tool rollup is an index seek, not `SCAN parts`."""
    sessions, parts = _subagent_fixture()
    db = create_db(tmp_path / "plan.db", version=6, sessions=sessions, parts=parts)
    store = SqliteStore(db)
    await store.open()
    try:
        child_ids = [f"ses_c{cid}" for cid in range(50)]
        marks = ",".join("?" for _ in child_ids)
        # Same SQL shape as `SqliteStore.subagent_summaries`.
        cursor = await store.db.execute(
            f"EXPLAIN QUERY PLAN SELECT session, COUNT(*) AS n FROM parts"
            f" WHERE type='tool' AND session IN ({marks}) GROUP BY session",
            child_ids,
        )
        rows = await cursor.fetchall()
        plan = " | ".join(str(row["detail"]) for row in rows)
        assert "idx_parts_session_type" in plan, plan
        assert "SCAN parts" not in plan, plan

        # The message-usage rollup keeps riding `idx_messages_session`.
        cursor = await store.db.execute(
            f"EXPLAIN QUERY PLAN SELECT session, COUNT(*) FROM messages"
            f" WHERE session IN ({marks}) GROUP BY session",
            child_ids,
        )
        message_plan = " | ".join(str(row["detail"]) for row in await cursor.fetchall())
        assert "idx_messages_session" in message_plan, message_plan

        # Loose wall-clock bound (CI jitter): a full scan on 5k parts is still
        # fast, so this only catches a pathological regression, while the plan
        # assertion above pins the index usage.
        started = time.perf_counter()
        summaries = await store.subagent_summaries(["ses_p"])
        elapsed_ms = (time.perf_counter() - started) * 1000
        assert summaries["ses_p"]["total"] == 50
        assert summaries["ses_p"]["descendants"] == 50
        # 100 parts per child, every second one a tool part.
        assert all(child["tool_calls"] == 50 for child in summaries["ses_p"]["children"])
        assert elapsed_ms < 250, f"subagent_summaries took {elapsed_ms:.1f}ms on 5k parts"
    finally:
        await store.close()


async def test_required_index_is_rebuilt_when_missing(tmp_path: Path) -> None:
    """A v7 file missing the index (hand-dropped) gets it back on open."""
    db = create_db(tmp_path / "dropped.db", version=7, sessions=(session("ses_x", updated=NOW),))
    conn = writable(db)
    try:
        conn.execute("DROP INDEX idx_parts_session_type")
        conn.commit()
        assert "idx_parts_session_type" not in {
            row[1] for row in conn.execute("PRAGMA index_list(parts)")
        }
    finally:
        conn.close()
    store = SqliteStore(db)
    await store.open()
    try:
        cursor = await store.db.execute("PRAGMA index_list(parts)")
        assert "idx_parts_session_type" in {row[1] for row in await cursor.fetchall()}
    finally:
        await store.close()


# ---------------------------------------------------------------------------
# dedupe
# ---------------------------------------------------------------------------


async def test_duplicate_session_keeps_newest_whole_record(tmp_path: Path) -> None:
    old = make_source(
        tmp_path,
        "old",
        sessions=(session("ses_dup", updated="2026-01-01T00:00:00+00:00"),),
        messages=(message("msg_old", "ses_dup", "old", created="2026-01-01T00:00:01+00:00"),),
        parts=(part("p_old", "msg_old", "ses_dup", "old part"),),
        events=(event(1, "ses_dup", type_="message.created", ts="2026-01-01T00:00:01+00:00"),),
    )
    new = make_source(
        tmp_path,
        "new",
        sessions=(
            session(
                "ses_dup",
                updated="2026-02-01T00:00:00+00:00",
                title="new title",
            ),
        ),
        messages=(message("msg_new", "ses_dup", "new", created="2026-02-01T00:00:01+00:00"),),
        parts=(part("p_new", "msg_new", "ses_dup", "new part"),),
        events=(event(1, "ses_dup", type_="message.created", ts="2026-02-01T00:00:01+00:00"),),
    )
    target = tmp_path / "merged" / "nini.db"
    apply(target, [old, new], now=NOW)

    rows = read_rows(target, "SELECT id, title, updated_at FROM sessions")
    assert rows == [("ses_dup", "new title", "2026-02-01T00:00:00+00:00")]
    assert read_rows(target, "SELECT id, content FROM messages") == [("msg_new", "new")]
    assert read_rows(target, "SELECT id, text FROM parts") == [("p_new", "new part")]
    assert [row[2] for row in read_rows(target, "SELECT type, session, data FROM events")] == ["{}"]
    assert dict(db_stats(target))["sessions"] == 1


async def test_plan_reports_duplicates_without_writing(tmp_path: Path) -> None:
    first = make_source(
        tmp_path,
        "first",
        sessions=(
            session("ses_shared", updated="2026-01-01T00:00:00+00:00"),
            session("ses_first", updated="2026-01-02T00:00:00+00:00"),
        ),
        messages=(message("m1", "ses_shared", "one", created="2026-01-01T00:00:01+00:00"),),
    )
    second = make_source(
        tmp_path,
        "second",
        sessions=(
            session("ses_shared", updated="2026-03-01T00:00:00+00:00"),
            session("ses_second", updated="2026-01-03T00:00:00+00:00"),
        ),
    )
    target = tmp_path / "target" / "nini.db"

    report = plan(target, [first, second], now=NOW)

    assert not target.exists()  # read-only: no target file, no directories
    assert not (tmp_path / "target").exists()
    assert report["unique_sessions"] == 3
    assert report["duplicates"]["total"] == 1
    assert report["duplicates"]["cross_source"] == 1
    assert report["duplicates"]["dropped_rows"] == 1
    assert report["per_source"]["first"]["duplicate_ids"]["vs_other_sources"] == 1
    assert report["per_source"]["second"]["wins"] == 2  # ses_shared + ses_second
    assert report["import_counts"]["sessions"] == 3
    item = report["duplicates"]["items"][0]
    assert item["id"] == "ses_shared"
    assert item["kept"] == "second"
    assert report["events"]["to_import"] == 0


async def test_plan_does_not_mutate_sources(tmp_path: Path) -> None:
    source = make_source(
        tmp_path,
        "src",
        sessions=(session("ses_1", updated="2026-01-01T00:00:00+00:00"),),
        events=(event(1, "ses_1", type_="session.created", ts="2026-01-01T00:00:00+00:00"),),
    )
    before = {path: path.stat().st_mtime_ns for path in source.home.rglob("*") if path.is_file()}
    plan(tmp_path / "target" / "nini.db", [source], now=NOW)
    after = {path: path.stat().st_mtime_ns for path in source.home.rglob("*") if path.is_file()}
    assert before == after


# ---------------------------------------------------------------------------
# events
# ---------------------------------------------------------------------------


async def test_events_are_renumbered_monotonically_and_keep_order(tmp_path: Path) -> None:
    source = make_source(
        tmp_path,
        "src",
        sessions=(session("ses_e", updated="2026-01-01T00:00:00+00:00"),),
        events=(
            event(10, "ses_e", type_="first", ts="2026-01-01T00:00:01+00:00"),
            event(20, "ses_e", type_="second", ts="2026-01-01T00:00:02+00:00"),
            event(30, "ses_e", type_="third", ts="2026-01-01T00:00:03+00:00"),
        ),
    )
    target = create_db(
        tmp_path / "target" / "nini.db",
        version=5,
        events=(event(1, None, type_="server.hello", ts="2025-12-01T00:00:00+00:00"),),
    )
    apply(target, [source], now=NOW)

    rows = read_rows(target, "SELECT seq, type, session FROM events ORDER BY seq")
    assert [row[0] for row in rows] == [1, 2, 3, 4]
    assert [row[1] for row in rows] == ["server.hello", "first", "second", "third"]
    assert rows[1][2] == "ses_e"
    # replay: `events_since` sees the session's order unchanged
    session_rows = read_rows(
        target, "SELECT seq, type FROM events WHERE session='ses_e' ORDER BY seq"
    )
    assert [row[1] for row in session_rows] == ["first", "second", "third"]


async def test_events_from_several_sources_never_collide(tmp_path: Path) -> None:
    alpha = make_source(
        tmp_path,
        "alpha",
        sessions=(session("ses_a", updated="2026-01-01T00:00:00+00:00"),),
        events=(event(1, "ses_a", type_="a1", ts="2026-01-01T00:00:01+00:00"),),
    )
    beta = make_source(
        tmp_path,
        "beta",
        sessions=(session("ses_b", updated="2026-01-01T00:00:00+00:00"),),
        events=(
            event(1, "ses_b", type_="b1", ts="2026-01-01T00:00:02+00:00"),
            event(2, "ses_b", type_="b2", ts="2026-01-01T00:00:03+00:00"),
        ),
    )
    target = tmp_path / "merged" / "nini.db"
    apply(target, [alpha, beta], now=NOW)
    rows = read_rows(target, "SELECT seq, type FROM events ORDER BY seq")
    assert [row[0] for row in rows] == [1, 2, 3]
    assert [row[1] for row in rows] == ["a1", "b1", "b2"]


async def test_unscoped_events_are_reported_and_skipped(tmp_path: Path) -> None:
    source = make_source(
        tmp_path,
        "src",
        sessions=(session("ses_x", updated="2026-01-01T00:00:00+00:00"),),
        events=(
            event(1, None, type_="workspace.changed", ts="2026-01-01T00:00:00+00:00"),
            event(2, "ses_x", type_="session.created", ts="2026-01-01T00:00:01+00:00"),
        ),
    )
    report = plan(tmp_path / "merged" / "nini.db", [source], now=NOW)
    assert report["events"]["to_import"] == 1
    assert report["events"]["unscoped_skipped"] == 1


# ---------------------------------------------------------------------------
# uploads
# ---------------------------------------------------------------------------


async def test_uploads_merge_by_sha256(tmp_path: Path) -> None:
    payload_one = b"\x89PNG-one"
    payload_two = b"\x89PNG-two"
    sha_one = hashlib.sha256(payload_one).hexdigest()
    sha_two = hashlib.sha256(payload_two).hexdigest()

    first = make_source(tmp_path, "first", sessions=())
    (first.uploads_dir).mkdir(parents=True)
    (first.uploads_dir / f"{sha_one}.png").write_bytes(payload_one)

    second = make_source(tmp_path, "second", sessions=())
    (second.uploads_dir).mkdir(parents=True)
    (second.uploads_dir / f"{sha_one}.png").write_bytes(payload_one)  # same digest
    (second.uploads_dir / f"{sha_two}.png").write_bytes(payload_two)

    target = tmp_path / "merged" / "nini.db"
    apply(target, [first, second], now=NOW)

    merged = sorted(path.name for path in (target.parent / "uploads").iterdir())
    assert merged == sorted([f"{sha_one}.png", f"{sha_two}.png"])
    assert (target.parent / "uploads" / f"{sha_one}.png").read_bytes() == payload_one
    if os.name == "posix":
        mode = (target.parent / "uploads" / f"{sha_two}.png").stat().st_mode
        assert mode & 0o077 == 0  # 0600, never group/world readable
    index = scan_uploads(target.parent / "uploads")
    assert index.count == 2
    assert index.total_bytes == len(payload_one) + len(payload_two)


# ---------------------------------------------------------------------------
# projects
# ---------------------------------------------------------------------------


def git_repo(root: Path) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    (root / ".git").mkdir(exist_ok=True)
    (root / ".git" / "config").write_text(
        '[remote "origin"]\n\turl = git@example.com:demo/repo.git\n', encoding="utf-8"
    )
    return root


async def test_project_inference_from_git_root_cwd_and_legacy(tmp_path: Path) -> None:
    repo = git_repo(tmp_path / "repo")
    (repo / "sub").mkdir()
    source = make_source(
        tmp_path,
        "mixed",
        sessions=(
            session("ses_repo", updated="2026-01-01T00:00:00+00:00", cwd=str(repo / "sub")),
            session("ses_plain", updated="2026-01-01T00:00:00+00:00", cwd=str(tmp_path / "plain")),
            session("ses_none", updated="2026-01-01T00:00:00+00:00", cwd=None),
        ),
    )
    target = tmp_path / "merged" / "nini.db"
    apply(target, [source], now=NOW)

    projects = {row[0]: row[1] for row in read_rows(target, "SELECT id, path FROM projects")}
    by_session = {
        row[0]: (row[1], row[2])
        for row in read_rows(target, "SELECT id, project_id, path FROM sessions")
    }
    repo_project = hashlib.sha256(str(repo.resolve()).encode()).hexdigest()[:12]
    assert projects[repo_project] == str(repo.resolve())
    assert by_session["ses_repo"] == (repo_project, "sub")
    assert by_session["ses_plain"][1] == ""  # cwd itself is the project root
    legacy_id = hashlib.sha256(b"legacy:mixed").hexdigest()[:12]
    assert by_session["ses_none"] == (legacy_id, None)
    assert projects[legacy_id] is None
    assert repo_root(str(repo / "sub" / "nested")) == str(repo.resolve())


async def test_source_project_path_is_the_fallback_for_sessions_without_cwd(tmp_path: Path) -> None:
    repo = git_repo(tmp_path / "declared")
    source = make_source(
        tmp_path,
        "proj",
        sessions=(session("ses_1", updated="2026-01-01T00:00:00+00:00", cwd=None),),
        project_path=str(repo),
    )
    target = tmp_path / "merged" / "nini.db"
    apply(target, [source], now=NOW)
    project_id = hashlib.sha256(str(repo.resolve()).encode()).hexdigest()[:12]
    rows = read_rows(target, "SELECT project_id, path FROM sessions")
    assert rows == [(project_id, None)]


async def test_repo_root_and_uploads_scan_are_cheap(tmp_path: Path) -> None:
    root = git_repo(tmp_path / "repo")
    assert repo_root(str(root / "a" / "b")) == str(root.resolve())
    assert repo_root(None) is None
    assert scan_uploads(tmp_path / "missing").count == 0


# ---------------------------------------------------------------------------
# apply safety, backups, idempotency
# ---------------------------------------------------------------------------


async def test_apply_backs_up_every_database_before_merging(tmp_path: Path) -> None:
    source = make_source(
        tmp_path,
        "src",
        sessions=(session("ses_1", updated="2026-01-01T00:00:00+00:00"),),
    )
    target = create_db(
        tmp_path / "target" / "nini.db",
        version=4,
        sessions=(session("ses_keep", updated="2026-01-01T00:00:00+00:00"),),
    )
    report = apply(target, [source], now=NOW)

    assert len(report["backups"]) == 2
    for item in report["backups"]:
        backup = Path(item["backup"])
        assert backup.is_file()
        assert backup.name.endswith(f".pre-merge-{STAMP}")
        assert db_stats(backup)["schema_version"] in (3, 4, 5)
    source_backup = Path(str(source.db) + f".pre-merge-{STAMP}")
    assert read_rows(source_backup, "SELECT COUNT(*) FROM sessions") == [(1,)]
    assert read_rows(target, "SELECT id FROM sessions ORDER BY id") == [("ses_1",), ("ses_keep",)]
    assert db_stats(target)["schema_version"] == SCHEMA_VERSION
    marker = json.loads((target.parent / "migration.json").read_text(encoding="utf-8"))
    assert marker["version"] == SCHEMA_VERSION
    assert marker["counts"]["sessions"] == 1
    assert marker["counts"]["sessions_total"] == 2


async def test_apply_is_idempotent_and_refuses_a_second_merge(tmp_path: Path) -> None:
    source = make_source(
        tmp_path, "src", sessions=(session("ses_1", updated="2026-01-01T00:00:00+00:00"),)
    )
    target = tmp_path / "merged" / "nini.db"
    first = apply(target, [source], now=NOW)
    with pytest.raises(AlreadyMigrated):
        apply(target, [source], now=NOW)
    assert read_rows(target, "SELECT COUNT(*) FROM sessions") == [(1,)]
    assert first["counts"]["sessions_total"] == 1


async def test_apply_refuses_while_a_daemon_owns_a_source(tmp_path: Path) -> None:
    source = make_source(tmp_path, "src")
    (source.home / "service.pid").write_text(str(os.getpid()), encoding="utf-8")
    target = tmp_path / "merged" / "nini.db"
    with pytest.raises(DaemonRunning):
        apply(target, [source], now=NOW)
    assert not target.exists()


async def test_apply_refuses_when_the_lock_is_held(tmp_path: Path) -> None:
    import fcntl

    source = make_source(tmp_path, "src")
    lock = source.home / "service.lock"
    lock.write_text("", encoding="utf-8")
    handle = os.open(lock, os.O_RDWR)
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(DaemonRunning):
            apply(tmp_path / "merged" / "nini.db", [source], now=NOW)
    finally:
        fcntl.flock(handle, fcntl.LOCK_UN)
        os.close(handle)


async def test_apply_skips_process_local_tables(tmp_path: Path) -> None:
    source = make_source(
        tmp_path,
        "src",
        sessions=(session("ses_1", updated="2026-01-01T00:00:00+00:00"),),
        permissions=(
            {
                "id": "per_1",
                "session": "ses_1",
                "tool": "bash",
                "title": "run",
                "payload": "{}",
                "status": "pending",
                "created_at": "2026-01-01T00:00:00+00:00",
            },
        ),
        prompt_keys=(
            {
                "session": "ses_1",
                "key": "k1",
                "message_id": "m1",
                "body_hash": "h",
                "created_at": "2026-01-01T00:00:00+00:00",
                "expires_at": "2026-01-02T00:00:00+00:00",
            },
        ),
    )
    target = tmp_path / "merged" / "nini.db"
    report = apply(target, [source], now=NOW)
    assert report["skipped"]["permissions"] == 1
    assert report["skipped"]["prompt_keys"] == 1
    assert read_rows(target, "SELECT COUNT(*) FROM permissions") == [(0,)]
    assert read_rows(target, "SELECT COUNT(*) FROM prompt_keys") == [(0,)]


async def test_session_children_do_not_mix_when_target_wins(tmp_path: Path) -> None:
    """A target row newer than every source keeps its own children intact."""
    target = create_db(
        tmp_path / "target" / "nini.db",
        version=5,
        sessions=(session("ses_1", updated="2026-06-01T00:00:00+00:00"),),
        messages=(message("m_target", "ses_1", "target", created="2026-06-01T00:00:01+00:00"),),
        events=(event(7, "ses_1", type_="target.event", ts="2026-06-01T00:00:02+00:00"),),
    )
    source = make_source(
        tmp_path,
        "src",
        sessions=(session("ses_1", updated="2026-01-01T00:00:00+00:00"),),
        messages=(message("m_source", "ses_1", "source", created="2026-01-01T00:00:01+00:00"),),
        events=(event(1, "ses_1", type_="source.event", ts="2026-01-01T00:00:02+00:00"),),
    )
    apply(target, [source], now=NOW)
    assert read_rows(target, "SELECT id FROM messages") == [("m_target",)]
    assert read_rows(target, "SELECT seq, type FROM events") == [(7, "target.event")]


async def test_apply_replaces_an_older_target_row_with_the_newer_source(tmp_path: Path) -> None:
    target = create_db(
        tmp_path / "target" / "nini.db",
        version=5,
        sessions=(session("ses_1", updated="2026-01-01T00:00:00+00:00", title="old"),),
        messages=(message("m_old", "ses_1", "old", created="2026-01-01T00:00:01+00:00"),),
        events=(event(3, "ses_1", type_="old.event", ts="2026-01-01T00:00:02+00:00"),),
    )
    source = make_source(
        tmp_path,
        "src",
        sessions=(session("ses_1", updated="2026-05-01T00:00:00+00:00", title="new"),),
        messages=(message("m_new", "ses_1", "new", created="2026-05-01T00:00:01+00:00"),),
        events=(event(1, "ses_1", type_="new.event", ts="2026-05-01T00:00:02+00:00"),),
    )
    apply(target, [source], now=NOW)
    assert read_rows(target, "SELECT title FROM sessions") == [("new",)]
    assert read_rows(target, "SELECT id FROM messages") == [("m_new",)]
    assert read_rows(target, "SELECT type FROM events") == [("new.event",)]


# ---------------------------------------------------------------------------
# discovery and performance
# ---------------------------------------------------------------------------


async def test_discover_sources_reads_registry_metadata(tmp_path: Path) -> None:
    home = tmp_path / ".nini"
    create_db(home / "workspaces" / "default" / "nini.db", version=4)
    create_db(home / "projects" / "abc123" / "nini.db", version=3)
    (home / "projects.json").write_text(
        json.dumps(
            {
                "/tmp/proj": {
                    "id": "abc123",
                    "name": "proj-abc123",
                    "path": "/tmp/proj",
                    "port": 4099,
                }
            }
        ),
        encoding="utf-8",
    )
    sources = discover_sources(home)
    assert [source.name for source in sources] == ["workspaces/default", "projects/abc123"]
    assert sources[1].project_path == "/tmp/proj"
    assert sources[1].project_name == "proj-abc123"
    report = plan(home / "nini.db", sources, now=NOW)
    assert report["per_source"]["projects/abc123"]["schema_version"] == 3


async def test_plan_scales_to_a_thousand_sessions(tmp_path: Path) -> None:
    sessions = tuple(
        session(
            f"ses_{index:04d}",
            updated=f"2026-01-01T00:{index // 60 % 60:02d}:{index % 60:02d}+00:00",
        )
        for index in range(1000)
    )
    messages = tuple(
        message(f"msg_{index:04d}", f"ses_{index:04d}", "hi", created="2026-01-01T00:00:00+00:00")
        for index in range(1000)
    )
    source = make_source(tmp_path, "big", sessions=sessions, messages=messages)
    started = time.monotonic()
    report = plan(tmp_path / "merged" / "nini.db", [source], now=NOW)
    elapsed = time.monotonic() - started
    assert report["unique_sessions"] == 1000
    assert report["import_counts"]["messages"] == 1000
    assert elapsed < 5.0, f"plan took {elapsed:.2f}s for 1000 sessions"
