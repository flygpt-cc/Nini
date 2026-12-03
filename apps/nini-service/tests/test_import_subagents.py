"""opencode subagent mapping, nested descendants, orphan handling and --relink.

The fixture mirrors the real source shape (`session_v2` with `parent_id` /
`agent` / token columns), which is why nearly every opencode session used to be
imported as a root.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
from pathlib import Path

import pytest
from nini_core.store import SqliteStore
from nini_service.importers.opencode import (
    ImportOptions,
    OpencodeImporter,
    map_session,
    subagent_label,
)


@pytest.fixture
def source_db(tmp_path: Path) -> Path:
    path = tmp_path / "opencode.db"
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE session_v2(
            id TEXT PRIMARY KEY, title TEXT, directory TEXT, model TEXT,
            time_created INTEGER, time_updated INTEGER, parent_id TEXT,
            agent TEXT, tokens_input INTEGER, tokens_output INTEGER,
            tokens_reasoning INTEGER, cost REAL, fork_session_id TEXT
        );
        CREATE TABLE session_message(
            id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
            time_created INTEGER, data TEXT
        );
        """
    )
    rows = [
        # id, title, dir, model, created, updated, parent, agent, in, out, reasoning, cost, fork
        (
            "ses_root",
            "Root A",
            "/w",
            json.dumps({"id": "m", "providerID": "p"}),
            1000,
            9000,
            None,
            "build",
            5,
            5,
            0,
            0.001,
            None,
        ),
        ("ses_root_b", "Root B", "/w", None, 1000, 8000, None, None, 0, 0, 0, 0, None),
        (
            "ses_sub",
            "定位图片水印",
            "/w",
            None,
            2000,
            7000,
            "ses_root",
            "explore",
            100,
            20,
            5,
            0.01,
            None,
        ),
        ("ses_grand", "评审·架构方案", "/w", None, 3000, 6000, "ses_sub", None, 10, 2, 0, 0, None),
        ("ses_orphan", "孤儿(任务", "/w", None, 4000, 5000, "ses_missing", None, 0, 0, 0, 0, None),
    ]
    conn.executemany("INSERT INTO session_v2 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)
    conn.commit()
    conn.close()
    return path


def importer_for(source_db: Path, tmp_path: Path) -> OpencodeImporter:
    return OpencodeImporter(
        db_path=source_db,
        config_path=tmp_path / "missing-opencode.json",
        mcp_path=tmp_path / "mcp.json",
    )


async def make_store(tmp_path: Path) -> SqliteStore:
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    return store


def test_label_priorities():
    assert subagent_label("explore", "任意标题", "oc_parent") == "explore"
    assert subagent_label(None, "评审·架构（第1轮）", "oc_parent") == "评审"
    assert subagent_label(None, "生成/验证 方案", "oc_parent") == "生成"
    assert subagent_label(None, "   ", "oc_parent") == "subagent"
    assert subagent_label("explore", "title", None) is None


def test_map_session_reads_parent_agent_tokens_and_fork(source_db: Path):
    conn = sqlite3.connect(source_db)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute("SELECT * FROM session_v2 WHERE id='ses_sub'").fetchone()
        session = map_session(row)
        assert session["parent_id"] == "oc_ses_root"
        assert session["kind"] == "subagent"
        assert session["label"] == "explore"
        assert session["metadata"]["tokens"] == 125
        assert session["metadata"]["tokens_reasoning"] == 5
        assert session["metadata"]["cost"] == pytest.approx(0.01)

        root = map_session(conn.execute("SELECT * FROM session_v2 WHERE id='ses_root'").fetchone())
        assert root["parent_id"] is None and root["kind"] == "root", "roots carry no parent"
        assert root["label"] is None
    finally:
        conn.close()


def test_dry_run_classifies_roots_subagents_and_orphans(source_db: Path, tmp_path: Path):
    async def scenario() -> dict:
        importer = importer_for(source_db, tmp_path)
        return await importer.run(
            _scan_store(), options=ImportOptions(dry_run=True, include_config=False)
        )

    report = asyncio.run(scenario())
    assert report["sessions_scanned"] == 5
    assert report["subagent_sessions_scanned"] == 2
    assert report["root_sessions_scanned"] == 3
    assert report["orphaned_parents"] == 1
    assert report["subagents_imported"] == 2
    rows = {row["id"]: row for row in report["sessions"]}
    assert rows["ses_sub"]["kind"] == "subagent"
    assert rows["ses_sub"]["label"] == "explore"
    assert rows["ses_grand"]["label"] == "评审"
    assert rows["ses_orphan"]["kind"] == "root"


class _scan_store:
    """Dry-run only needs the id set; nothing is written."""

    async def imported_session_ids(self, source: str) -> set[str]:
        return set()

    async def import_upsert(self, **_kwargs) -> dict[str, int]:  # pragma: no cover
        raise AssertionError("dry run must not write")


@pytest.mark.asyncio
async def test_import_keeps_nesting_and_degrades_orphans(source_db: Path, tmp_path: Path):
    importer = importer_for(source_db, tmp_path)
    store = await make_store(tmp_path)
    try:
        report = await importer.run(store, options=ImportOptions(include_config=False))
        assert report["sessions_imported"] == 5
        assert report["subagents_imported"] == 2
        assert report["root_sessions_scanned"] == 3
        assert report["orphaned_parents"] == 1

        roots = {row["id"] for row in await store.list_sessions(50)}
        assert roots == {"oc_ses_root", "oc_ses_root_b", "oc_ses_orphan"}
        page = (await store.list_sessions_page(50, include_all=True))[0]
        everything = {row["id"] for row in page}
        assert everything == {
            "oc_ses_root",
            "oc_ses_root_b",
            "oc_ses_orphan",
            "oc_ses_sub",
            "oc_ses_grand",
        }

        sub = await store.get_session("oc_ses_sub")
        assert (sub["parent_id"], sub["kind"], sub["label"]) == (
            "oc_ses_root",
            "subagent",
            "explore",
        )
        orphan = await store.get_session("oc_ses_orphan")
        assert (orphan["parent_id"], orphan["kind"]) == (None, "root")

        summary = await store.subagent_summary("oc_ses_root")
        assert summary["total"] == 1
        assert summary["descendants"] == 2, "nested subagent counted in descendants"
        child = summary["children"][0]
        assert child["label"] == "explore"
        assert child["tokens"] == 125
        assert child["cost"] == pytest.approx(0.01)

        # Idempotent: a second full import writes nothing new.
        again = await importer.run(store, options=ImportOptions(include_config=False))
        assert again["sessions_imported"] == 0
        assert again["subagents_imported"] == 0
        assert (await store.get_session("oc_ses_sub"))["parent_id"] == "oc_ses_root"
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_relink_backfills_existing_rows_and_is_idempotent(source_db: Path, tmp_path: Path):
    importer = importer_for(source_db, tmp_path)
    store = await make_store(tmp_path)
    try:
        # Simulate the old import: every session landed as a root.
        rows = []
        for row in importer.scan_sessions():
            session = map_session(row[0])
            session.update(parent_id=None, kind="root", label=None)
            rows.append(session)
        await store.import_upsert(source="opencode", sessions=rows)

        first = await importer.relink(store)
        assert first["sessions_scanned"] == 5
        assert first["relinked"] == 2
        assert first["roots"] == 3
        assert first["unmatched"] == 0
        assert first["orphaned_parents"] == 1

        sub = await store.get_session("oc_ses_sub")
        assert (sub["parent_id"], sub["kind"], sub["label"]) == (
            "oc_ses_root",
            "subagent",
            "explore",
        )
        # No duplicate rows, no message re-read.
        assert len((await store.list_sessions_page(50, include_all=True))[0]) == 5

        second = await importer.relink(store)
        assert second["relinked"] == 0
        assert second["unchanged"] == 5
        assert second["roots"] == 3
        assert second["unmatched"] == 0
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_relink_reports_unmatched_source_sessions(source_db: Path, tmp_path: Path):
    importer = importer_for(source_db, tmp_path)
    store = await make_store(tmp_path)
    try:
        rows = []
        for row in importer.scan_sessions():
            if row[0]["id"] == "ses_root_b":
                continue  # pretend this session was never imported
            session = map_session(row[0])
            session.update(parent_id=None, kind="root", label=None)
            rows.append(session)
        await store.import_upsert(source="opencode", sessions=rows)

        report = await importer.relink(store)
        assert report["sessions_scanned"] == 5
        assert report["unmatched"] == 1
        assert report["relinked"] == 2
        assert report["roots"] == 2  # root + orphan (root_b was never imported)
    finally:
        await store.close()
