#!/usr/bin/env bash
# Stamp the identity of *this* build — one step, shared by every iOS install
# channel (T1199 + T1200).
#
#   ./scripts/ios-build-stamp.sh                       # stamp; prints KEY=value
#   ./scripts/ios-build-stamp.sh --print               # next CFBundleVersion only
#   ./scripts/ios-build-stamp.sh --print --prev-build 202612121512
#   ./scripts/ios-build-stamp.sh --restore --backup-dir <dir>
#   ./scripts/ios-build-stamp.sh --verify <path/to/Nini.app>
#
# --verify checks a *built* bundle before it is uploaded (T1208): the product
# Info.plist CFBundleVersion must equal the `nini-build:<build>:<commit>` marker
# embedded in the JS bundle (`src/build-info.ts` → what Settings → 关于 shows).
# It fails on a plist stamped but JS built before the stamp (phase order wrong),
# on a mismatch, or when no marker can be found — so a TestFlight/local-xcodebuild
# artifact cannot claim a number its JS never received.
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
# T776 (chosen option b: build values live only in the product, the repository
# is never written back): the two source files are rewritten solely for the
# compile window and the caller restores them with --restore, so after a build
# `git status` is clean and the committed files stay the sentinel/baseline —
# `Info.plist` in the built product and `<build-dir>/nini-build.json` are the
# only places a build number lands permanently. --backup-dir saves the two
# source files before they are rewritten so the working tree ends byte-for-byte
# as it started.
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SELF_DIR/.." && pwd)"
APP_DIR="$ROOT/apps/mobile"
CONFIG="Release"
BUILD_DIR="ios/build"
PREV_BUILD=""
MODE="stamp"
BACKUP=""
VERIFY_APP=""

