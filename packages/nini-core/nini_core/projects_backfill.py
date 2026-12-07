"""One-shot backfill for sessions that predate project filing.

Project filing (v5, Phase B) is written by the paths that *create* or *move* a
session: ``create_session`` and ``PATCH /api/sessions {cwd}`` both call
``_file_under_project``. A session that was written before that rule existed
keeps ``project_id IS NULL``, so it is invisible in ``GET /api/sessions?project=``
even though it is right there in the machine-wide list — the project view simply
never learns it exists.

This module files those rows from the only fact a legacy row carries: its
``cwd``. The rule is the same one the live paths use, so a backfilled row lands
exactly where a fresh session in that directory would:

* only ``source IS NULL`` rows are considered — an imported mirror (an adopted
  opencode session) is *not* a core session and is deliberately outside every
  project view, so touching it would make the count promise rows the router then
  refuses to show (``count_root_sessions`` filters the same way);
* the root is the **longest** registered ``projects.path`` that holds the cwd
  (nested roots are legal: ``~`` and ``~/nini`` can both be projects), exact
  match first;
* a cwd under no registered root is **registered as a new project at the cwd**,
  normalised the same way (``realpath``, no trailing slash);
* ``sessions.path`` is the cwd relative to that root, ``''`` at the root itself;
* a cwd that is missing, relative, not a directory or a filesystem root is
  **skipped and reported**, never guessed — a wrong project is a silent data
  bug, an unfiled row is a visible, rerunnable one.

Safety:

* **dry run by default** — :func:`plan_backfill` is pure, nothing is written;
* ``apply`` only touches rows still at ``project_id IS NULL`` (``WHERE`` guard),
  never overwrites a ``projects`` row (``ON CONFLICT(path) DO NOTHING``) and runs
  in one transaction, so it is idempotent: a second run plans zero changes.

Usage::

    python -m nini_service.projects_backfill              # plan only
    python -m nini_service.projects_backfill --apply      # write the filing
"""

from __future__ import annotations

import sqlite3
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ._compat import iso_now
from .roots import is_filesystem_root, project_row, real_path

__all__ = [
    "BackfillAction",
    "BackfillPlan",
    "BackfillSkip",
    "apply_backfill",
    "plan_backfill",
    "read_projects",
    "read_stats",
    "read_unfiled_sessions",
]

#: Core-owned sessions that never got filed. Mirrors are excluded on purpose:
#: an imported copy belongs to its source agent, not to a project (the same
#: ``source IS NULL`` filter ``count_root_sessions`` uses).
_UNFILED_SQL = (
    "SELECT id, title, cwd, updated_at FROM sessions"
    " WHERE source IS NULL AND project_id IS NULL"
    " ORDER BY updated_at DESC, id DESC"
)

#: Insert a project row without ever replacing one: a row that already exists at
#: that path (a hand-added project, a concurrent registration) is left verbatim.
_INSERT_PROJECT_SQL = (
    "INSERT INTO projects(id, path, name, git_common_dir, remote, created_at, last_used)"
    " VALUES(?,?,?,?,?,?,?)"
    " ON CONFLICT(path) DO NOTHING"
)


@dataclass(frozen=True, slots=True)
class BackfillAction:
    """One session to file: which root it now belongs to and its relative path."""

    session_id: str
    cwd: str
    root: str
    project_id: str
    path: str
    created_project: bool

    def row(self) -> str:
        origin = "new project" if self.created_project else "existing project"
        return (
            f"  {self.session_id}  {self.cwd}  →  {self.project_id}"
            f"  (path {self.path!r}, {origin} {self.root})"
        )


@dataclass(frozen=True, slots=True)
class BackfillSkip:
    """One session left alone, with the reason the cwd could not decide a root."""

    session_id: str
    cwd: str | None
    reason: str

    def row(self) -> str:
        return f"  {self.session_id}  {self.cwd or '<no cwd>'}  ({self.reason})"


@dataclass(slots=True)
class BackfillPlan:
    """Everything :func:`apply_backfill` would write, plus what it refuses to."""

    actions: list[BackfillAction] = field(default_factory=list)
    skipped: list[BackfillSkip] = field(default_factory=list)
    new_projects: list[dict[str, Any]] = field(default_factory=list)

    @property
    def changed(self) -> int:
        return len(self.actions)


# ---------------------------------------------------------------------------
# Reading the database (read-only)
# ---------------------------------------------------------------------------


def read_unfiled_sessions(db_path: str | Path) -> list[dict[str, Any]]:
    """Every core-owned session with ``project_id IS NULL``, newest first."""
    with sqlite3.connect(f"file:{Path(db_path).expanduser()}?mode=ro", uri=True) as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(_UNFILED_SQL).fetchall()
    return [dict(row) for row in rows]


def read_projects(db_path: str | Path) -> list[dict[str, Any]]:
    """Every ``projects`` row (``id`` + normalised ``path``), oldest first."""
    with sqlite3.connect(f"file:{Path(db_path).expanduser()}?mode=ro", uri=True) as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT id, path FROM projects WHERE path IS NOT NULL ORDER BY path"
        ).fetchall()
    return [dict(row) for row in rows]


