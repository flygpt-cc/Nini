#!/usr/bin/env bash
#
# release.sh — bump the monorepo version, write a CHANGELOG entry, tag and push.
#
# Usage:
#   scripts/release.sh patch|minor|major [--dry-run] [--no-push] [--allow-dirty] [--no-ios-ota]
#
#   patch|minor|major   semver bump applied to every package in the workspace
#   --dry-run, -n       print every planned change and run *nothing* that writes
#   --no-push           commit + tag locally, do not push
#   --allow-dirty       skip the "working tree must be clean" guard
#   --no-ios-ota        skip the iOS install page (also: NINI_SKIP_IOS_OTA=1)
#
# After a successful tag push this also runs scripts/ios-ota.sh to publish the
# iPhone install page (https://nini.flygpt.cc/ios.html). That step is advisory:
# if it fails the release is still tagged, you just re-run it by hand.
#
# What gets bumped (kept in lockstep so `uv sync --frozen` and `cargo --locked`
# stay valid):
#   pyproject.toml (root + every workspace member), package.json (root + web,
#   desktop, mobile, sdk), apps/desktop/src-tauri/tauri.conf.json,
#   apps/desktop/src-tauri/Cargo.toml + Cargo.lock, uv.lock.
#
# The script never force-pushes and never touches main directly beyond a normal
# `git push origin <current-branch>`. Release commits are `chore(release): vX.Y.Z`.
#
# Exit codes: 0 ok, 2 usage / precondition error (nothing written).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

DRY_RUN=0
PUSH=1
ALLOW_DIRTY=0
IOS_OTA=1
BUMP=""

usage() {
  sed -n '2,27p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

die() {
  printf 'release: %s\n' "$*" >&2
  exit 2
}

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s ==\n' "$*"; }

for arg in "$@"; do
  case "$arg" in
    patch|minor|major) BUMP="$arg" ;;
    --dry-run|-n) DRY_RUN=1 ;;
    --no-push) PUSH=0 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --no-ios-ota) IOS_OTA=0 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $arg (see --help)" ;;
  esac
done

[[ -n "$BUMP" ]] || { usage; die "missing bump: patch|minor|major"; }
command -v python3 >/dev/null || die "python3 is required"
git rev-parse --git-dir >/dev/null 2>&1 || die "not a git repository"

# --- current version -------------------------------------------------------
CURRENT="$(
  python3 - "$ROOT/pyproject.toml" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
match = re.search(r'(?m)^version\s*=\s*"([^"]+)"', text)
if not match:
    sys.exit("no [project].version in pyproject.toml")
print(match.group(1))
PY
)"
[[ "$CURRENT" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || die "current version '$CURRENT' is not X.Y.Z"

IFS=. read -r MAJOR MINOR PATCH <<<"$CURRENT"
case "$BUMP" in
  patch) PATCH=$((PATCH + 1)) ;;
  minor) MINOR=$((MINOR + 1)); PATCH=0 ;;
  major) MAJOR=$((MAJOR + 1)); MINOR=0; PATCH=0 ;;
esac
NEW="$MAJOR.$MINOR.$PATCH"
TAG="v$NEW"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"

if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  die "tag $TAG already exists"
fi

step "release $CURRENT -> $NEW ($BUMP)"
say "branch   : $BRANCH"
say "tag      : $TAG"
say "mode     : $([[ $DRY_RUN -eq 1 ]] && echo 'DRY RUN (no writes)' || echo 'commit + tag + push')"

# Baseline of already-dirty tracked files, so the "did the bump leave an edit
# behind?" guard below does not blame a pre-existing change (--allow-dirty).
PRE_DIRTY="$(git diff --name-only | sort)"

if [[ $DRY_RUN -eq 0 ]]; then
  if [[ $ALLOW_DIRTY -eq 0 && -n "$(git status --porcelain)" ]]; then
    die "working tree is dirty; commit/stash first or pass --allow-dirty"
  fi
  [[ "$BRANCH" != "main" ]] && say "note: releasing from '$BRANCH' (not main)"
fi

# --- version edits ---------------------------------------------------------
step "version files"
EDIT_REPORT="$(
  python3 - "$ROOT" "$NEW" "$DRY_RUN" <<'PY'
import glob
import os
import re
import sys

