"""Backfill the sessions that predate project filing (Phase B, core half).

The live paths file a session when it is *created* or *moved*; a row written
before that rule existed keeps ``project_id IS NULL`` and is therefore missing
from ``GET /api/sessions?project=``. These tests pin the filing rule the backfill
applies — it is the same rule ``_file_under_project`` uses:

* a cwd exactly on a registered root → that root, ``path == ""``;
* a cwd under a registered root → the **deepest** one (nested roots are legal),
  ``path`` relative to it;
* a cwd under no root → a new project **at the cwd** (created once per tree);
* a cwd that is missing / not a directory → skipped and reported, never guessed;
* an imported mirror (``source`` set) is invisible to the tool even when its
  ``project_id`` is NULL — it belongs to its source agent, not a project;
* applying twice is a no-op, and an apply never overwrites a ``projects`` row.
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

from nini_core.projects_backfill import (
    apply_backfill,
    plan_backfill,
    read_projects,
    read_stats,
    read_unfiled_sessions,
)
from nini_core.roots import project_id, project_row
from nini_core.store import MIGRATIONS, SCHEMA_VERSION

NOW = "2026-12-07T12:00:00+00:00"
UPDATED = "2026-12-03T13:51:03+00:00"


# ---------------------------------------------------------------------------
# fixtures: a real database, rows written directly so `source` can be set
# ---------------------------------------------------------------------------


def make_db(
    path: Path,
    *,
    sessions: tuple[dict, ...] = (),
    projects: tuple[dict, ...] = (),
) -> Path:
    """A current-schema nini database with the given rows (no daemon needed)."""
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
                    project.get("last_used"),
                ),
            )
        for session in sessions:
            conn.execute(
                "INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at,"
                " project_id, path, source, source_id, parent_id, kind)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    session["id"],
                    session.get("title", session["id"]),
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


def tree(root: Path, *parts: str) -> Path:
    """A real directory (a project root must exist on disk)."""
    target = root.joinpath(*parts)
    target.mkdir(parents=True, exist_ok=True)
    return target


def row_by_id(db: Path, session_id: str) -> dict:
    with sqlite3.connect(db) as conn:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            "SELECT project_id, path, source FROM sessions WHERE id=?", (session_id,)
        ).fetchone()
    return dict(row)


def plan_for(db: Path):
    return plan_backfill(read_unfiled_sessions(db), read_projects(db), now=NOW)


# ---------------------------------------------------------------------------
# the filing rule
# ---------------------------------------------------------------------------


def test_exact_root_subdirectory_and_unregistered_cwd(tmp_path: Path) -> None:
    """Root → ``path ''``; subdir → relative; unregistered cwd → a new project."""
    ws = tree(tmp_path, "ws")
    project = tree(tmp_path, "repo")
    sub = tree(tmp_path, "repo", "src")
    loose = tree(tmp_path, "loose")
    db = make_db(
        tmp_path / "nini.db",
        projects=(project_row(ws, created_at=NOW), project_row(project, created_at=NOW)),
        sessions=(
            {"id": "ses_root", "cwd": str(ws)},
            {"id": "ses_sub", "cwd": str(sub)},
            {"id": "ses_loose", "cwd": str(loose)},
            {"id": "ses_loose_2", "cwd": str(loose)},
        ),
    )

    plan = plan_for(db)
    by_session = {action.session_id: action for action in plan.actions}

    assert by_session["ses_root"].project_id == project_id(ws)
    assert by_session["ses_root"].path == ""  # the root itself
    assert by_session["ses_root"].created_project is False

    assert by_session["ses_sub"].project_id == project_id(project)
    assert by_session["ses_sub"].path == "src"  # relative to the root, POSIX form

    # No registered root holds `loose`, so it becomes a project at the cwd; the
    # second session in the same tree reuses it instead of forking a row (the
    # plan is newest-first, so which of the two lands first is not pinned).
    assert by_session["ses_loose"].project_id == project_id(loose)
    assert by_session["ses_loose"].path == ""
    assert by_session["ses_loose_2"].project_id == project_id(loose)
    assert by_session["ses_loose"].project_id == by_session["ses_loose_2"].project_id
    assert sum(action.created_project for action in plan.actions if action.cwd == str(loose)) == 1
    assert [row["path"] for row in plan.new_projects] == [str(loose.resolve())]
    assert plan.skipped == []


def test_nested_roots_pick_the_deepest_one(tmp_path: Path) -> None:
    """``~`` and ``~/nini`` are both roots: a session in ``~/nini`` is not ``~``."""
    home = tree(tmp_path, "jerry")
    nested = tree(tmp_path, "jerry", "nini")
    sibling = tree(tmp_path, "jerry", "nini2")  # shares a string prefix, not a parent
    db = make_db(
        tmp_path / "nini.db",
        projects=(project_row(home, created_at=NOW), project_row(nested, created_at=NOW)),
        sessions=(
            {"id": "ses_nested", "cwd": str(nested)},
            {"id": "ses_sibling", "cwd": str(sibling)},
            {"id": "ses_home", "cwd": str(home)},
        ),
    )

    by_session = {action.session_id: action for action in plan_for(db).actions}
    assert by_session["ses_nested"].project_id == project_id(nested)
    assert by_session["ses_nested"].path == ""
    # `/jerry/nini2` is *not* `/jerry/nini`; the string prefix must not decide.
    assert by_session["ses_sibling"].project_id == project_id(home)
    assert by_session["ses_sibling"].path == "nini2"
    assert by_session["ses_home"].project_id == project_id(home)


def test_missing_and_invalid_cwd_is_skipped_never_guessed(tmp_path: Path) -> None:
    """No cwd / relative cwd / vanished dir → a reported skip, no project row."""
    ws = tree(tmp_path, "ws")
    gone = tmp_path / "gone"
    db = make_db(
        tmp_path / "nini.db",
        projects=(project_row(ws, created_at=NOW),),
        sessions=(
            {"id": "ses_none", "cwd": None},
            {"id": "ses_empty", "cwd": "   "},
            {"id": "ses_relative", "cwd": "some/where"},
            {"id": "ses_vanished", "cwd": str(gone)},
        ),
    )

    plan = plan_for(db)
    assert plan.actions == []
    assert plan.new_projects == []
    reasons = {skip.session_id: skip.reason for skip in plan.skipped}
    assert reasons == {
        "ses_none": "cwd is missing",
        "ses_empty": "cwd is missing",
        "ses_relative": "cwd is not absolute",
        "ses_vanished": "cwd is not a directory",
    }


def test_filesystem_root_cwd_is_skipped(tmp_path: Path) -> None:
    """``/`` contains everything, so it can never be a project root."""
    db = make_db(tmp_path / "nini.db", sessions=({"id": "ses_slash", "cwd": "/"},))
    plan = plan_for(db)
    assert plan.actions == []
    assert [skip.reason for skip in plan.skipped] == ["cwd is a filesystem root"]


# ---------------------------------------------------------------------------
# scope: core-owned rows only
# ---------------------------------------------------------------------------


def test_imported_mirrors_are_never_touched(tmp_path: Path) -> None:
    """A mirror with NULL project_id stays NULL; only ``source IS NULL`` is read."""
    ws = tree(tmp_path, "ws")
    db = make_db(
        tmp_path / "nini.db",
        projects=(project_row(ws, created_at=NOW),),
        sessions=(
            {"id": "ses_core", "cwd": str(ws)},
            {"id": "oc_mirror", "cwd": str(ws), "source": "opencode", "source_id": "abc"},
        ),
    )

    stats = read_stats(db)
    assert stats == {"total": 2, "core": 1, "mirrors": 1, "unfiled": 1}
    assert [row["id"] for row in read_unfiled_sessions(db)] == ["ses_core"]

    plan = plan_for(db)
    assert [action.session_id for action in plan.actions] == ["ses_core"]
    apply_backfill(db, plan)

    assert row_by_id(db, "ses_core")["project_id"] == project_id(ws)
    assert row_by_id(db, "oc_mirror")["project_id"] is None  # untouched
    assert row_by_id(db, "oc_mirror")["path"] is None


def test_already_filed_sessions_are_not_in_the_plan(tmp_path: Path) -> None:
    ws = tree(tmp_path, "ws")
    db = make_db(
        tmp_path / "nini.db",
        projects=(project_row(ws, created_at=NOW),),
        sessions=(
            {"id": "ses_filed", "cwd": str(ws), "project_id": "keep", "path": "x"},
            {"id": "ses_new", "cwd": str(ws)},
        ),
    )
    plan = plan_for(db)
    assert [action.session_id for action in plan.actions] == ["ses_new"]
    apply_backfill(db, plan)
    # The pre-filed row keeps its value; the backfill only fills NULLs.
    assert row_by_id(db, "ses_filed")["project_id"] == "keep"
    assert row_by_id(db, "ses_filed")["path"] == "x"


# ---------------------------------------------------------------------------
# writing: idempotent, guarded
# ---------------------------------------------------------------------------


def test_apply_is_idempotent_and_reports_counts(tmp_path: Path) -> None:
    ws = tree(tmp_path, "ws")
    loose = tree(tmp_path, "loose")
    db = make_db(
        tmp_path / "nini.db",
        projects=(project_row(ws, created_at=NOW),),
        sessions=(
            {"id": "ses_1", "cwd": str(ws)},
            {"id": "ses_2", "cwd": str(loose)},
        ),
    )

    plan = plan_for(db)
    assert plan.changed == 2
    assert apply_backfill(db, plan) == {"updated": 2, "created_projects": 1}

    assert row_by_id(db, "ses_1") == {"project_id": project_id(ws), "path": "", "source": None}
    assert row_by_id(db, "ses_2") == {"project_id": project_id(loose), "path": "", "source": None}
    assert read_stats(db)["unfiled"] == 0
    assert {row["path"] for row in read_projects(db)} == {str(ws), str(loose)}

    # Second run plans nothing and writes nothing.
    again = plan_for(db)
    assert again.actions == [] and again.new_projects == []
    assert apply_backfill(db, again) == {"updated": 0, "created_projects": 0}


def test_apply_never_overwrites_a_project_row(tmp_path: Path) -> None:
    """A row already registered at that path wins; the insert is a no-op."""
    loose = tree(tmp_path, "loose")
    db = make_db(
        tmp_path / "nini.db",
        projects=(
            {
                "id": project_id(loose),
                "path": str(loose.resolve()),
                "name": "kept-by-hand",
                "created_at": "2026-01-01T00:00:00+00:00",
            },
        ),
        sessions=({"id": "ses_1", "cwd": str(loose)},),
    )
    # The plan sees the row, so it files under the existing project and creates none.
    plan = plan_for(db)
    assert plan.new_projects == []
    assert plan.actions[0].created_project is False
    assert apply_backfill(db, plan) == {"updated": 1, "created_projects": 0}
    with sqlite3.connect(db) as conn:
        name = conn.execute("SELECT name FROM projects WHERE path=?", (str(loose),)).fetchone()[0]
    assert name == "kept-by-hand"
