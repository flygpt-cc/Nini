#!/usr/bin/env bash
# T1199 / T1200 — the build stamp is one step, it says what this build *is*, and
# two builds never carry the same number.
#
#   ./scripts/ios-build-stamp.test.sh
#
# Everything here runs on a throwaway copy of the three files the stamp owns, so
# no Xcode, no device and no change to this repository is involved: the real
# apps/mobile tree is never touched.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAMP="$ROOT/scripts/ios-build-stamp.sh"
FAILED=0

ok() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; FAILED=1; }
check() { # check <description> <got> <want>
  if [ "$2" = "$3" ]; then ok "$1 = $2"; else fail "$1 = '$2' (want '$3')"; fi
}

FX=$(mktemp -d "${TMPDIR:-/tmp}/nini-stamp-test.XXXXXX")
trap 'rm -rf "$FX"' EXIT
mkdir -p "$FX/src" "$FX/ios/Nini"

cat > "$FX/app.json" <<'EOF'
{
  "expo": {
    "name": "Nini",
    "version": "1.0.0",
    "ios": {
      "bundleIdentifier": "cc.flygpt.nini",
      "buildNumber": "202601010000"
    }
  }
}
EOF

# The sentinel the repository commits (T1199).
cat > "$FX/src/build-info.ts" <<'EOF'
export interface BuildInfo {
  version: string;
  build: string;
  commit: string;
}

export const UNSTAMPED_BUILD = 'dev';
export const UNKNOWN_COMMIT = 'unknown';

export const BUILD_INFO: BuildInfo = {
  version: '1.0.0',
  build: 'dev',
  commit: 'unknown',
};
EOF

# What `expo prebuild` writes into the generated project before the stamp runs.
cat > "$FX/ios/Nini/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleVersion</key>
	<string>202601010000</string>
</dict>
</plist>
EOF

BEFORE_APP=$(shasum -a 256 "$FX/app.json" | cut -d' ' -f1)
BEFORE_INFO=$(shasum -a 256 "$FX/src/build-info.ts" | cut -d' ' -f1)

# ---- 1. --print is the same number the build would use, and it is a stamp ----
N1=$("$STAMP" --print --app-dir "$FX" --build-dir ios/build)
case "$N1" in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) ok "--print is a 12-digit UTC stamp ($N1)" ;;
  *) fail "--print returned '$N1', not 12 digits" ;;
esac
[ "$N1" -ge 202601010000 ] && ok "--print is above app.json's baseline" \
  || fail "--print ($N1) went below app.json's 202601010000"

# ---- 2. never repeat: a number at or above the clock bumps past it -----------
N_FUTURE=$("$STAMP" --print --app-dir "$FX" --build-dir ios/build --prev-build 209901010000)
check "--prev-build 209901010000 (already ahead of the clock) bumps to" "$N_FUTURE" "209901010001"

# ---- 3. stamp writes one value into all three places ------------------------
eval "$("$STAMP" --app-dir "$FX" --build-dir ios/build --config Release)"
BACKUP1=$BUILD_BACKUP
check "stamp picked --print's number" "$BUILD_NUMBER" "$N1"
check "app.json ios.buildNumber" \
  "$(python3 -c "import json,sys;print(json.load(open('$FX/app.json'))['expo']['ios']['buildNumber'])")" \
  "$BUILD_NUMBER"
check "Info.plist CFBundleVersion" \
  "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$FX/ios/Nini/Info.plist")" \
  "$BUILD_NUMBER"
check "src/build-info.ts BUILD_INFO.build" \
  "$(sed -n "s/^  build: '\([^']*\)',$/\1/p" "$FX/src/build-info.ts")" \
  "$BUILD_NUMBER"
COMMIT_IN_FILE=$(sed -n "s/^  commit: '\([^']*\)',$/\1/p" "$FX/src/build-info.ts")
case "$COMMIT_IN_FILE" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) ok "commit came from git ($COMMIT_IN_FILE)" ;;
  *) fail "commit in build-info.ts is '$COMMIT_IN_FILE', not a git sha" ;;
esac
check "stamp reported the same commit to the caller" "$BUILD_COMMIT_SHORT" "$COMMIT_IN_FILE"
check "expo.version was not touched" \
  "$(python3 -c "import json;print(json.load(open('$FX/app.json'))['expo']['version'])")" \
  "1.0.0"
[ -f "$FX/ios/build/nini-build.json" ] && ok "the product record exists (nini-build.json)" \
  || fail "no nini-build.json for --skip-build to read"

# ---- 4. --restore puts the sources back, byte for byte ----------------------
"$STAMP" --restore --app-dir "$FX" --backup-dir "$BACKUP1" >/dev/null
check "restored app.json hash" "$(shasum -a 256 "$FX/app.json" | cut -d' ' -f1)" "$BEFORE_APP"
check "restored build-info.ts hash" "$(shasum -a 256 "$FX/src/build-info.ts" | cut -d' ' -f1)" "$BEFORE_INFO"

# ---- 5. a second build, same minute, same commit, gets a *different* number --
eval "$("$STAMP" --app-dir "$FX" --build-dir ios/build --config Debug)"
BACKUP2=$BUILD_BACKUP
if [ "$BUILD_NUMBER" -gt "$N1" ]; then
  ok "second run in the same minute moved $N1 -> $BUILD_NUMBER"
else
  fail "second run reused '$BUILD_NUMBER' (was '$N1') — iOS would treat it as already installed"
fi
check "the second run stamped the label with its own number" \
  "$(sed -n "s/^  build: '\([^']*\)',$/\1/p" "$FX/src/build-info.ts")" \
  "$BUILD_NUMBER"
"$STAMP" --restore --app-dir "$FX" --backup-dir "$BACKUP2" >/dev/null
check "restored again" "$(shasum -a 256 "$FX/src/build-info.ts" | cut -d' ' -f1)" "$BEFORE_INFO"

if [ "$FAILED" != "0" ]; then
  echo "build stamp tests: FAILED" >&2
  exit 1
fi
echo "build stamp tests: all passed"
