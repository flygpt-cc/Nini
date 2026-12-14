#!/usr/bin/env bash
# Stamp the identity of *this* build — one step, shared by every iOS install
# channel (T1199 + T1200).
#
#   ./scripts/ios-build-stamp.sh                       # stamp; prints KEY=value
#   ./scripts/ios-build-stamp.sh --print               # next CFBundleVersion only
#   ./scripts/ios-build-stamp.sh --print --prev-build 202612121512
#   ./scripts/ios-build-stamp.sh --restore --backup-dir <dir>
#
# Why one script: T757 stamped the build number inside scripts/ios-ota.sh only,
# so ./scripts/ios-device.sh installed a package whose CFBundleVersion came from
# whatever app.json happened to hold — a number from an older, unrelated build.
# The stamping now lives here and both channels call it before they compile
# (Release *and* Debug: a Debug package with a stale number is the same lie).
#
# It writes the same value into the three places a build is asked about:
#
#   apps/mobile/app.json           ios.buildNumber   (expo.version is never touched)
#   apps/mobile/ios/Nini/Info.plist  CFBundleVersion  (the built binary's number)
#   apps/mobile/src/build-info.ts  BUILD_INFO.build   (what Settings → 关于 shows)
#
# …plus two records that let the number keep going up and let --skip-build
# answer honestly, both of which stay out of git:
#
#   apps/mobile/.nini-build-state.json   last stamp (any channel) — monotonic base
#   apps/mobile/<build-dir>/nini-build.json   what this product was built from
#
# The commit is read from git at stamp time (`git rev-parse --short HEAD`, with a
# `-dirty` suffix when the tree has uncommitted changes). Nothing about the build
# is ever committed back: the repository keeps the sentinel `dev` / `unknown`
# (see src/build-info.ts), so a package built by plain `xcodebuild` says
# "unstamped" instead of showing a number that belongs to somebody else's build.
#
# --backup-dir saves the two source files before they are rewritten; the caller
# restores them with --restore so the working tree ends exactly as it started.
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SELF_DIR/.." && pwd)"
APP_DIR="$ROOT/apps/mobile"
CONFIG="Release"
BUILD_DIR="ios/build"
PREV_BUILD=""
MODE="stamp"
BACKUP=""

while [ $# -gt 0 ]; do
  case "$1" in
    --app-dir) APP_DIR="${2:-}"; shift 2 ;;
    --config) CONFIG="${2:-}"; shift 2 ;;
    --build-dir) BUILD_DIR="${2:-}"; shift 2 ;;
    --prev-build) PREV_BUILD="${2:-}"; shift 2 ;;
    --backup-dir) BACKUP="${2:-}"; shift 2 ;;
    --print) MODE="print"; shift ;;
    --restore) MODE="restore"; shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

die() { printf 'ios-build-stamp: %s\n' "$*" >&2; exit 1; }

command -v python3 >/dev/null || die "python3 is required"
[ -f "$APP_DIR/app.json" ] || die "no app.json at $APP_DIR"
[ -f "$APP_DIR/src/build-info.ts" ] || die "no src/build-info.ts at $APP_DIR"

APP_JSON="$APP_DIR/app.json"
BUILD_INFO="$APP_DIR/src/build-info.ts"
PLIST="$APP_DIR/ios/Nini/Info.plist"
STATE="$APP_DIR/.nini-build-state.json"
MANIFEST="$APP_DIR/$BUILD_DIR/nini-build.json"

read -r VERSION CURRENT_BUILD_NUMBER <<<"$(python3 - "$APP_JSON" <<'PY'
import json
import sys

expo = json.load(open(sys.argv[1], encoding="utf-8"))["expo"]
print(expo["version"], expo.get("ios", {}).get("buildNumber", "0"))
PY
)"

# ---------------------------------------------------------------------------
# --restore: put the two rewritten source files back, byte for byte.
# ---------------------------------------------------------------------------
restore_files() {
  [ -n "$BACKUP" ] || die "--restore needs --backup-dir"
  [ -d "$BACKUP" ] || die "--restore: backup dir '$BACKUP' does not exist"
  cp "$BACKUP/app.json" "$APP_JSON"
  cp "$BACKUP/build-info.ts" "$BUILD_INFO"
}

if [ "$MODE" = "restore" ]; then
  restore_files
  printf 'restored %s and %s\n' "$APP_JSON" "$BUILD_INFO"
  exit 0
fi

