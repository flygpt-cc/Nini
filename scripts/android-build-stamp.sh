#!/usr/bin/env bash
# Stamp a monotonic Android `versionCode` (T784).
#
#   ./scripts/android-build-stamp.sh                 # bump app.json + generated gradle
#   ./scripts/android-build-stamp.sh --print         # next versionCode, write nothing
#   ./scripts/android-build-stamp.sh --restore --backup-dir <dir>
#   ./scripts/android-build-stamp.sh --verify [--gradle path/to/app/build.gradle]
#
# Why a separate counter: iOS uses a 12-digit UTC timestamp as CFBundleVersion
# (scripts/ios-build-stamp.sh), while Android/Play expects a positive integer
# `versionCode` that strictly increases per upload. Counting `+1` from the
# committed `expo.android.versionCode` (taking the machine-local state file into
# account) keeps it an independent, explicit series: an iOS build never burns an
# Android versionCode, and Play's "must be higher than the previous upload" rule
# holds without touching the pinned display version (`expo.version` = 1.0.0,
# which expo prebuild writes as Android `versionName`, 软著 V1.0 filing).
#
# Where it writes:
#   apps/mobile/app.json               expo.android.versionCode (never expo.version)
#   apps/mobile/android/app/build.gradle  versionCode <n> (when prebuild has run)
#   apps/mobile/.nini-android-build-state.json  last stamped value (machine-local)
#
# The generated `android/` tree is gitignored; when it exists, its
# build.gradle is updated in lock-step so `expo prebuild -p android` and the
# packaged artifact never disagree. `--backup-dir` saves app.json (and gradle)
# so callers can restore the source tree after a packaging run (`--restore`).
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SELF_DIR/.." && pwd)"
APP_DIR="$ROOT/apps/mobile"
MODE="stamp"
BACKUP=""
VERIFY_GRADLE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --app-dir) APP_DIR="${2:-}"; shift 2 ;;
    --backup-dir) BACKUP="${2:-}"; shift 2 ;;
    --print) MODE="print"; shift ;;
    --restore) MODE="restore"; shift ;;
    --verify) MODE="verify"; shift ;;
    --gradle) VERIFY_GRADLE="${2:-}"; shift 2 ;;
    -h|--help) awk 'NR > 1 && /^#/ { print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

die() { printf 'android-build-stamp: %s\n' "$*" >&2; exit 1; }
command -v python3 >/dev/null || die "python3 is required"

APP_JSON="$APP_DIR/app.json"
GRADLE="$APP_DIR/android/app/build.gradle"
STATE="$APP_DIR/.nini-android-build-state.json"
[ -f "$APP_JSON" ] || die "no app.json at $APP_DIR"

read -r VERSION CURRENT <<<"$(python3 - "$APP_JSON" <<'PY'
import json
import sys

expo = json.load(open(sys.argv[1], encoding="utf-8"))["expo"]
value = expo.get("android", {}).get("versionCode")
if not isinstance(value, int) or isinstance(value, bool) or value < 1:
    raise SystemExit("app.json: expo.android.versionCode must be a positive integer (T784)")
print(expo["version"], value)
PY
)"

if [ "$MODE" = "restore" ]; then
  [ -n "$BACKUP" ] || die "--restore needs --backup-dir"
  [ -d "$BACKUP" ] || die "--restore: backup dir '$BACKUP' does not exist"
  cp "$BACKUP/app.json" "$APP_JSON"
  if [ -f "$BACKUP/build.gradle" ] && [ -f "$GRADLE" ]; then
    cp "$BACKUP/build.gradle" "$GRADLE"
  fi
  printf 'restored %s\n' "$APP_JSON"
  exit 0
fi

