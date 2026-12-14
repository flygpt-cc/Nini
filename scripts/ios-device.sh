#!/usr/bin/env bash
# Build the Nini iOS app and install it on a connected iPhone.
#
#   ./scripts/ios-device.sh                 # auto-detect the first connected iPhone
#   ./scripts/ios-device.sh --device <udid|name>
#   ./scripts/ios-device.sh --prebuild      # regenerate ios/ (after changing native deps)
#   ./scripts/ios-device.sh --release
#
# Build identity: every run stamps a fresh monotonic CFBundleVersion through
# scripts/ios-build-stamp.sh — the same step scripts/ios-ota.sh uses — so this
# channel and the OTA channel cannot install two different numbers for one
# build. Both --debug and --release stamp (a Debug package that inherits an old
# number is the same lie); app.json / Info.plist / src/build-info.ts are
# restored when the run ends, so nothing about the build is committed.
#
# Signing: uses the team Xcode already has (or DEVELOPMENT_TEAM / --team).
# Free personal teams produce 7-day builds: re-run this script when it expires.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="$ROOT/apps/mobile"
DEVICE=""
TEAM="${DEVELOPMENT_TEAM:-}"
CONFIG="Debug"
PREBUILD=0

while [ $# -gt 0 ]; do
  case "$1" in
    --device) DEVICE="${2:-}"; shift 2 ;;
    --team) TEAM="${2:-}"; shift 2 ;;
    --release) CONFIG="Release"; shift ;;
    --prebuild) PREBUILD=1; shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

command -v xcodebuild >/dev/null || { echo "xcodebuild not found (install Xcode)" >&2; exit 1; }

# --- team -------------------------------------------------------------------
if [ -z "$TEAM" ]; then
  TEAM=$(defaults read com.apple.dt.Xcode IDEProvisioningTeamByIdentifier 2>/dev/null \
    | grep -m1 "teamID" | sed 's/.*= *//; s/[";]//g') || true
fi
[ -n "$TEAM" ] || { echo "no signing team: sign in to Xcode → Settings → Accounts, or pass --team" >&2; exit 1; }

# --- device -----------------------------------------------------------------
if [ -z "$DEVICE" ]; then
  DEVICE=$(xcrun devicectl list devices --json-output /tmp/nini-devices.json >/dev/null 2>&1 && python3 - <<'PY'
import json
try:
    data = json.load(open('/tmp/nini-devices.json'))
except Exception:
    raise SystemExit(0)
devices = []
for d in data.get('result', {}).get('devices', []):
    conn = d.get('connectionProperties') or {}
    # Physical devices are paired over the local network; simulators are 'sameMachine'.
    if conn.get('transportType') != 'localNetwork':
        continue
    devices.append((conn.get('tunnelState') == 'connected',
                    d.get('hardwareProperties', {}).get('udid') or d.get('identifier', '')))
devices.sort(reverse=True)
if devices:
    print(devices[0][1])
PY
)
fi
[ -n "$DEVICE" ] || { echo "no connected iPhone found (plug it in, unlock, trust this Mac)" >&2; exit 1; }

# --- the device has to be reachable *now* -------------------------------------
# `devicectl` drops a device that is locked or unplugged, and xcodebuild then
# fails with a confusing "no destination matching ... name:My Mac" (it falls
# back to the Mac). Say what is actually wrong instead.
# Listed is not enough: a locked/unplugged phone shows up as `unavailable`, and
# that is exactly the state where xcodebuild falls back to "My Mac".
if ! xcrun devicectl list devices 2>/dev/null | grep "$DEVICE" | grep -qwE "available|connected"; then
  cat >&2 <<EOF
device $DEVICE is not available right now:
  - unlock the iPhone and keep the screen on;
  - plug it in (or join the same Wi-Fi) and tap "Trust" if asked;
  - then run this script again.
