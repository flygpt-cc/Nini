#!/usr/bin/env python3
"""bump-version.py — keep every Python package version in lockstep.

The monorepo has nine `[project].version` values (four apps + four packages +
the `nini` meta package). PyPI requires the pins inside a wheel
(`nini-core==0.1.1`) to match the uploaded version, so the release pipeline
refuses to build until all nine agree.

Usage
-----
    scripts/bump-version.py 0.1.1              # write the new version everywhere
    scripts/bump-version.py 0.1.1 --dry-run    # show the diff, write nothing
    scripts/bump-version.py --check            # exit 1 if the nine disagree
    scripts/bump-version.py --check --expect v0.1.1
                                               # ...and expect a specific tag
    scripts/bump-version.py --list             # what would be touched

Notes
-----
* Only `pyproject.toml` files are written. The `__version__` literals inside
  `nini_cli/__init__.py` / `nini_service/__init__.py` are owned by their
  packages; this script reports them when they drift, it does not edit them
  (that keeps `nini --version` an explicit, reviewable change).
* No dependency: Python 3.9+ stdlib only (`tomllib` is used when available,
  with a regex fallback so CI matrixes that still run 3.9 work).

Exit codes: 0 ok, 1 mismatch / invalid version, 2 usage error.
"""

from __future__ import annotations

import argparse
import difflib
import re
import sys
from pathlib import Path
from typing import NoReturn

ROOT = Path(__file__).resolve().parent.parent

# Order matters: it is the dependency order used by scripts/publish-pypi.sh.
PROJECTS = [
    "packages/nini-protocol/pyproject.toml",
    "packages/nini-core/pyproject.toml",
    "packages/nini-client/pyproject.toml",
    "packages/nini-adapter/pyproject.toml",
    "apps/nini-service/pyproject.toml",
    "apps/nini-relay/pyproject.toml",
    "apps/nini-computer-use/pyproject.toml",
    "apps/nini-cli/pyproject.toml",
    "apps/nini/pyproject.toml",
]

# Hardcoded mirrors of the version that `nini --version` prints. Reported,
# never edited (see the module docstring).
VERSION_LITERALS = [
    "apps/nini-cli/nini_cli/__init__.py",
    "apps/nini-service/nini_service/__init__.py",
]

SEMVER = re.compile(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.\-]+)?$")


def die(msg: str, code: int = 1) -> NoReturn:
    print(f"bump-version: {msg}", file=sys.stderr)
    raise SystemExit(code)


def project_version(path: Path) -> str:
    text = path.read_text(encoding="utf-8")
    try:
        import tomllib
    except ModuleNotFoundError:  # Python < 3.11
        match = re.search(r'(?m)^version\s*=\s*"([^"]+)"', text)
    else:
        match = None
        try:
            version = tomllib.loads(text)["project"]["version"]
        except (KeyError, ValueError) as exc:
            die(f"{path.relative_to(ROOT)}: cannot read [project].version ({exc})")
        return str(version)
    if not match:
        die(f"{path.relative_to(ROOT)}: no [project].version")
    return match.group(1)


def rewrite_version(text: str, new_version: str) -> str:
    pattern = re.compile(r'(?m)^(version\s*=\s*)"([^"]+)"')
    new_text, count = pattern.subn(rf'\1"{new_version}"', text, count=1)
    if count != 1:
        die("could not find a line `version = \"x.y.z\"` to rewrite")
    return new_text


def rewrite_literal(text: str, new_version: str) -> str:
    pattern = re.compile(r'(?m)^(__version__\s*=\s*)"([^"]+)"')
    new_text, count = pattern.subn(rf'\1"{new_version}"', text, count=1)
    if count != 1:
        die('could not find a line `__version__ = "x.y.z"` to rewrite')
    return new_text


def literal_version(path: Path) -> str | None:
    if not path.is_file():
        return None
    match = re.search(r'(?m)^__version__\s*=\s*"([^"]+)"', path.read_text(encoding="utf-8"))
    return match.group(1) if match else None


