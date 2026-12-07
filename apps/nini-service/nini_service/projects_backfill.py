"""CLI for :mod:`nini_core.projects_backfill` — file the pre-project sessions.

``GET /api/projects`` counts sessions by ``project_id``; a session written before
project filing existed has ``project_id IS NULL``, so the project view cannot see
it while the machine-wide list still shows it. This tool files those rows from
their ``cwd`` with exactly the rule the live paths use, and it is **dry run by
default** — the plan is printed, nothing is written until ``--apply``.

The full description of what counts, what is skipped and why imported mirrors are
never touched lives in :mod:`nini_core.projects_backfill`.

Usage::

    python -m nini_service.projects_backfill                 # plan only
    python -m nini_service.projects_backfill --apply         # write the filing
    python -m nini_service.projects_backfill --json          # machine-readable
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import asdict
from pathlib import Path
from typing import Any

from nini_core.projects_backfill import (
    BackfillPlan,
    apply_backfill,
    plan_backfill,
    read_projects,
    read_stats,
    read_unfiled_sessions,
)


def _default_home() -> Path:
    override = os.environ.get("NINI_HOME")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".nini" / "workspaces" / "default"


def _report(path: Path, stats: dict[str, int], plan: BackfillPlan, applied: bool) -> dict[str, Any]:
    return {
        "db": str(path),
        "applied": applied,
        "total": stats["total"],
        "core": stats["core"],
        "mirrors": stats["mirrors"],
        "unfiled": stats["unfiled"],
        "updated": len(plan.actions),
        "skipped": len(plan.skipped),
        "created_projects": len(plan.new_projects),
        "actions": [asdict(action) for action in plan.actions],
        "skips": [asdict(skip) for skip in plan.skipped],
        "projects_created": plan.new_projects,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="nini-projects-backfill",
        description=(
            "File core sessions that predate project filing (source IS NULL and "
            "project_id IS NULL) under the project their cwd belongs to. Dry run "
            "unless --apply is given."
        ),
    )
    parser.add_argument(
        "--home",
        type=Path,
        default=None,
        help="daemon home holding nini.db (default: $NINI_HOME or ~/.nini/workspaces/default)",
    )
    parser.add_argument("--db", type=Path, default=None, help="override the core store (nini.db)")
    parser.add_argument(
        "--apply", action="store_true", help="write the filing (idempotent, one transaction)"
    )
    parser.add_argument("--json", action="store_true", help="print the plan as JSON")
    args = parser.parse_args(argv)

    db_path = (args.db or (args.home or _default_home()) / "nini.db").expanduser()
    if not db_path.is_file():
        print(f"no database at {db_path}", file=sys.stderr)
        return 2

    stats = read_stats(db_path)
    sessions = read_unfiled_sessions(db_path)
    plan = plan_backfill(sessions, read_projects(db_path))

    result: dict[str, Any] = {}
    if args.apply:
        written = apply_backfill(db_path, plan)
        # Re-read the counts so `unfiled` in the payload is the *post*-apply state.
        result = _report(db_path, read_stats(db_path), plan, applied=True)
        result.update(written)

    if args.json:
        payload = result or _report(db_path, stats, plan, applied=False)
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        if not args.apply:
            print(
                "dry run: nothing written. Re-run with --apply to file these rows.",
                file=sys.stderr,
            )
        return 0

    print(f"db      : {db_path}")
    print(
        f"sessions: {stats['total']} total  |  {stats['core']} core-owned"
        f"  |  {stats['mirrors']} imported mirrors (never touched)"
    )
    print(f"unfiled : {stats['unfiled']} core session(s) with project_id IS NULL")
    print()
    if plan.actions:
        print("plan:")
        for action in plan.actions:
            print(action.row())
    else:
        print("plan: nothing to file — every core session already belongs to a project.")
    if plan.skipped:
        print()
        print("skipped (cwd cannot decide a root, not guessed):")
        for skip in plan.skipped:
            print(skip.row())
    print()
    print(
        f"summary : {len(plan.actions)} to file, {len(plan.skipped)} skipped, "
        f"{len(plan.new_projects)} new project(s)"
    )

    if not args.apply:
        print("dry run: nothing written. Re-run with --apply to file these rows.")
        return 0
    print(
        f"applied : {result.get('updated', 0)} session(s) filed, "
        f"{result.get('created_projects', 0)} project(s) registered"
    )
    return 0


if __name__ == "__main__":  # pragma: no cover - thin wrapper
    sys.exit(main())