def read_stats(db_path: str | Path) -> dict[str, int]:
    """Row counts a report wants to quote: total, core-owned, mirrors, unfiled."""
    with sqlite3.connect(f"file:{Path(db_path).expanduser()}?mode=ro", uri=True) as conn:
        total = int(conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0])
        mirrors = int(
            conn.execute("SELECT COUNT(*) FROM sessions WHERE source IS NOT NULL").fetchone()[0]
        )
        unfiled = int(
            conn.execute(
                "SELECT COUNT(*) FROM sessions WHERE source IS NULL AND project_id IS NULL"
            ).fetchone()[0]
        )
    return {"total": total, "core": total - mirrors, "mirrors": mirrors, "unfiled": unfiled}


# ---------------------------------------------------------------------------
# Planning (pure: no writes)
# ---------------------------------------------------------------------------


def _directory(cwd: Any) -> tuple[Path | None, str | None]:
    """``(real directory, None)`` or ``(None, skip reason)`` for a stored cwd.

    Nothing here guesses: an empty cwd, a relative one, a path that no longer
    exists (a deleted tree cannot become a project root — ``RootSet`` would then
    admit a cwd it cannot ``is_dir()``) and a filesystem root all fail loudly.
    """
    if not isinstance(cwd, str) or not cwd.strip():
        return None, "cwd is missing"
    raw = Path(cwd).expanduser()
    if not raw.is_absolute():
        return None, "cwd is not absolute"
    resolved = real_path(raw)
    if not resolved.is_dir():
        return None, "cwd is not a directory"
    if is_filesystem_root(resolved):
        return None, "cwd is a filesystem root"
    return resolved, None


def _longest_root(directory: Path, roots: Sequence[tuple[Path, str]]) -> tuple[Path, str] | None:
    """Deepest ``(root, project id)`` holding ``directory`` (``~`` vs ``~/nini``).

    ``Path.is_relative_to`` is the segment-aware test: ``/a/nini2`` is *not*
    inside ``/a/nini``, which a plain string prefix would get wrong.
    """
    best: tuple[Path, str] | None = None
    for root, ident in roots:
        if not directory.is_relative_to(root):
            continue
        if best is None or len(root.parts) > len(best[0].parts):
            best = (root, ident)
    return best


def plan_backfill(
    sessions: Sequence[Mapping[str, Any]],
    projects: Sequence[Mapping[str, Any]],
    *,
    now: str | None = None,
) -> BackfillPlan:
    """Decide, per unfiled session, which project it belongs to (no writes).

    ``projects`` is the current ``projects`` table; a cwd under no row is a new
    project **at the cwd** (the same normalisation ``_file_under_project`` uses),
    created once per distinct tree even when many sessions share it.
    """
    roots: list[tuple[Path, str]] = [
        (real_path(str(row["path"])), str(row["id"]))
        for row in projects
        if row.get("path") and row.get("id")
    ]
    known_paths = {str(root) for root, _ in roots}
    stamp = now or iso_now()
    plan = BackfillPlan()

    for session in sessions:
        session_id = str(session["id"])
        directory, reason = _directory(session.get("cwd"))
        if directory is None:
            plan.skipped.append(BackfillSkip(session_id, session.get("cwd"), reason or "unknown"))
            continue
        found = _longest_root(directory, roots)
        created = False
        if found is not None:
            root, ident = found
        else:
            # No registered root holds this cwd: the cwd *is* the project. A tree
            # shared by several sessions is registered once (the id is a pure
            # function of the realpath), not once per row.
            root = directory
            created = str(root) not in known_paths
            if created:
                row = project_row(root, created_at=stamp, last_used=stamp)
                ident = str(row["id"])
                roots.append((root, ident))
                known_paths.add(str(root))
                plan.new_projects.append(row)
            else:
                ident = next(item for candidate, item in roots if candidate == root)

        relative = "" if directory == root else directory.relative_to(root).as_posix()
        plan.actions.append(
            BackfillAction(
                session_id=session_id,
                cwd=str(session["cwd"]),
                root=str(root),
                project_id=ident,
                path=relative,
                created_project=created,
            )
        )
    return plan


# ---------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------


def apply_backfill(db_path: str | Path, plan: BackfillPlan) -> dict[str, int]:
    """Write *plan* in one transaction; returns what actually changed.

    Two guards make the write safe against a live daemon: a ``projects`` insert
    never replaces a row (``ON CONFLICT(path) DO NOTHING``) and a session update
    only fires while it is still unfiled (``AND project_id IS NULL``), so a
    concurrent ``create_session``/``PATCH`` that already filed the row wins.
    """
    created = updated = 0
    with sqlite3.connect(Path(db_path).expanduser()) as conn:
        for row in plan.new_projects:
            cursor = conn.execute(
                _INSERT_PROJECT_SQL,
                (
                    row["id"],
                    row["path"],
                    row["name"],
                    row.get("git_common_dir"),
                    row.get("remote"),
                    row["created_at"],
                    row.get("last_used"),
                ),
            )
            created += max(cursor.rowcount, 0)
        for action in plan.actions:
            cursor = conn.execute(
                "UPDATE sessions SET project_id=?, path=?"
                " WHERE id=? AND project_id IS NULL AND source IS NULL",
                (action.project_id, action.path, action.session_id),
            )
            updated += max(cursor.rowcount, 0)
    return {"updated": updated, "created_projects": created}