# ---------------------------------------------------------------------------
# The next CFBundleVersion (moved here verbatim from scripts/ios-ota.sh, T757)
# ---------------------------------------------------------------------------
# A UTC YYYYMMDDHHMM stamp, which Apple accepts as an integer string. It must be
# strictly greater than the previous one, otherwise iOS may treat a fresh upload
# as "already installed" and keep the old binary. A second build in the same
# minute therefore bumps the minute instead of repeating the number.
next_build_number() {
  local prev candidate
  prev=$(printf '%s' "${1:-0}" | tr -cd '0-9')
  [ -n "$prev" ] || prev=0
  candidate=$(date -u +%Y%m%d%H%M)
  if [ "$candidate" -le "$prev" ]; then
    candidate=$(python3 - "$prev" <<'PY'
import datetime
import sys

prev = sys.argv[1]
try:
    base = datetime.datetime.strptime(prev, "%Y%m%d%H%M")
except ValueError:
    base = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
print((base + datetime.timedelta(minutes=1)).strftime("%Y%m%d%H%M"))
PY
    )
  fi
  printf '%s' "$candidate"
}

# Highest number any previous build left behind: app.json's committed baseline,
# the last stamp on this machine (any channel, survives `expo prebuild --clean`),
# and every product still sitting in the build dir.
previous_build_number() {
  local best candidate
  best=$(printf '%s' "${CURRENT_BUILD_NUMBER:-0}" | tr -cd '0-9')
  [ -n "$best" ] || best=0

  if [ -f "$STATE" ]; then
    candidate=$(python3 - "$STATE" <<'PY'
import json
import sys

try:
    print(json.load(open(sys.argv[1], encoding="utf-8")).get("build", ""))
except Exception:
    pass
PY
    )
    candidate=$(printf '%s' "$candidate" | tr -cd '0-9')
    [ -n "$candidate" ] && [ "$candidate" -gt "$best" ] && best=$candidate
  fi

  local plist value
  for plist in "$APP_DIR/$BUILD_DIR"/Build/Products/*/Nini.app/Info.plist; do
    [ -f "$plist" ] || continue
    value=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$plist" 2>/dev/null | tr -cd '0-9' || true)
    [ -n "$value" ] || continue
    [ "$value" -gt "$best" ] && best=$value
  done

  candidate=$(printf '%s' "${PREV_BUILD:-0}" | tr -cd '0-9')
  [ -n "$candidate" ] && [ "$candidate" -gt "$best" ] && best=$candidate

  printf '%s' "$best"
}

if [ "$MODE" = "print" ]; then
  # Test seam: the same function the real build uses, with no write and no build.
  printf '%s\n' "$(next_build_number "$(previous_build_number)")"
  exit 0
fi

# ---------------------------------------------------------------------------
# What commit is this?
# ---------------------------------------------------------------------------
# `-dirty` is part of the answer, not noise: a number that names a commit the
# tree no longer matches would be the same kind of lie as the stale SHA T1199
# removes. It is computed *before* the stamp writes anything.
COMMIT_FULL=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)
COMMIT_SHORT=$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || true)
if [ -n "$COMMIT_SHORT" ]; then
  if [ -n "$(git -C "$ROOT" status --porcelain --untracked-files=no 2>/dev/null || true)" ]; then
    COMMIT_SHORT="$COMMIT_SHORT-dirty"
    COMMIT_FULL="$COMMIT_FULL-dirty"
  fi
else
  # Not a git checkout (a tarball, a CI export): say so instead of guessing.
  COMMIT_SHORT="unknown"
  COMMIT_FULL="unknown"
fi

BUILD_NUMBER=$(next_build_number "$(previous_build_number)")

# ---------------------------------------------------------------------------
# Write the three places + the two records
# ---------------------------------------------------------------------------
if [ -z "$BACKUP" ]; then
  BACKUP=$(mktemp -d "${TMPDIR:-/tmp}/nini-stamp.XXXXXX")
  MADE_BACKUP=1
fi
mkdir -p "$BACKUP"
cp "$APP_JSON" "$BACKUP/app.json"
cp "$BUILD_INFO" "$BACKUP/build-info.ts"

# Only ios.buildNumber is rewritten; expo.version is pinned to the 软著 V1.0
# filing and the script refuses to continue if that would ever change.
python3 - "$APP_JSON" "$BUILD_NUMBER" <<'PY'
import json
import re
import sys

path, build = sys.argv[1], sys.argv[2]
text = open(path, encoding="utf-8").read()
new, count = re.subn(
    r'("buildNumber"[ \t]*:[ \t]*)"[^"]*"',
    lambda m: f'{m.group(1)}"{build}"',
    text,
    count=1,
)
if count != 1:
    raise SystemExit(f"app.json: expected one ios.buildNumber, found {count}")
if json.loads(new)["expo"]["version"] != json.loads(text)["expo"]["version"]:
    raise SystemExit("app.json: refusing to change expo.version (pinned to 1.0.0)")
with open(path, "w", encoding="utf-8") as handle:
    handle.write(new)
PY

# The product's Info.plist must carry the number even when ios/ was prebuilt from
# an older app.json (expo prebuild writes a literal CFBundleVersion there). A
# build without this script keeps whatever prebuild produced — and then the
# About row says "unstamped" instead of showing that number as its own.
if [ -f "$PLIST" ]; then
  if /usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$PLIST" >/dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $BUILD_NUMBER" "$PLIST" \
      || die "cannot set CFBundleVersion in $PLIST"
  else
    /usr/libexec/PlistBuddy -c "Add :CFBundleVersion string $BUILD_NUMBER" "$PLIST" \
      || die "cannot add CFBundleVersion to $PLIST"
  fi
fi

# The About row reads this module; it has to exist before Metro bundles the JS.
# No imports on purpose: scripts/build-info.test.mjs imports it with type
# stripping and asserts the *committed* file is the sentinel below.
cat > "$BUILD_INFO" <<EOF
/**
 * Which build this binary is — stamped by scripts/ios-build-stamp.sh, never
 * hand-edited.
 *
 * Both install channels (scripts/ios-ota.sh, scripts/ios-device.sh) call that
 * script before they compile, and it rewrites the BUILD_INFO object below with
 * the same number it stamps into the product Info.plist (CFBundleVersion) and
 * apps/mobile/app.json (ios.buildNumber), plus the short git commit it read at
 * that moment (T1199/T1200).
 *
 * The committed values are the *sentinel* — 'dev' / 'unknown' — because a
 * committed number is stale by definition: it is what the next build must not
 * inherit (the 202612121512 / 68173d89 pair, commit 85256932). A bundle built
 * without the stamp script therefore says "unstamped / unknown" in About rather
 * than showing a real-looking number that belongs to an older build.
 *
 * No React Native imports on purpose: scripts/build-info.test.mjs imports this
 * module directly with node's type stripping.
 */

export interface BuildInfo {
  /** app.json expo.version — the 软著 V1.0 display version (1.0.0). */
  version: string;
  /** Product CFBundleVersion: 12-digit UTC stamp, monotonic. */
  build: string;
  /** Short git commit this bundle was built from ('<sha>' or '<sha>-dirty'). */
  commit: string;
}

/** Sentinel written by the repository, replaced by the stamp at build time. */
export const UNSTAMPED_BUILD = 'dev';
export const UNKNOWN_COMMIT = 'unknown';

export const BUILD_INFO: BuildInfo = {
  version: '$VERSION',
  build: '$BUILD_NUMBER',
  commit: '$COMMIT_SHORT',
};

/** About-row copy, with the sentinel rendered as words instead of a number. */
export interface AboutCopy {
  unstamped: string;
  unknown: string;
}

/**
 * The three strings the About row prints. A type alias (not an interface) so it
 * is assignable to i18n's \`Record<string, string | number>\` parameter bag.
 */
export type AboutFacts = {
  version: string;
  build: string;
  commit: string;
};

export function aboutFacts(info: BuildInfo, copy: AboutCopy): AboutFacts {
  return {
    version: info.version,
    build: info.build === UNSTAMPED_BUILD ? copy.unstamped : info.build,
    commit: info.commit === UNKNOWN_COMMIT ? copy.unknown : info.commit,
  };
}
EOF

python3 - "$STATE" "$BUILD_NUMBER" "$COMMIT_SHORT" "$COMMIT_FULL" "$CONFIG" <<'PY'
import datetime
import json
import sys

path, build, short, full, config = sys.argv[1:6]
record = {
    "build": build,
    "commit_short": short,
    "commit_full": full,
    "config": config,
    "at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(record, handle, indent=2)
    handle.write("\n")
PY

mkdir -p "$(dirname "$MANIFEST")"
python3 - "$MANIFEST" "$BUILD_NUMBER" "$COMMIT_SHORT" "$COMMIT_FULL" "$CONFIG" "$VERSION" <<'PY'
import datetime
import json
import sys

path, build, short, full, config, version = sys.argv[1:7]
record = {
    "version": version,
    "build": build,
    "commit_short": short,
    "commit_full": full,
    "config": config,
    "stamped_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(record, handle, indent=2)
    handle.write("\n")
PY

# Machine-readable only: callers do `eval "$(ios-build-stamp.sh …)"`.
printf 'BUILD_VERSION=%q\n' "$VERSION"
printf 'BUILD_NUMBER=%q\n' "$BUILD_NUMBER"
printf 'BUILD_COMMIT_SHORT=%q\n' "$COMMIT_SHORT"
printf 'BUILD_COMMIT_FULL=%q\n' "$COMMIT_FULL"
printf 'BUILD_BACKUP=%q\n' "$BACKUP"
printf 'BUILD_MANIFEST=%q\n' "$MANIFEST"
[ "${MADE_BACKUP:-0}" = "1" ] && printf 'BUILD_BACKUP_TEMP=1\n' || true
exit 0