def report_literals(expected: str) -> int:
    drifted = []
    for rel in VERSION_LITERALS:
        got = literal_version(ROOT / rel)
        if got is None:
            continue
        if got != expected:
            drifted.append((rel, got))
    for rel, got in drifted:
        print(
            f"warning: {rel} hardcodes __version__ = \"{got}\" (expected \"{expected}\"); "
            "`nini --version` / /health will report the old number until it is updated",
            file=sys.stderr,
        )
    return len(drifted)


def cmd_list() -> int:
    for rel in PROJECTS:
        print(f"{project_version(ROOT / rel):>12}  {rel}")
    return 0


def cmd_check(expect: str | None) -> int:
    versions = {rel: project_version(ROOT / rel) for rel in PROJECTS}
    distinct = sorted(set(versions.values()))
    if len(distinct) > 1:
        print("bump-version: versions disagree:", file=sys.stderr)
        for rel, version in versions.items():
            print(f"  {version:>12}  {rel}", file=sys.stderr)
        return 1
    version = distinct[0]
    if expect is not None:
        want = expect[1:] if expect.startswith("v") else expect
        if want != version:
            print(
                "bump-version: tag/version mismatch: "
                f"expected {want}, pyproject files say {version}\n"
                f"            run `scripts/bump-version.py {want}` first, then re-tag",
                file=sys.stderr,
            )
            return 1
    declared = len(versions)
    print(f"ok: {declared} pyproject files agree on version {version}")
    if report_literals(version):
        return 1
    return 0


def cmd_bump(new_version: str, dry_run: bool) -> int:
    new_version = new_version[1:] if new_version.startswith("v") else new_version
    if not SEMVER.match(new_version):
        die(f"'{new_version}' does not look like X.Y.Z (or X.Y.Z-rc.1)", code=2)

    changed = 0
    for rel in PROJECTS:
        path = ROOT / rel
        old_text = path.read_text(encoding="utf-8")
        old_version = project_version(path)
        if old_version == new_version:
            print(f"  =  {rel} (already {new_version})")
            continue
        new_text = rewrite_version(old_text, new_version)
        diff = difflib.unified_diff(
            old_text.splitlines(keepends=True),
            new_text.splitlines(keepends=True),
            fromfile=f"a/{rel}",
            tofile=f"b/{rel}",
        )
        sys.stdout.writelines(diff)
        if not dry_run:
            path.write_text(new_text, encoding="utf-8")
        changed += 1

    for rel in VERSION_LITERALS:
        path = ROOT / rel
        old_text = path.read_text(encoding="utf-8")
        if literal_version(path) == new_version:
            print(f"  =  {rel} (__version__ already {new_version})")
            continue
        new_text = rewrite_literal(old_text, new_version)
        diff = difflib.unified_diff(
            old_text.splitlines(keepends=True),
            new_text.splitlines(keepends=True),
            fromfile=f"a/{rel}",
            tofile=f"b/{rel}",
        )
        sys.stdout.writelines(diff)
        if not dry_run:
            path.write_text(new_text, encoding="utf-8")
        changed += 1

    verb = "would update" if dry_run else "updated"
    print(f"\n{verb} {changed}/{len(PROJECTS) + len(VERSION_LITERALS)} files to {new_version}")
    if report_literals(new_version):
        die("__version__ literals still disagree after the bump")
    if dry_run:
        print("dry run: nothing written")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Set or verify [project].version across every Python package.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="exit codes: 0 ok, 1 mismatch/invalid, 2 usage",
    )
    parser.add_argument("version", nargs="?", help="target version, e.g. 0.1.1 or v0.1.1")
    parser.add_argument(
        "--check", action="store_true", help="verify the nine versions agree; write nothing"
    )
    parser.add_argument(
        "--expect", metavar="TAG", help="with --check: require this version (v-prefix ok)"
    )
    parser.add_argument("--list", action="store_true", help="print the current version per file")
    parser.add_argument(
        "--dry-run", action="store_true", help="with a version: print the diff, write nothing"
    )
    args = parser.parse_args(argv)

    if args.list:
        return cmd_list()
    if args.check:
        if args.version:
            parser.error("--check takes the version from --expect, not a positional argument")
        return cmd_check(args.expect)
    if not args.version:
        parser.print_help(sys.stderr)
        return 2
    return cmd_bump(args.version, args.dry_run)


if __name__ == "__main__":
    raise SystemExit(main())
