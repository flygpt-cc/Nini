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
MARKER_IN_FILE=$(sed -n "s/^export const BUILD_STAMP_MARKER = '\([^']*\)'.*$/\1/p" "$FX/src/build-info.ts")
check "bundle marker carries the same build" "$MARKER_IN_FILE" "nini-build:$BUILD_NUMBER:$BUILD_COMMIT_SHORT"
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

# ---- 4. --verify: plist and bundled JS must carry the same build (T1208) ----
APP="$FX/Nini.app"
mkdir -p "$APP"
cp "$FX/ios/Nini/Info.plist" "$APP/Info.plist"
printf 'prelude function x(){return "nini-build:%s:%s"} more' "$BUILD_NUMBER" "$BUILD_COMMIT_SHORT" > "$APP/main.jsbundle"

"$STAMP" --verify "$APP" --app-dir "$FX" --build-dir ios/build > "$FX/verify-ok.log" 2>&1 \
  && ok "--verify accepts matching Info.plist + bundled JS marker" \
  || fail "--verify rejected a matching product: $(cat "$FX/verify-ok.log")"

# Wrong phase order: the plist is stamped but the JS bundle was built from the
# pre-stamp sentinel (About would show 未标注/未知) → must fail, not pass.
printf 'sentinel nini-build:dev:unknown bundle' > "$APP/main.jsbundle"
if "$STAMP" --verify "$APP" --app-dir "$FX" --build-dir ios/build > "$FX/verify-sentinel.log" 2>&1; then
  fail "--verify passed a plist-new / JS-sentinel product (wrong phase order)"
else
  grep -q "unstamped sentinel" "$FX/verify-sentinel.log" \
    && ok "--verify fails plist-stamped / JS-sentinel (wrong order): $(tail -1 "$FX/verify-sentinel.log")" \
    || fail "--verify failed without naming the sentinel: $(cat "$FX/verify-sentinel.log")"
fi

# Stale JS: an older stamped number in the bundle than in the plist.
printf 'old nini-build:202601010000:oldsha bundle' > "$APP/main.jsbundle"
if "$STAMP" --verify "$APP" --app-dir "$FX" --build-dir ios/build > "$FX/verify-stale.log" 2>&1; then
  fail "--verify passed mismatched plist vs bundled JS"
else
  ok "--verify fails plist $BUILD_NUMBER != bundled JS 202601010000"
fi

# No marker at all in the bundle cannot be proven.
printf 'no marker here' > "$APP/main.jsbundle"
if "$STAMP" --verify "$APP" --app-dir "$FX" --build-dir ios/build > "$FX/verify-missing.log" 2>&1; then
  fail "--verify passed a bundle with no nini-build marker"
else
  ok "--verify fails a bundle with no marker"
fi

# The real JS bundle is required — an empty app dir is not a pass.
mkdir -p "$FX/NoBundle.app"
cp "$FX/ios/Nini/Info.plist" "$FX/NoBundle.app/Info.plist"
if "$STAMP" --verify "$FX/NoBundle.app" --app-dir "$FX" --build-dir ios/build > "$FX/verify-nobundle.log" 2>&1; then
  fail "--verify passed without a main.jsbundle"
else
  ok "--verify fails when no JS bundle is present"
fi

# ---- 4b. EVAL-20261215-048: Hermes string table packs strings back-to-back, so
# the marker is immediately followed by the next string's characters. The
# commit must be the git short sha, not the greedy hex run across that boundary.
HEAD_SHORT=$(git -C "$ROOT" rev-parse --short HEAD)
EXPECTED_VERIFY="verified build $BUILD_NUMBER (commit $HEAD_SHORT): Info.plist and bundled JS agree"
printf 'hermes nini-build:%s:%sad-typeachpuffinishRenderingHooks' "$BUILD_NUMBER" "$HEAD_SHORT" > "$APP/main.jsbundle"
if "$STAMP" --verify "$APP" --app-dir "$FX" --build-dir ios/build > "$FX/verify-hermes-boundary.log" 2>&1; then
  check "EVAL-048 Hermes boundary: commit stays git HEAD short sha (not ...ad)" \
    "$(tail -1 "$FX/verify-hermes-boundary.log")" "$EXPECTED_VERIFY"
else
  fail "--verify rejected matching build with adjacent Hermes string: $(cat "$FX/verify-hermes-boundary.log")"
fi

# A longer hex-looking next string (e.g. a 12-char run) must not extend the sha.
printf 'hermes nini-build:%s:%sdeadbeefcafe-type' "$BUILD_NUMBER" "$HEAD_SHORT" > "$APP/main.jsbundle"
if "$STAMP" --verify "$APP" --app-dir "$FX" --build-dir ios/build > "$FX/verify-hermes-hexrun.log" 2>&1; then
  check "EVAL-048 Hermes boundary: 12-char hex neighbour does not extend commit" \
    "$(tail -1 "$FX/verify-hermes-hexrun.log")" "$EXPECTED_VERIFY"