(\`xcrun devicectl list devices\` reports it as unavailable or omits it; without this check
 xcodebuild falls back to "My Mac" and fails with a destination mismatch.)
EOF
  exit 1
fi

# --- bundle id --------------------------------------------------------------
BUNDLE_ID=$(python3 -c "import json;print(json.load(open('$APP_DIR/app.json'))['expo'].get('ios',{}).get('bundleIdentifier',''))")
[ -n "$BUNDLE_ID" ] || { echo "ios.bundleIdentifier missing in app.json" >&2; exit 1; }

cd "$APP_DIR"

if [ "$PREBUILD" = "1" ] || [ ! -d ios ]; then
  echo "→ expo prebuild"
  pnpm exec expo prebuild -p ios --clean
fi

# `pod install` needs the network (it clones source pods); when Pods/Manifest.lock
# already matches Podfile.lock there is nothing to resolve, so skip it. That makes
# this script work offline and after a failed pod run.
if [ -f ios/Pods/Manifest.lock ] && cmp -s ios/Pods/Manifest.lock ios/Podfile.lock; then
  echo "→ pod install (skipped: Pods already match Podfile.lock)"
else
  echo "→ pod install"
  (cd ios && pod install >/dev/null)
fi

# --- build identity (T1199 + T1200) ------------------------------------------
# One shared stamp, the same one scripts/ios-ota.sh uses: a fresh monotonic
# CFBundleVersion written into app.json, the product Info.plist and
# src/build-info.ts, plus the short commit of this tree. It runs after prebuild
# (which writes a literal CFBundleVersion from app.json) and before xcodebuild,
# for --debug and --release alike.
STAMP="$ROOT/scripts/ios-build-stamp.sh"
STAMP_BACKUP=""
cleanup() {
  if [ -n "$STAMP_BACKUP" ]; then
    "$STAMP" --restore --app-dir "$APP_DIR" --backup-dir "$STAMP_BACKUP" >/dev/null || true
  fi
}
trap cleanup EXIT

eval "$("$STAMP" --app-dir "$APP_DIR" --config "$CONFIG" --build-dir ios/build)"
STAMP_BACKUP="$BUILD_BACKUP"

echo "→ xcodebuild ($CONFIG, team $TEAM, device $DEVICE, build $BUILD_NUMBER · $BUILD_COMMIT_SHORT)"
xcodebuild \
  -workspace ios/Nini.xcworkspace \
  -scheme Nini \
  -configuration "$CONFIG" \
  -destination "id=$DEVICE" \
  -allowProvisioningUpdates \
  DEVELOPMENT_TEAM="$TEAM" \
  CURRENT_PROJECT_VERSION="$BUILD_NUMBER" \
  -derivedDataPath ios/build \
  build > /tmp/nini-ios-build.log 2>&1 || {
    echo "build failed — tail of /tmp/nini-ios-build.log:" >&2
    grep -E "error:|BUILD FAILED" /tmp/nini-ios-build.log | tail -15 >&2
    exit 1
  }

APP_PATH=$(find ios/build/Build/Products -maxdepth 3 -name "Nini.app" | head -1)
[ -n "$APP_PATH" ] || { echo "Nini.app not found after build" >&2; exit 1; }

# The number has to reach the *built* bundle, not just the source tree.
BUILT_BUILD=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP_PATH/Info.plist" 2>/dev/null || true)
[ "$BUILT_BUILD" = "$BUILD_NUMBER" ] || {
  echo "built CFBundleVersion is '$BUILT_BUILD', expected '$BUILD_NUMBER' — CURRENT_PROJECT_VERSION did not reach $APP_PATH/Info.plist" >&2
  exit 1
}

echo "→ install $APP_PATH"
xcrun devicectl device install app --device "$DEVICE" "$APP_PATH" >/dev/null

echo "→ launch $BUNDLE_ID"
xcrun devicectl device process launch --device "$DEVICE" "$BUNDLE_ID" >/dev/null 2>&1 || true

# What the phone says it is now — the exact check that exposed T1199 (the phone
# reported 202612121512, a build from two days earlier).
REPORTED=$(xcrun devicectl device info apps --device "$DEVICE" 2>/dev/null \
  | awk -v id="$BUNDLE_ID" 'index($0, id) { print $NF; exit }')
if [ -n "$REPORTED" ] && [ "$REPORTED" != "$BUILD_NUMBER" ]; then
  printf 'WARNING: the phone reports build %s, this run stamped %s — check `xcrun devicectl device info apps --device %s`\n' \
    "$REPORTED" "$BUILD_NUMBER" "$DEVICE" >&2
fi

echo
echo "installed $BUNDLE_ID build $BUILD_NUMBER (${REPORTED:+phone says $REPORTED; }commit $BUILD_COMMIT_SHORT, $CONFIG) on $DEVICE"
echo "note: free personal teams expire after 7 days — re-run this script to renew."