root, new, dry = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
os.chdir(root)

changed: list[str] = []
skipped: list[str] = []


def note(path: str, old: str, new_value: str) -> None:
    verb = "would update" if dry else "update      "
    print(f"{verb} {path}: {old} -> {new_value}")
    changed.append(path)


def first_match(path: str, pattern: str, replacement: str, group: int = 0) -> bool:
    try:
        text = open(path, encoding="utf-8").read()
    except FileNotFoundError:
        skipped.append(f"{path} (missing)")
        return False
    match = re.search(pattern, text)
    if not match:
        skipped.append(f"{path} (no match)")
        return False
    old = match.group(group)
    updated = text[: match.start()] + match.expand(replacement) + text[match.end() :]
    note(path, old, new)
    if not dry:
        open(path, "w", encoding="utf-8").write(updated)
    return True


# --- Python: pyproject.toml files (the version line inside [project]) -------
pyprojects = ["pyproject.toml"]
pyprojects += sorted(glob.glob("apps/*/pyproject.toml"))
pyprojects += sorted(glob.glob("packages/*/pyproject.toml"))

package_names: list[str] = []
for path in pyprojects:
    if not os.path.exists(path):
        continue
    text = open(path, encoding="utf-8").read()
    name = re.search(r'(?m)^name\s*=\s*"([^"]+)"', text)
    if name:
        package_names.append(name.group(1))
    first_match(
        path,
        r'(?m)^version\s*=\s*"[^"]+"',
        f'version = "{new}"',
    )

# --- Node: package.json files ---------------------------------------------
# Keep this list in sync with `VERSION_FILES` in scripts/bump-version.py: a
# file bumped here but missing from the list is changed in the work tree and
# never staged, so the release commit ships the old version (v0.9.0 shipped
# `packages/nini-client-data/package.json` at 0.8.0 that way).
for path in [
    "package.json",
    "apps/web/package.json",
    "apps/desktop/package.json",
    "apps/mobile/package.json",
    "packages/nini-sdk-ts/package.json",
    "packages/nini-client-data/package.json",
]:
    first_match(path, r'"version"\s*:\s*"[^"]+"', f'"version": "{new}"')

# --- Tauri / Rust ----------------------------------------------------------
first_match("apps/desktop/src-tauri/tauri.conf.json", r'"version"\s*:\s*"[^"]+"', f'"version": "{new}"')
first_match(
    "apps/desktop/src-tauri/Cargo.toml",
    r'(?m)^version\s*=\s*"[^"]+"',
    f'version = "{new}"',
)
# Cargo.lock: only the nini-desktop package entry.
first_match(
    "apps/desktop/src-tauri/Cargo.lock",
    r'(name = "nini-desktop"\nversion = ")([^"]+)(")',
    rf'\g<1>{new}\g<3>',
    group=2,
)

# --- uv.lock: every workspace member block --------------------------------
if os.path.exists("uv.lock"):
    text = open("uv.lock", encoding="utf-8").read()
    updated = text
    for name in package_names:
        pattern = re.compile(rf'(name = "{re.escape(name)}"\nversion = ")[^"]+(")')
        updated, count = pattern.subn(rf'\g<1>{new}\g<2>', updated)
        if count:
            print(f"{'would update' if dry else 'update      '} uv.lock: {name} -> {new}")
    if updated != text:
        changed.append("uv.lock")
        if not dry:
            open("uv.lock", "w", encoding="utf-8").write(updated)

for path in sorted(set(changed)):
    print(f"@file {path}")
for path in skipped:
    print(f"@skip {path}")
PY
)"
printf '%s\n' "$EDIT_REPORT" | grep -v '^@' || true
printf '%s\n' "$EDIT_REPORT" | grep '^@skip' || true

FILES=()
while IFS= read -r rel; do
  [[ -n "$rel" ]] && FILES+=("$rel")
done < <(printf '%s\n' "$EDIT_REPORT" | sed -n 's/^@file //p')