else
  fail "--verify rejected matching build with hex neighbour: $(cat "$FX/verify-hermes-hexrun.log")"
fi

# `-dirty` is part of the commit and must survive the same boundary.
printf 'hermes nini-build:%s:%s-dirtyad-type' "$BUILD_NUMBER" "$HEAD_SHORT" > "$APP/main.jsbundle"
if "$STAMP" --verify "$APP" --app-dir "$FX" --build-dir ios/build > "$FX/verify-hermes-dirty.log" 2>&1; then
  check "EVAL-048 Hermes boundary: -dirty suffix preserved with hex neighbour" \
    "$(tail -1 "$FX/verify-hermes-dirty.log")" \
    "verified build $BUILD_NUMBER (commit $HEAD_SHORT-dirty): Info.plist and bundled JS agree"
else
  fail "--verify rejected matching dirty build: $(cat "$FX/verify-hermes-dirty.log")"
fi

# ---- 5. --restore puts the sources back, byte for byte ----------------------
"$STAMP" --restore --app-dir "$FX" --backup-dir "$BACKUP1" >/dev/null
check "restored app.json hash" "$(shasum -a 256 "$FX/app.json" | cut -d' ' -f1)" "$BEFORE_APP"
check "restored build-info.ts hash" "$(shasum -a 256 "$FX/src/build-info.ts" | cut -d' ' -f1)" "$BEFORE_INFO"

# ---- 6. a second build, same minute, same commit, gets a *different* number --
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

# ---- 7. T776: two stamp+restore cycles leave a git worktree clean ----------
# The repository never keeps a stamped number: the committed values are the
# baseline/sentinel, the stamp rewrites only for the compile window, and
# --restore puts the sources back byte for byte. Pin that so a future change
# cannot leave `git status` dirty after a packaging run (the 85256932 chore).
GITFX=$(mktemp -d "${TMPDIR:-/tmp}/nini-stamp-git.XXXXXX")
mkdir -p "$GITFX/src" "$GITFX/ios/Nini"
cp "$FX/app.json" "$GITFX/app.json"
printf "export const BUILD_INFO = { version: '1.0.0', build: 'dev', commit: 'unknown' };\n" > "$GITFX/src/build-info.ts"
cp "$FX/ios/Nini/Info.plist" "$GITFX/ios/Nini/Info.plist"
# The generated ios/ tree is gitignored in the real repo; mirror that so this
# check is about app.json + src/build-info.ts (the committed source pair).
printf 'ios/\n.nini-build-state.json\n' > "$GITFX/.gitignore"
(
  cd "$GITFX"
  git init -q
  git config user.email test@example.com
  git config user.name test
  git add -A
  git commit -qm baseline
  export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
  N1G=$("$STAMP" --print --app-dir "$GITFX" --build-dir ios/build)
  eval "$("$STAMP" --app-dir "$GITFX" --build-dir ios/build --config Release)"
  BG1=$BUILD_BACKUP
  "$STAMP" --restore --app-dir "$GITFX" --backup-dir "$BG1" >/dev/null
  # state file / build record are machine-local (gitignored in the real repo;
  # the fixture does not commit them) -> status must show only tracked files.
  DIRTY1=$(git status --porcelain --untracked-files=no)
  eval "$("$STAMP" --app-dir "$GITFX" --build-dir ios/build --config Release)"
  N2G=$BUILD_NUMBER
  BG2=$BUILD_BACKUP
  "$STAMP" --restore --app-dir "$GITFX" --backup-dir "$BG2" >/dev/null
  DIRTY2=$(git status --porcelain --untracked-files=no)
  if [ "$N1G" != "$N2G" ] && [ "$N2G" -gt "$N1G" ]; then
    echo "$N1G $N2G clean1=[$DIRTY1] clean2=[$DIRTY2]"
  else
    echo "BADNUM $N1G $N2G $DIRTY1 $DIRTY2"
  fi
) > "$GITFX/result.txt" 2>"$GITFX/err.txt" || true
RESULT=$(cat "$GITFX/result.txt" 2>/dev/null || true)
case "$RESULT" in
  *" clean1=[] clean2=[]")
    set -- $RESULT
    if [ "$1" != "$2" ] && [ "$2" -gt "$1" ]; then
      ok "T776 two builds differ ($1 -> $2) and git status stays clean after each restore"
    else
      fail "T776 build numbers did not increase: $RESULT"
    fi
    ;;
  *)
    fail "T776 git tree was dirty after a build or numbers were not monotonic: result=[$RESULT] err=$(cat "$GITFX/err.txt" 2>/dev/null | tail -2)"
    ;;
esac
rm -rf "$GITFX"

if [ "$FAILED" != "0" ]; then
  echo "build stamp tests: FAILED" >&2
  exit 1
fi
echo "build stamp tests: all passed"