if [ "$MODE" = "verify" ]; then
  gradle="${VERIFY_GRADLE:-$GRADLE}"
  [ -f "$gradle" ] || die "--verify: no build.gradle at $gradle"
  built=$(python3 - "$gradle" <<'PY'
import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()
matches = re.findall(r"(?m)^\s*versionCode\s+(\d+)\s*$", text)
print(matches[0] if len(matches) == 1 else "")
PY
  )
  [ -n "$built" ] || die "--verify: expected one 'versionCode <n>' in $gradle"
  if [ "$built" != "$CURRENT" ]; then
    die "--verify: build.gradle versionCode=$built != app.json android.versionCode=$CURRENT"
  fi
  version_name=$(python3 - "$gradle" <<'PY'
import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()
m = re.search(r'(?m)^\s*versionName\s+"([^"]*)"', text)
print(m.group(1) if m else "")
PY
  )
  if [ -n "$version_name" ] && [ "$version_name" != "$VERSION" ]; then
    die "--verify: build.gradle versionName=$version_name != pinned expo.version=$VERSION"
  fi
  printf 'verified android versionCode %s (versionName %s)\n' "$CURRENT" "$VERSION"
  exit 0
fi

previous() {
  local best="$CURRENT" candidate
  if [ -f "$STATE" ]; then
    candidate=$(python3 - "$STATE" <<'PY'
import json
import sys

try:
    print(json.load(open(sys.argv[1], encoding="utf-8")).get("versionCode", 0))
except Exception:
    print(0)
PY
    )
    if [ "$candidate" -gt "$best" ] 2>/dev/null; then best="$candidate"; fi
  fi
  if [ -f "$GRADLE" ]; then
    candidate=$(python3 - "$GRADLE" <<'PY'
import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()
m = re.search(r"(?m)^\s*versionCode\s+(\d+)\s*$", text)
print(m.group(1) if m else 0)
PY
    )
    if [ "$candidate" -gt "$best" ] 2>/dev/null; then best="$candidate"; fi
  fi
  printf '%s' "$best"
}

if [ "$MODE" = "print" ]; then
  printf '%s\n' "$(( $(previous) + 1 ))"
  exit 0
fi

NEXT=$(( $(previous) + 1 ))
if [ -z "$BACKUP" ]; then
  BACKUP=$(mktemp -d "${TMPDIR:-/tmp}/nini-android-stamp.XXXXXX")
  MADE_BACKUP=1
fi
mkdir -p "$BACKUP"
cp "$APP_JSON" "$BACKUP/app.json"
[ -f "$GRADLE" ] && cp "$GRADLE" "$BACKUP/build.gradle"

python3 - "$APP_JSON" "$NEXT" <<'PY'
import json
import re
import sys

path, next_code = sys.argv[1], sys.argv[2]
text = open(path, encoding="utf-8").read()
new, count = re.subn(
    r'("versionCode"[ \t]*:[ \t]*)\d+',
    lambda m: f"{m.group(1)}{next_code}",
    text,
    count=1,
)
if count != 1:
    raise SystemExit(f"app.json: expected one android.versionCode, found {count}")
before, after = json.loads(text), json.loads(new)
if before["expo"]["version"] != after["expo"]["version"]:
    raise SystemExit("app.json: refusing to change expo.version (pinned to 1.0.0)")
if before["expo"]["android"]["package"] != after["expo"]["android"]["package"]:
    raise SystemExit("app.json: refusing to change android.package")
with open(path, "w", encoding="utf-8") as handle:
    handle.write(new)
PY

if [ -f "$GRADLE" ]; then
  python3 - "$GRADLE" "$NEXT" <<'PY'
import re
import sys

path, next_code = sys.argv[1], sys.argv[2]
text = open(path, encoding="utf-8").read()
new, count = re.subn(r"(?m)^(\s*versionCode\s+)\d+(\s*)$", lambda m: f"{m.group(1)}{next_code}{m.group(2)}", text, count=1)
if count != 1:
    raise SystemExit(f"build.gradle: expected one versionCode line, found {count}")
with open(path, "w", encoding="utf-8") as handle:
    handle.write(new)
PY
fi

python3 - "$STATE" "$NEXT" "$VERSION" <<'PY'
import datetime
import json
import sys

path, version_code, version_name = sys.argv[1:4]
record = {
    "versionCode": int(version_code),
    "versionName": version_name,
    "at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(record, handle, indent=2)
    handle.write("\n")
PY

printf 'ANDROID_VERSION_CODE=%q\n' "$NEXT"
printf 'ANDROID_VERSION_NAME=%q\n' "$VERSION"
printf 'ANDROID_BACKUP=%q\n' "$BACKUP"
[ "${MADE_BACKUP:-0}" = "1" ] && printf 'ANDROID_BACKUP_TEMP=1\n' || true
exit 0
