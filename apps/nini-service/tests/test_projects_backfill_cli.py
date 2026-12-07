"""``scripts/backfill_projects.py`` (the service CLI): dry run, apply, counts.

The filing rule itself is pinned in ``nini-core/tests/test_project_backfill.py``;
what this file covers is the *operator surface*: a dry run must write nothing, an
``--apply`` must file exactly the planned rows and report the counts a human will
quote in an incident report, and a second run must be a no-op.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest
from nini_core.roots import project_id, project_row
from nini_core.store import MIGRATIONS, SCHEMA_VERSION
from nini_service.projects_backfill import main

NOW = "2026-12-07T12:00:00+00:00"
UPDATED = "2026-12-03T13:51:03+00:00"


def make_db(path: Path, *, sessions: tuple[dict, ...], projects: tuple[dict, ...] = ()) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    try:
        for version in range(1, SCHEMA_VERSION + 1):
            for statement in MIGRATIONS[version]:
                conn.execute(statement)
        conn.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
        for project in projects:
            conn.execute(
                "INSERT INTO projects(id, path, name, git_common_dir, remote,"
                " created_at, last_used) VALUES(?,?,?,?,?,?,?)",
                (
                    project["id"],
                    project["path"],
                    project.get("name", project["id"]),
                    None,
                    None,
                    project.get("created_at", NOW),
                    None,
                ),
            )
        for session in sessions:
            conn.execute(
                "INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at,"
                " project_id, path, source, source_id, parent_id, kind)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    session["id"],
                    session["id"],
                    session.get("cwd"),
                    "m",
                    "idle",
                    session.get("created_at", UPDATED),
                    session.get("updated_at", UPDATED),
                    session.get("project_id"),
                    session.get("path"),
                    session.get("source"),
                    session.get("source_id"),
                    session.get("parent_id"),
                    "subagent" if session.get("parent_id") else "root",
                ),
            )
        conn.commit()
    finally:
        conn.close()
    return path


def unfiled(path: Path) -> int:
    with sqlite3.connect(path) as conn:
        return int(
            conn.execute(
                "SELECT COUNT(*) FROM sessions WHERE source IS NULL AND project_id IS NULL"
            ).fetchone()[0]
        )


def project_paths(path: Path) -> set[str]:
    with sqlite3.connect(path) as conn:
        return {row[0] for row in conn.execute("SELECT path FROM projects")}


def filed(path: Path, session_id: str) -> tuple[str | None, str | None]:
    with sqlite3.connect(path) as conn:
        row = conn.execute(
            "SELECT project_id, path FROM sessions WHERE id=?", (session_id,)
        ).fetchone()
    return (row[0], row[1])


@pytest.fixture()
def seeded(tmp_path: Path) -> tuple[Path, Path, Path]:
    """One registered project, one unregistered tree, one mirror, one lost cwd."""
    ws = tmp_path / "ws"
    loose = tmp_path / "loose"
    ws.mkdir()
    loose.mkdir()
    (ws / "src").mkdir()
    db = make_db(
        tmp_path / "home" / "nini.db",
        projects=(project_row(ws, created_at=NOW),),
        sessions=(
            {"id": "ses_a", "cwd": str(ws)},
            {"id": "ses_b", "cwd": str(ws / "src")},
            {"id": "ses_c", "cwd": str(loose)},
            {"id": "ses_lost", "cwd": None},
            {"id": "oc_mirror", "cwd": str(ws), "source": "opencode", "source_id": "x"},
        ),
    )
    return db, ws, loose


def payload_of(capsys: pytest.CaptureFixture[str]) -> dict:
    return json.loads(capsys.readouterr().out)


def test_dry_run_writes_nothing(
    seeded: tuple[Path, Path, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    db, ws, loose = seeded
    before = db.read_bytes()
    projects_before = project_paths(db)

    assert main(["--db", str(db), "--json"]) == 0

    payload = payload_of(capsys)
    assert payload["applied"] is False
    # ses_a, ses_b, ses_c; the mirror and the lost-cwd row are excluded.
    assert payload["updated"] == 3
    assert payload["skipped"] == 1
    assert payload["created_projects"] == 1
    assert payload["projects_created"][0]["path"] == str(loose.resolve())
    assert [skip["session_id"] for skip in payload["skips"]] == ["ses_lost"]

    assert db.read_bytes() == before  # byte-for-byte: no write at all
    assert project_paths(db) == projects_before
    assert unfiled(db) == 4  # 3 fileable + the skipped lost-cwd row


def test_apply_files_the_planned_rows_once(
    seeded: tuple[Path, Path, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    db, ws, loose = seeded

    assert main(["--db", str(db), "--json", "--apply"]) == 0
    payload = payload_of(capsys)
    assert payload["applied"] is True
    assert (payload["updated"], payload["created_projects"]) == (3, 1)
    assert payload["unfiled"] == 1  # post-apply: only the skipped row is still NULL

    assert unfiled(db) == 1  # only the skipped lost-cwd row is still NULL
    assert filed(db, "ses_a") == (project_id(ws), "")
    assert filed(db, "ses_b") == (project_id(ws), "src")
    assert filed(db, "ses_c") == (project_id(loose), "")
    assert filed(db, "ses_lost") == (None, None)  # never guessed
    assert filed(db, "oc_mirror") == (None, None)  # mirrors stay out of projects
    assert project_paths(db) == {str(ws.resolve()), str(loose.resolve())}


def test_apply_is_idempotent(
    seeded: tuple[Path, Path, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    db, _ws, _loose = seeded
    assert main(["--db", str(db), "--json", "--apply"]) == 0
    capsys.readouterr()

    assert main(["--db", str(db), "--json", "--apply"]) == 0
    payload = payload_of(capsys)
    assert payload["updated"] == 0
    assert payload["created_projects"] == 0
    assert payload["unfiled"] == 1  # the skipped row is still reported, not retried


def test_missing_database_is_a_clean_error(tmp_path: Path) -> None:
    assert main(["--db", str(tmp_path / "absent.db")]) == 2
