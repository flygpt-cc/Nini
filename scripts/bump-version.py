#!/usr/bin/env python3
"""bump-version.py — keep every release-locked version in lockstep.

One release number has to agree across the whole monorepo: the published Pythons
(`[project].version`, and the `nini-core==X.Y.Z` pins inside the wheels), the
Node manifests (root / web / desktop / mobile / sdk), the Tauri shell
(`tauri.conf.json` drives `CFBundleShortVersionString`, and `Cargo.toml` +
`Cargo.lock` must move together or `cargo --locked` breaks), and the two
`uv.lock`/workspace mirrors used by `uv sync --frozen`.

Usage
-----
    scripts/bump-version.py 0.3.1              # write the new version everywhere
    scripts/bump-version.py 0.3.1 --dry-run    # show the diff, write nothing
    scripts/bump-version.py --check            # exit 1 if any two disagree
    scripts/bump-version.py --check --expect v0.3.1
                                               # ...and expect a specific tag
    scripts/bump-version.py --list             # what would be touched

Deliberately *not* locked
-------------------------
* `apps/mobile/app.json` → `expo.version` is the **store display version**, pinned
  to the 软著 (software copyright) V1.0 filing; it is its own contract, not the
  monorepo release number (downgrading it to 0.3.x would also move a published
  App Store version backwards). It is still *checked* here against `PINNED` so
  an accidental edit is caught.
* The `__version__` literals inside `nini_cli/__init__.py` /
  `nini_service/__init__.py` / `nini_computer_use/__init__.py` /
  `nini_acp_bridge/__init__.py` are owned by
  their packages; this script reports them when they drift, it does not edit
  them (that keeps `nini --version` an explicit, reviewable change).

Notes
-----
* No dependency: Python 3.9+ stdlib only (`tomllib` is used when available,
  with a regex fallback so CI matrixes that still run 3.9 work).
* `scripts/release.sh` performs the same edits as part of cutting a tag; this
  script is the `--check` gate (CI) and the manual/partial path.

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
# The virtual workspace root leads (it is not published, but `scripts/release.sh`
# and this gate both keep it in lockstep with the members).
PROJECTS = [
    "pyproject.toml",
    "packages/nini-protocol/pyproject.toml",
    "packages/nini-core/pyproject.toml",
    "packages/nini-client/pyproject.toml",
    "packages/nini-adapter/pyproject.toml",
    "apps/nini-service/pyproject.toml",
    "apps/nini-relay/pyproject.toml",
    "packages/nini-acp-bridge/pyproject.toml",
    "apps/nini-computer-use/pyproject.toml",
    "apps/nini-cli/pyproject.toml",
    "apps/nini/pyproject.toml",
]

# Node manifests + the Tauri config: one top-level `"version"` key each.
JSON_MANIFESTS = [
    "package.json",
    "apps/web/package.json",
    "apps/desktop/package.json",
    "apps/mobile/package.json",
    "packages/nini-sdk-ts/package.json",
    "packages/nini-client-data/package.json",
    "apps/desktop/src-tauri/tauri.conf.json",
]

# The desktop crate: `[package].version` plus its own `Cargo.lock` entry, bumped
# together so `cargo check --locked` stays valid.
CARGO_MANIFEST = "apps/desktop/src-tauri/Cargo.toml"
CARGO_LOCK = "apps/desktop/src-tauri/Cargo.lock"
CARGO_LOCK_KEY = "nini-desktop"

# `uv sync --frozen` compares these blocks against the `pyproject.toml` files.
UV_LOCK = "uv.lock"

# Versions that are checked but never bumped (see the module docstring).
PINNED: list[tuple[str, str, str]] = [
    (
        "apps/mobile/app.json",
        "1.0.0",
        "expo.version is the store display version (软著 V1.0 filing), not the release number",
    ),
]

# Hardcoded mirrors of the version that `nini --version` prints. Reported,
# never edited (see the module docstring).
VERSION_LITERALS = [
    "apps/nini-cli/nini_cli/__init__.py",
    "apps/nini-service/nini_service/__init__.py",
    "apps/nini/nini_app/__init__.py",
    "apps/nini-relay/nini_relay/__init__.py",
    "packages/nini-adapter/nini_adapter/__init__.py",
    "packages/nini-client/nini_client/__init__.py",
    "packages/nini-protocol/nini_protocol/__init__.py",
    "packages/nini-acp-bridge/nini_acp_bridge/__init__.py",
    "apps/nini-computer-use/nini_computer_use/__init__.py",
]

SEMVER = re.compile(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.\-]+)?$")
# All three groups: (prefix up to the opening quote, version, closing quote)
# so one rewriter fits them all.
JSON_VERSION = re.compile(r'(?m)^([ \t]*"version"[ \t]*:[ \t]*")([^"]+)(")')
CARGO_PACKAGE_VERSION = re.compile(r'(?m)^(version[ \t]*=[ \t]*")([^"]+)(")')
PYPROJECT_VERSION = re.compile(r'(?m)^(version\s*=\s*")([^"]+)(")')
LITERAL_VERSION = re.compile(r'(?m)^(__version__\s*=\s*")([^"]+)(")')


def die(msg: str, code: int = 1) -> NoReturn:
    print(f"bump-version: {msg}", file=sys.stderr)
    raise SystemExit(code)


def project_version(path: Path) -> str:
    text = path.read_text(encoding="utf-8")
    try:
        import tomllib
    except ModuleNotFoundError:  # Python < 3.11
        match = PYPROJECT_VERSION.search(text)
        if not match:
            die(f"{path.relative_to(ROOT)}: no [project].version")
        return match.group(2)
    try:
        version = tomllib.loads(text)["project"]["version"]
    except (KeyError, ValueError) as exc:
        die(f"{path.relative_to(ROOT)}: cannot read [project].version ({exc})")
    return str(version)


def json_version(path: Path) -> str:
    """The single top-level `"version": "x.y.z"` of a Node/Tauri manifest."""
    found = JSON_VERSION.findall(path.read_text(encoding="utf-8"))
    if len(found) != 1:
        die(f"{path.relative_to(ROOT)}: expected exactly one '\"version\"' key, found {len(found)}")
    return found[0][1]


def cargo_package_version(path: Path) -> str:
    found = CARGO_PACKAGE_VERSION.findall(path.read_text(encoding="utf-8"))
    if len(found) != 1:
        die(f"{path.relative_to(ROOT)}: expected exactly one [package].version, found {len(found)}")
    return found[0][1]


def _block_version(path: Path, key: str) -> str:
    """`name = "<key>"` followed by `version = "x.y.z"` (Cargo.lock / uv.lock)."""
    pattern = re.compile(rf'(name = "{re.escape(key)}"\nversion = ")([^"]+)(")')
    found = pattern.findall(path.read_text(encoding="utf-8"))
    if len(found) != 1:
        die(f"{path.relative_to(ROOT)}: expected one '{key}' block, found {len(found)}")
    return found[0][1]


def literal_version(path: Path) -> str | None:
    if not path.is_file():
        return None
    match = LITERAL_VERSION.search(path.read_text(encoding="utf-8"))
    return match.group(2) if match else None


def uv_lock_versions() -> dict[str, str]:
    """Every workspace member block recorded in `uv.lock`, keyed by package name."""
    path = ROOT / UV_LOCK
    if not path.is_file():
        return {}
    text = path.read_text(encoding="utf-8")
    versions: dict[str, str] = {}
    for rel in PROJECTS:
        name_match = re.search(
            r'(?m)^name\s*=\s*"([^"]+)"', (ROOT / rel).read_text(encoding="utf-8")
        )
        if not name_match:
            continue
        key = name_match.group(1)
        block = re.search(rf'name = "{re.escape(key)}"\nversion = "([^"]+)"', text)
        if block:
            versions[key] = block.group(1)
    return versions


def _rewrite(pattern: re.Pattern[str], text: str, new_version: str, where: str) -> str:
    new_text, count = pattern.subn(rf"\g<1>{new_version}\g<3>", text, count=1)
    if count != 1:
        die(f"{where}: could not find a version line to rewrite")
    return new_text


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
            f'warning: {rel} hardcodes __version__ = "{got}" (expected "{expected}"); '
            "`nini --version` / /health will report the old number until it is updated",
            file=sys.stderr,
        )
    return len(drifted)


def cmd_list() -> int:
    for rel in PROJECTS:
        print(f"{project_version(ROOT / rel):>12}  {rel}")
    for rel in JSON_MANIFESTS:
        print(f"{json_version(ROOT / rel):>12}  {rel}")
    print(f"{cargo_package_version(ROOT / CARGO_MANIFEST):>12}  {CARGO_MANIFEST}")
    print(f"{_block_version(ROOT / CARGO_LOCK, CARGO_LOCK_KEY):>12}  {CARGO_LOCK}")
    for key, version in uv_lock_versions().items():
        print(f"{version:>12}  {UV_LOCK} ({key})")
    for rel, expected, why in PINNED:
        print(f"{json_version(ROOT / rel):>12}  {rel}  (pinned {expected}: {why})")
    return 0


def cmd_check(expect: str | None) -> int:
    versions: dict[str, str] = {rel: project_version(ROOT / rel) for rel in PROJECTS}
    versions.update({rel: json_version(ROOT / rel) for rel in JSON_MANIFESTS})
    versions[CARGO_MANIFEST] = cargo_package_version(ROOT / CARGO_MANIFEST)
    versions[CARGO_LOCK] = _block_version(ROOT / CARGO_LOCK, CARGO_LOCK_KEY)
    versions.update({f"{UV_LOCK} ({key})": v for key, v in uv_lock_versions().items()})

    distinct = sorted(set(versions.values()))
    if len(distinct) > 1:
        print(f"bump-version: versions disagree across {len(versions)} files:", file=sys.stderr)
        for rel, version in versions.items():
            print(f"  {version:>12}  {rel}", file=sys.stderr)
        print(
            "            fix with `scripts/bump-version.py <version>` "
            "(or `scripts/release.sh patch|minor|major`)",
            file=sys.stderr,
        )
        return 1

    version = distinct[0]
    for rel, expected, why in PINNED:
        got = json_version(ROOT / rel)
        if got != expected:
            print(
                f"bump-version: {rel} says {got}, expected the pinned {expected} ({why})",
                file=sys.stderr,
            )
            return 1
    if expect is not None:
        want = expect[1:] if expect.startswith("v") else expect
        if want != version:
            print(
                "bump-version: tag/version mismatch: "
                f"expected {want}, the manifests say {version}\n"
                f"            run `scripts/bump-version.py {want}` first, then re-tag",
                file=sys.stderr,
            )
            return 1
    print(f"ok: {len(versions)} files agree on version {version}")
    if report_literals(version):
        return 1
    return 0


def cmd_bump(new_version: str, dry_run: bool) -> int:
    new_version = new_version[1:] if new_version.startswith("v") else new_version
    if not SEMVER.match(new_version):
        die(f"'{new_version}' does not look like X.Y.Z (or X.Y.Z-rc.1)", code=2)

    targets: list[tuple[str, re.Pattern[str]]] = (
        [(rel, PYPROJECT_VERSION) for rel in PROJECTS]
        + [(rel, JSON_VERSION) for rel in JSON_MANIFESTS]
        + [
            (CARGO_MANIFEST, CARGO_PACKAGE_VERSION),
            (
                CARGO_LOCK,
                re.compile(rf'(name = "{re.escape(CARGO_LOCK_KEY)}"\nversion = ")([^"]+)(")'),
            ),
        ]
    )

    changed: list[str] = []
    for rel, pattern in targets:
        path = ROOT / rel
        old_text = path.read_text(encoding="utf-8")
        match = pattern.search(old_text)
        if not match:
            die(f"{rel}: no version line found")
        old_version = match.group(2)
        if old_version == new_version:
            print(f"  =  {rel}: {new_version}")
            continue
        new_text = _rewrite(pattern, old_text, new_version, rel)
        sys.stdout.writelines(
            difflib.unified_diff(
                old_text.splitlines(keepends=True),
                new_text.splitlines(keepends=True),
                fromfile=f"a/{rel}",
                tofile=f"b/{rel}",
            )
        )
        print(f"  -> {rel}: {old_version} -> {new_version}")
        if not dry_run:
            path.write_text(new_text, encoding="utf-8")
        changed.append(rel)

    # uv.lock: every workspace member block, keyed by the pyproject package name.
    uv_path = ROOT / UV_LOCK
    if uv_path.is_file():
        uv_text = uv_path.read_text(encoding="utf-8")
        uv_new = uv_text
        for name, old_version in uv_lock_versions().items():
            if old_version == new_version:
                print(f"  =  {UV_LOCK} ({name}): {new_version}")
                continue
            pattern = re.compile(rf'(name = "{re.escape(name)}"\nversion = ")([^"]+)(")')
            uv_new = pattern.sub(rf"\g<1>{new_version}\g<3>", uv_new, count=1)
            print(f"  -> {UV_LOCK} ({name}): {old_version} -> {new_version}")
        if uv_new != uv_text:
            if not dry_run:
                uv_path.write_text(uv_new, encoding="utf-8")
            changed.append(UV_LOCK)

    for rel in VERSION_LITERALS:
        path = ROOT / rel
        old_text = path.read_text(encoding="utf-8")
        old_version = literal_version(path)
        if old_version == new_version:
            print(f"  =  {rel}: {new_version}")
            continue
        new_text = _rewrite(LITERAL_VERSION, old_text, new_version, rel)
        sys.stdout.writelines(
            difflib.unified_diff(
                old_text.splitlines(keepends=True),
                new_text.splitlines(keepends=True),
                fromfile=f"a/{rel}",
                tofile=f"b/{rel}",
            )
        )
        print(f"  -> {rel}: {old_version} -> {new_version}")
        if not dry_run:
            path.write_text(new_text, encoding="utf-8")
        changed.append(rel)

    for rel, expected, why in PINNED:
        got = json_version(ROOT / rel)
        if got != expected:
            die(f"{rel} is pinned to {expected} but says {got} ({why})")
        print(f"  =  {rel}: {got} (pinned — {why})")

    total = len(PROJECTS) + len(JSON_MANIFESTS) + 2 + len(PINNED) + len(VERSION_LITERALS)
    verb = "would update" if dry_run else "updated"
    print(f"\n{verb} {len(changed)} files to {new_version} ({total} files checked)")
    if report_literals(new_version):
        die("__version__ literals still disagree after the bump")
    if dry_run:
        print("dry run: nothing written")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Set or verify the release version across every manifest.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="exit codes: 0 ok, 1 mismatch/invalid, 2 usage",
    )
    parser.add_argument("version", nargs="?", help="target version, e.g. 0.3.1 or v0.3.1")
    parser.add_argument(
        "--check", action="store_true", help="verify every manifest agrees; write nothing"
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