while [ $# -gt 0 ]; do
  case "$1" in
    --app-dir) APP_DIR="${2:-}"; shift 2 ;;
    --config) CONFIG="${2:-}"; shift 2 ;;
    --build-dir) BUILD_DIR="${2:-}"; shift 2 ;;
    --prev-build) PREV_BUILD="${2:-}"; shift 2 ;;
    --backup-dir) BACKUP="${2:-}"; shift 2 ;;
    --verify) MODE="verify"; VERIFY_APP="${2:-}"; shift 2 ;;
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
# --verify: the built product's Info.plist and the JS bundle must agree (T1208)
# ---------------------------------------------------------------------------
if [ "$MODE" = "verify" ]; then
  [ -n "$VERIFY_APP" ] || die "--verify needs the built Nini.app path"
  [ -d "$VERIFY_APP" ] || die "--verify: '$VERIFY_APP' is not a built .app directory"
  PRODUCT_PLIST="$VERIFY_APP/Info.plist"
  [ -f "$PRODUCT_PLIST" ] || die "--verify: no Info.plist in $VERIFY_APP"

  PRODUCT_BUILD=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$PRODUCT_PLIST" 2>/dev/null || true)
  if [ -z "$PRODUCT_BUILD" ]; then
    PRODUCT_BUILD=$(python3 - "$PRODUCT_PLIST" <<'PY'
import plistlib
import sys

with open(sys.argv[1], "rb") as handle:
    print(plistlib.load(handle).get("CFBundleVersion", ""))
PY
    )
  fi
  [ -n "$PRODUCT_BUILD" ] || die "--verify: cannot read CFBundleVersion from $PRODUCT_PLIST"

  BUNDLE=""
  for candidate in "$VERIFY_APP/main.jsbundle" "$VERIFY_APP/main.jsbundle.hbc" "$VERIFY_APP"/main.jsbundle.*; do
    if [ -f "$candidate" ]; then BUNDLE="$candidate"; break; fi
  done
  [ -n "$BUNDLE" ] || die "--verify: no JS bundle (main.jsbundle) in $VERIFY_APP — cannot prove what 'About' shows"

  # A build phase ordered *after* 'Bundle React Native code and images' stamps
  # its own source but not what Metro bundled: the plist is new, the JS marker
  # is the sentinel. Compare the marker inside the artifact, never the source.
  MARKER=$(python3 - "$BUNDLE" "$ROOT" <<'PY'
import re
import subprocess
import sys

bundle, root = sys.argv[1], sys.argv[2]
data = open(bundle, "rb").read()


def git(*args):
    try:
        proc = subprocess.run(
            ["git", "-C", root, *args], capture_output=True, text=True
        )
    except OSError:
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout.strip()


def resolve_commit(run):
    """Trim the hex run to the real short sha (EVAL-20261215-048).

    Hermes packs strings back-to-back with no delimiter, so the marker's
    next-string neighbour can look like extra hex digits
    ('...:e6436c3b' + 'ad-type...' -> 'e6436c3bad'). A short sha is a prefix
    of a commit object in git: prefer the prefix whose canonical abbreviation
    is itself, else the longest prefix git will resolve, else the current
    HEAD's abbreviation length.
    """
    resolvable = []
    for length in range(min(len(run), 12), 6, -1):
        candidate = run[:length]
        full = git("rev-parse", "--verify", "--quiet", candidate + "^{commit}")
        if full is None:
            continue
        if git("rev-parse", "--short", full) == candidate:
            return candidate
        resolvable.append(candidate)
    if resolvable:
        return resolvable[0]
    head = git("rev-parse", "--short", "HEAD") or ""
    if len(head) >= 7 and len(run) > len(head):
        return run[:len(head)]
    return run


found = []
pattern = rb"nini-build:(dev|[0-9]{12}):((?:[0-9a-f]{7,12}(?:-dirty)?)|unknown)"
for match in re.finditer(pattern, data):
    build = match.group(1).decode("ascii")
    commit = match.group(2).decode("ascii")
    if commit != "unknown":
        dirty = commit.endswith("-dirty")
        if dirty:
            commit = commit[: -len("-dirty")]
        commit = resolve_commit(commit) + ("-dirty" if dirty else "")
    pair = (build, commit)
    if pair not in found:
        found.append(pair)
if not found:
    print("MISSING")
elif len(found) > 1:
    print("AMBIGUOUS:" + ",".join(f"{b}@{c}" for b, c in found))
else:
    print(f"{found[0][0]} {found[0][1]}")
PY
  )
  case "$MARKER" in
    MISSING)
      die "--verify: no nini-build marker in $BUNDLE — the JS bundle was built without src/build-info.ts's stamp (expected build $PRODUCT_BUILD)" ;;
    AMBIGUOUS:*)
      die "--verify: multiple build markers in $BUNDLE (${MARKER#AMBIGUOUS:}) — cannot tell which JS the app loads" ;;
  esac
  JS_BUILD=${MARKER%% *}
  JS_COMMIT=${MARKER#* }
  if [ "$JS_BUILD" = "dev" ]; then
    die "--verify: Info.plist says CFBundleVersion=$PRODUCT_BUILD but the JS bundle is the unstamped sentinel (nini-build:dev:unknown) — the stamp ran after 'Bundle React Native code and images' or was skipped; About would show 未标注/未知"
  fi
  if [ "$JS_BUILD" != "$PRODUCT_BUILD" ]; then
    die "--verify: Info.plist CFBundleVersion=$PRODUCT_BUILD != bundled JS build $JS_BUILD ($JS_COMMIT) — build phase order is wrong or a stale bundle was shipped"
  fi
  printf 'verified build %s (commit %s): Info.plist and bundled JS agree\n' "$PRODUCT_BUILD" "$JS_COMMIT"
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

/**
 * Machine-checkable identity embedded in the JS bundle. It is an ordinary
 * string literal, so it survives Metro/Hermes into the built artifact and
 * \`scripts/ios-build-stamp.sh --verify <Nini.app>\` can compare it with the
 * product Info.plist before upload (T1208).
 */
export const BUILD_STAMP_MARKER = 'nini-build:$BUILD_NUMBER:$COMMIT_SHORT';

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
