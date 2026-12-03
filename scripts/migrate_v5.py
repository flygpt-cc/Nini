#!/usr/bin/env python3
"""Merge the legacy Nini state directories into one v5 database.

Dry-run is the default and is strictly read-only: it opens every database with
``mode=ro`` and never creates or deletes a file.

    python scripts/migrate_v5.py --dry-run
    python scripts/migrate_v5.py --dry-run --json /tmp/plan.json
    python scripts/migrate_v5.py --apply --yes --target /tmp/merged/nini.db

``--apply`` is intentionally hard to trigger:

* it needs an explicit ``--yes``;
* the target must **not** live under ``~/.nini`` (the safety gate keeps this
  script from rewriting the real machine state — that cutover belongs to the
  daemon's first start, see docs/IDENTITY.md);
* every involved state directory must be daemon-free (pid, lock, /health);
* it refuses a second merge when ``migration.json`` already exists.

Exit codes: 0 ok, 2 refused by usage/safety gate, 3 a daemon is active,
4 migration error (already migrated, unsupported schema, …).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from nini_core.migrate import (
    AlreadyMigrated,
    DaemonRunning,
    MigrationError,
    Source,
    apply,
    discover_sources,
    plan,
    read_registry,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="migrate_v5.py",
        description="merge legacy nini state dirs into one v5 database (dry-run by default)",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="report only (default)")
    mode.add_argument("--apply", action="store_true", help="perform the merge (needs --yes)")
    parser.add_argument("--yes", action="store_true", help="confirm --apply")
    parser.add_argument("--target", default=None, help="target nini.db (default: <home>/nini.db)")
    parser.add_argument(
        "--source",
        action="append",
        default=None,
        help="source nini.db, repeatable (default: discover under <home>)",
    )
    parser.add_argument("--home", default=None, help="state root (default: $NINI_HOME or ~/.nini)")
    parser.add_argument(
        "--backup-dir", default=None, help="backup directory (default: next to each db)"
    )
    parser.add_argument("--json", default=None, help="write the plan/report as JSON here")
    parser.add_argument(
        "--duplicate-limit", type=int, default=200, help="duplicate rows kept in JSON"
    )
    return parser


def home_dir(value: str | None) -> Path:
    return Path(value or os.environ.get("NINI_HOME") or (Path.home() / ".nini")).expanduser()


def sources_from_paths(paths: list[str], registry: dict[str, dict[str, object]]) -> list[Source]:
    """Explicit ``--source`` paths, with registry metadata when it is known."""
    sources: list[Source] = []
    for raw in paths:
        db = Path(raw).expanduser()
        home = db.parent
        entry = registry.get(os.path.realpath(home)) or _registry_entry_for(registry, home)
        project_path = entry.get("path")
        sources.append(
            Source(
                name=home.name or str(home),
                db=db,
                home=home,
                project_path=project_path if isinstance(project_path, str) else None,
                project_name=entry.get("name") if isinstance(entry.get("name"), str) else None,
                git_common_dir=entry.get("git_common_dir")
                if isinstance(entry.get("git_common_dir"), str)
                else None,
                remote=entry.get("remote") if isinstance(entry.get("remote"), str) else None,
            )
        )
    return sources


def _registry_entry_for(registry: dict[str, dict[str, object]], home: Path) -> dict[str, object]:
    """Registry row whose ``state_dir`` (or id) is this state directory."""
    real = os.path.realpath(home)
    for entry in registry.values():
        state_dir = entry.get("state_dir")
        if isinstance(state_dir, str) and os.path.realpath(state_dir) == real:
            return entry
        if entry.get("id") == home.name:
            return entry
    return {}


def human_bytes(count: int) -> str:
    value = float(count)
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if value < 1024 or unit == "TiB":
            return f"{value:.1f} {unit}" if unit != "B" else f"{int(value)} {unit}"
        value /= 1024
    return f"{count} B"


def print_plan(report: dict[str, object]) -> None:
    target = report["target"]
    print(
        f"target      {target['path']}  v{target['schema_version']}"
        f"  sessions={target['sessions']}  events={target['events']}"
    )
    if target.get("daemon"):
        for item in target["daemon"]:
            print(f"  ! daemon   {item['path']}: {item['reason']}")
    print("\nsources")
    print(
        f"  {'name':<28} {'ver':>3} {'sessions':>8} {'messages':>9} {'parts':>8}"
        f" {'events':>8} {'db':>9} {'uploads':>8} {'dup>target':>10} {'dup>others':>10}"
        f" {'wins':>5}"
    )
    for name, entry in report["per_source"].items():
        if not entry["exists"]:
            print(f"  {name:<28}  missing ({entry['db']})")
            continue
        uploads = entry["uploads"]
        uploads_text = f"{uploads['files']}/{human_bytes(uploads['bytes'])}"
        print(
            f"  {name:<28} {entry['schema_version']:>3} {entry['sessions']:>8}"
            f" {entry['messages']:>9} {entry['parts']:>8} {entry['events']:>8}"
            f" {human_bytes(entry['bytes']):>9} {uploads_text:>8}"
            f" {entry['duplicate_ids']['vs_target']:>10}"
            f" {entry['duplicate_ids']['vs_other_sources']:>10} {entry['wins']:>5}"
        )
        for item in entry.get("daemon") or []:
            print(f"      ! daemon {item['reason']}")

    duplicates = report["duplicates"]
    events = report["events"]
    uploads = report["uploads"]
    print("\nmerge")
    print(f"  unique sessions   {report['unique_sessions']}")
    print(
        f"  duplicate ids     {duplicates['total']} (cross-source {duplicates['cross_source']},"
        f" dropped rows {duplicates['dropped_rows']}, already in target"
        f" {duplicates['already_in_target']})"
    )
    print(
        f"  import            sessions={report['import_counts']['sessions']}"
        f" messages={report['import_counts']['messages']}"
        f" parts={report['import_counts']['parts']}"
    )
    print(
        f"  events            {events['to_import']} rows, seq {events['target_max_seq'] + 1}"
        f"..{events['final_max_seq']} ({events['unscoped_skipped']} unscoped skipped)"
    )
    print(
        f"  uploads           {uploads['unique_files']} files"
        f" / {human_bytes(uploads['unique_bytes'])} unique"
        f" ({uploads['duplicate_files']} duplicate files)"
    )
    print(f"  backup estimate   {human_bytes(report['backup_bytes'])}")
    print(
        f"  relay rebind      {report['relay_rebind_needed']}"
        f" ({report['relay']['distinct']} distinct server ids)"
    )
    print(f"\nprojects ({len(report['projects'])})")
    for project in report["projects"]:
        origin = project.get("origin")
        print(
            f"  {project['sessions']:>4}  {project['name']:<36} {project['path'] or '(legacy)'}"
            f"  [{origin}]"
        )
    if report["warnings"]:
        print("\nwarnings")
        for warning in report["warnings"]:
            print(f"  - {warning}")


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    home = home_dir(args.home).resolve()
    registry = read_registry(home)
    target = Path(args.target).expanduser() if args.target else home / "nini.db"
    sources = sources_from_paths(args.source, registry) if args.source else discover_sources(home)

    if args.apply:
        if not args.yes:
            print("refusing --apply without --yes (dry-run is the default)", file=sys.stderr)
            return 2
        plain_real = os.path.realpath(target)
        for guarded in {os.path.realpath(Path.home() / ".nini"), os.path.realpath(home)}:
            if plain_real == guarded or plain_real.startswith(guarded + os.sep):
                print(
                    f"refusing --apply on the live state root ({target});"
                    " the daemon owns that cutover, pass a --target outside ~/.nini",
                    file=sys.stderr,
                )
                return 2

    try:
        if args.apply:
            report = apply(target, sources, backup_dir=args.backup_dir)
            print(f"merged {len(sources)} source(s) into {target}")
            print(json.dumps(report["counts"], indent=2))
            print(f"backups: {len(report['backups'])}")
            for item in report["backups"]:
                print(f"  {item['db']} -> {item['backup']} ({human_bytes(item['bytes'])})")
        else:
            report = plan(target, sources, duplicate_limit=args.duplicate_limit)
            print_plan(report)
    except DaemonRunning as exc:
        print(f"blocked: {exc}", file=sys.stderr)
        return 3
    except (AlreadyMigrated, MigrationError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 4

    if args.json:
        path = Path(args.json).expanduser()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"\njson: {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