[[ ${#FILES[@]} -gt 0 ]] || die "no files were updated (unexpected)"

# The inline editor above only knows pyproject/package.json/tauri/uv.lock. The
# manifests it does *not* know — the `__version__ = "x.y.z"` literals in
# `nini_cli/__init__.py` and `nini_service/__init__.py` — are what `nini --version`
# and `/health` report, and the release workflow's `version-check` job fails the
# run when they disagree with the tag. `bump-version.py` already owns that list
# (`--check` reports 21 files), so let it finish the job instead of keeping a
# second copy of the rules here. v0.3.1 needed a hand-written follow-up commit
# for exactly this; now nothing does.
step "version literals"
# Only the `->` rows matter: once the inline editor above has written the
# pyprojects, bump-version reports those as already-equal (`=`) and the two
# `__init__.py` literals as changing (`->`). Filter to `__init__.py` so a dry
# run (where nothing has been written yet and every file reads `->`) does not
# report all 21 manifests as a second, duplicate batch of edits.
# `|| true`: under `--dry-run` bump-version finishes by warning that the
# literals "still disagree" (it wrote nothing) and exits non-zero, and
# `set -e`/`pipefail` would take the whole script down with it.
LITERAL_FILES="$(
  if [[ $DRY_RUN -eq 1 ]]; then
    python3 scripts/bump-version.py "$NEW" --dry-run 2>/dev/null || true
  else
    python3 scripts/bump-version.py "$NEW" 2>/dev/null || true
  fi | sed -n 's/^ *-> \(.*__init__\.py\): .*/\1/p'
)"
while IFS= read -r rel; do
  [[ -n "$rel" ]] || continue
  say "update       $rel: __version__ -> $NEW"
  FILES+=("$rel")
done <<<"$LITERAL_FILES"
# In a dry run nothing was written, so this would fail by construction.
if [[ $DRY_RUN -eq 0 ]]; then
  python3 scripts/bump-version.py --check --expect "$NEW" >/dev/null \
    || die "version literals still disagree with $NEW"
fi

# --- changelog -------------------------------------------------------------
step "changelog"

LAST_TAG="$(git describe --tags --abbrev=0 --match 'v[0-9]*' 2>/dev/null || true)"
if [[ -n "$LAST_TAG" ]]; then
  RANGE="$LAST_TAG..HEAD"
  say "commits since $LAST_TAG"
else
  RANGE="HEAD"
  say "no previous tag; using all commits"
fi

ADDED=""
CHANGED=""
FIXED=""
DOCS=""
INTERNAL=""

# bash 3.2 (macOS /bin/bash) chokes on inline regexes containing `!` and
# escaped spaces, so keep them in variables and expand unquoted.
RE_FEAT='^feat(\([^\)]*\))?!?:\ (.*)$'
RE_FIX='^fix(\([^\)]*\))?!?:\ (.*)$'
RE_CHANGE='^(perf|refactor)(\([^\)]*\))?!?:\ (.*)$'
RE_DOCS='^docs(\([^\)]*\))?!?:\ (.*)$'
RE_INTERNAL='^(chore|build|ci|test|style)(\([^\)]*\))?!?:\ (.*)$'

while IFS= read -r subject; do
  [[ -z "$subject" ]] && continue
  [[ "$subject" == chore\(release\):* ]] && continue
  if [[ "$subject" =~ $RE_FEAT ]]; then
    ADDED+="- ${BASH_REMATCH[2]}"$'\n'
  elif [[ "$subject" =~ $RE_FIX ]]; then
    FIXED+="- ${BASH_REMATCH[2]}"$'\n'
  elif [[ "$subject" =~ $RE_CHANGE ]]; then
    CHANGED+="- ${BASH_REMATCH[3]}"$'\n'
  elif [[ "$subject" =~ $RE_DOCS ]]; then
    DOCS+="- ${BASH_REMATCH[2]}"$'\n'
  elif [[ "$subject" =~ $RE_INTERNAL ]]; then
    INTERNAL+="- ${BASH_REMATCH[3]}"$'\n'
  else
    INTERNAL+="- ${subject}"$'\n'
  fi
done < <(git log --no-merges --pretty=tformat:'%s' "$RANGE")

SECTION_FILE="$(mktemp "${TMPDIR:-/tmp}/nini-changelog.XXXXXX")"
trap 'rm -f "$SECTION_FILE"' EXIT

{
  printf '## [%s] - %s\n' "$NEW" "$(date +%F)"
  [[ -n "$ADDED" ]] && printf '\n### Added\n\n%s' "$ADDED"
  [[ -n "$CHANGED" ]] && printf '\n### Changed\n\n%s' "$CHANGED"
  [[ -n "$FIXED" ]] && printf '\n### Fixed\n\n%s' "$FIXED"
  [[ -n "$DOCS" ]] && printf '\n### Docs\n\n%s' "$DOCS"
  [[ -n "$INTERNAL" ]] && printf '\n### Internal\n\n%s' "$INTERNAL"
  [[ -z "$ADDED$CHANGED$FIXED$DOCS$INTERNAL" ]] && printf '\n- No user-facing changes recorded.\n'
} >"$SECTION_FILE"

say "entry preview:"
sed 's/^/  /' "$SECTION_FILE"

if [[ $DRY_RUN -eq 1 ]]; then
  say "[dry-run] would prepend this entry to CHANGELOG.md"
else
  python3 - "$SECTION_FILE" <<'PY'
import pathlib
import sys

section = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8").strip()
path = pathlib.Path("CHANGELOG.md")
header = "# Changelog\n"
existing = path.read_text(encoding="utf-8") if path.exists() else header + "\n"
if existing.startswith(header):
    rest = existing[len(header) :].lstrip("\n")
else:
    rest = existing
path.write_text(f"{header}\n{section}\n\n{rest}".rstrip("\n") + "\n", encoding="utf-8")
print("update       CHANGELOG.md")
PY
  FILES+=("CHANGELOG.md")
fi

# --- commit / tag / push ---------------------------------------------------
step "git"
if [[ $DRY_RUN -eq 1 ]]; then
  say "[dry-run] git add -- ${FILES[*]}"
  say "[dry-run] git commit -m \"chore(release): $TAG\""
  say "[dry-run] git tag -a $TAG -m \"Nini $TAG\""
  if [[ $PUSH -eq 1 ]]; then
    say "[dry-run] git push origin $BRANCH"
    say "[dry-run] git push origin $TAG"
  else
    say "[dry-run] (push disabled by --no-push)"
  fi
  step "dry-run finished — no files or git state were modified"
  say "changed files reported by the script: ${#FILES[@]}"
  exit 0
fi

git add -- "${FILES[@]}"
if git diff --cached --quiet; then
  die "nothing staged after version bump; aborting"
fi
# Anything the bump edited but listed in neither FILES nor the pre-existing
# dirty set would be left out of the release commit (v0.9.0 did exactly that
# with packages/nini-client-data/package.json). Fail loudly instead.
LEFT_BEHIND="$(
  comm -13 <(printf '%s\n' "$PRE_DIRTY" | sort) <(git diff --name-only | sort)
)"
if [[ -n "$LEFT_BEHIND" ]]; then
  die "version bump left unstaged edits (not in FILES): $(printf '%s' "$LEFT_BEHIND" | tr '\n' ' ')"
fi
git commit -m "chore(release): $TAG"
git tag -a "$TAG" -m "Nini $TAG"

if [[ $PUSH -eq 1 ]]; then
  git push origin "$BRANCH"
  git push origin "$TAG"
  say "pushed $BRANCH and $TAG"
else
  say "committed and tagged locally ($TAG); push skipped (--no-push)"
fi

# --- iOS install page (advisory: never fails the release) --------------------
# Free personal teams expire after 7 days, so publishing on every release keeps
# the phone installable. A build/upload problem must not undo a good tag: warn
# and let the human re-run scripts/ios-ota.sh.
if [[ $PUSH -eq 1 ]]; then
  step "ios ota"
  if [[ $IOS_OTA -eq 0 ]]; then
    say "skipped (--no-ios-ota)"
  elif [[ "${NINI_SKIP_IOS_OTA:-0}" = "1" ]]; then
    say "skipped (NINI_SKIP_IOS_OTA=1)"
  elif [[ -x scripts/ios-ota.sh ]]; then
    say "publishing https://nini.flygpt.cc/ios.html (advisory — a failure is a warning)"
    scripts/ios-ota.sh || say "warning: ios-ota failed; the tag is fine — re-run scripts/ios-ota.sh to retry"
  else
    say "skipped (scripts/ios-ota.sh not executable)"
  fi
fi

step "done"
say "version: $NEW"
say "tag    : $TAG"
say "next   : the release workflow builds wheels, web bundle, relay image and the macOS dmg"
