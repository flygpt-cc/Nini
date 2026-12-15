#!/usr/bin/env bash
# T784 — Android versionCode is an app.json field bumped by the packaging script.
#
#   ./scripts/android-build-stamp.test.sh
#
# Runs against a throwaway app dir (fixture app.json + generated build.gradle):
# consecutive stamps differ and increase, app.json and the generated gradle agree,
# versionName/expoversion stay 1.0.0, and --restore puts the source back.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAMP="$ROOT/scripts/android-build-stamp.sh"
FAILED=0
ok() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; FAILED=1; }
check() { if [ "$2" = "$3" ]; then ok "$1 = $2"; else fail "$1 = '$2' (want '$3')"; fi; }

FX=$(mktemp -d "${TMPDIR:-/tmp}/nini-android-stamp-test.XXXXXX")
trap 'rm -rf "$FX"' EXIT
mkdir -p "$FX/android/app"

cat > "$FX/app.json" <<'JSON'
{
  "expo": {
    "name": "Nini",
    "version": "1.0.0",
    "android": {
      "package": "cc.flygpt.nini",
      "versionCode": 1
    }
  }
}
JSON
cat > "$FX/android/app/build.gradle" <<'GRADLE'
android {
    defaultConfig {
        versionCode 1
        versionName "1.0.0"
    }
}
GRADLE

BEFORE_APP=$(shasum -a 256 "$FX/app.json" | cut -d' ' -f1)
BEFORE_GRADLE=$(shasum -a 256 "$FX/android/app/build.gradle" | cut -d' ' -f1)

NEXT=$("$STAMP" --print --app-dir "$FX")
check "--print starts at 1 -> next" "$NEXT" "2"

eval "$("$STAMP" --app-dir "$FX")"
B1=$ANDROID_BACKUP
check "first stamp version code" "$ANDROID_VERSION_CODE" "2"
check "app.json versionCode" \
  "$(python3 -c "import json;print(json.load(open('$FX/app.json'))['expo']['android']['versionCode'])")" "2"
check "build.gradle versionCode stays in lock-step" \
  "$(awk '/versionCode/{print $2; exit}' "$FX/android/app/build.gradle")" "2"
check "versionName stays 1.0.0" \
  "$(awk -F'"' '/versionName/{print $2; exit}' "$FX/android/app/build.gradle")" "1.0.0"
"$STAMP" --verify --app-dir "$FX" >/dev/null && ok "--verify accepts app.json + gradle agreement" \
  || fail "--verify rejected a matching build"
"$STAMP" --restore --app-dir "$FX" --backup-dir "$B1" >/dev/null
check "restored app.json hash" "$(shasum -a 256 "$FX/app.json" | cut -d' ' -f1)" "$BEFORE_APP"
check "restored gradle hash" "$(shasum -a 256 "$FX/android/app/build.gradle" | cut -d' ' -f1)" "$BEFORE_GRADLE"

eval "$("$STAMP" --app-dir "$FX")"
B2=$ANDROID_BACKUP
check "second stamp differs and increases" "$ANDROID_VERSION_CODE" "3"
"$STAMP" --restore --app-dir "$FX" --backup-dir "$B2" >/dev/null
check "restored app.json hash after second build" "$(shasum -a 256 "$FX/app.json" | cut -d' ' -f1)" "$BEFORE_APP"
# The state file is machine-local; drop it so the fixture ends as it began.
rm -f "$FX/.nini-android-build-state.json"

rm -rf "$B1" "$B2"
if [ "$FAILED" != "0" ]; then echo "android build stamp tests: FAILED" >&2; exit 1; fi
echo "android build stamp tests: all passed"
