#!/usr/bin/env bash
# Build the Nini iOS app and install it on a connected iPhone.
#
#   ./scripts/ios-device.sh                 # auto-detect the first connected iPhone
#   ./scripts/ios-device.sh --device <udid|name>
#   ./scripts/ios-device.sh --prebuild      # regenerate ios/ (after changing native deps)
#   ./scripts/ios-device.sh --release
#   ./scripts/ios-device.sh --check-device --device <udid|name>  # device gate only
#
# Device gate (T1201): the phone's availability is a **transient** state — a
# locked screen made `devicectl` report `unavailable` once and the old gate
# turned that into a permanent 「装不上」 that looked like a signing error. The
# gate now retries a few times (NINI_DEVICE_GATE_ATTEMPTS / _DELAY, default
# 3 × 2s), and if it still fails it classifies the cause:
#   - listed but `unavailable` → 「设备已连接但处于锁屏/未解锁状态，请解锁后重试」;
#   - absent → plug in / trust / check the id (also untrusted or unpaired);
#   - simulator → pick a physical iPhone;
#   - `xcrun devicectl` failed → check Xcode / devicectl.
# A ready device returns on the first attempt unchanged (no added delay/noise).
#
# Note (T851): `xcrun devicectl device terminate` takes
# `--device <id> --pid <pid> [--kill]` — it does NOT accept a bundle id (it just
# prints usage), so find the app PID first and pass that.
#
# Build identity: every run stamps a fresh monotonic CFBundleVersion through
# scripts/ios-build-stamp.sh — the same step scripts/ios-ota.sh uses — so this
# channel and the OTA channel cannot install two different numbers for one
# build. Both --debug and --release stamp (a Debug package that inherits an old
# number is the same lie); app.json / Info.plist / src/build-info.ts are
# restored when the run ends, so nothing about the build is committed.
#
# Product selection + JS marker (T1379): the product is read from
# ios/build/Build/Products/$CONFIG-iphoneos/Nini.app (never `find` across
# configs). Release calls ios-build-stamp.sh --verify to prove the embedded
# main.jsbundle marker matches Info.plist; Debug sets SKIP_BUNDLING=1 and has
# no main.jsbundle (JS comes from Metro), so the marker check is skipped unless
# a bundle is actually embedded.
#
# Pods (T1380): `pod install` is skipped only when Pods/Manifest.lock equals
# Podfile.lock *and* both lockfiles contain the native modules package.json
# declares (react-native-webview); otherwise it installs and re-checks, failing
# loudly if the lock is still missing a required pod (white-screen guard).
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
GATE_ONLY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --device) DEVICE="${2:-}"; shift 2 ;;
    --team) TEAM="${2:-}"; shift 2 ;;
    --release) CONFIG="Release"; shift ;;
    --prebuild) PREBUILD=1; shift ;;
    --check-device) GATE_ONLY=1; shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ "$GATE_ONLY" = "0" ]; then
  command -v xcodebuild >/dev/null || { echo "xcodebuild not found (install Xcode)" >&2; exit 1; }

  # --- team -------------------------------------------------------------------
  if [ -z "$TEAM" ]; then
    TEAM=$(defaults read com.apple.dt.Xcode IDEProvisioningTeamByIdentifier 2>/dev/null \
      | grep -m1 "teamID" | sed 's/.*= *//; s/[";]//g') || true
  fi
  [ -n "$TEAM" ] || { echo "no signing team: sign in to Xcode → Settings → Accounts, or pass --team" >&2; exit 1; }
fi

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
#
# T1201: a locked phone is a **transient** state, not a permanent verdict. Retry
# a bounded number of times before giving up, and when it still is not ready,
# classify the reason so the first message names the action (unlock vs plug in
# vs pick a physical phone vs Xcode) instead of looking like a signing error.
DEVICE_GATE_ATTEMPTS="${NINI_DEVICE_GATE_ATTEMPTS:-3}"
DEVICE_GATE_DELAY="${NINI_DEVICE_GATE_DELAY:-2}"
case "$DEVICE_GATE_ATTEMPTS" in ''|*[!0-9]*|0) DEVICE_GATE_ATTEMPTS=3 ;; esac
case "$DEVICE_GATE_DELAY" in ''|*[!0-9.]*) DEVICE_GATE_DELAY=2 ;; esac

classify_device_gate() { # classify_device_gate <output> <rc>
  local output="$1" rc="$2" line
  if [ "$rc" != "0" ] || [ -z "$output" ]; then
    echo "list-failed"
    return 0
  fi
  line=$(printf '%s\n' "$output" | grep -F -- "$DEVICE" | head -n 1 || true)
  if [ -z "$line" ]; then
    echo "not-found"
    return 0
  fi
  if printf '%s\n' "$line" | grep -qwE "available|connected"; then
    echo "ready"
    return 0
  fi
  if printf '%s\n' "$line" | grep -qw "simulated"; then
    echo "simulator"
    return 0
  fi
  if printf '%s\n' "$line" | grep -qw "unavailable"; then
    echo "unavailable"
    return 0
  fi
  echo "not-ready"
}

gate_ready=0
gate_reason=""
gate_rc=0
gate_output=""
gate_attempt=1
while [ "$gate_attempt" -le "$DEVICE_GATE_ATTEMPTS" ]; do
  if gate_output=$(xcrun devicectl list devices 2>&1); then
    gate_rc=0
  else
    gate_rc=$?
  fi
  gate_reason=$(classify_device_gate "$gate_output" "$gate_rc")
  if [ "$gate_reason" = "ready" ]; then
    gate_ready=1
    break
  fi
  if [ "$gate_attempt" -lt "$DEVICE_GATE_ATTEMPTS" ] && [ "$DEVICE_GATE_DELAY" != "0" ]; then
    sleep "$DEVICE_GATE_DELAY"
  fi
  gate_attempt=$((gate_attempt + 1))
done

if [ "$gate_ready" != "1" ]; then
  case "$gate_reason" in
    unavailable)
      cat >&2 <<EOF
device $DEVICE is connected but not ready after $DEVICE_GATE_ATTEMPTS attempt(s):
  设备已连接但处于锁屏/未解锁状态，请解锁后重试
  - unlock the iPhone and keep the screen on;
  - tap "Trust" if asked;
  - then run this script again.
(\`xcrun devicectl list devices\` reports it as unavailable; without this check
 xcodebuild falls back to "My Mac" and fails with a destination mismatch.)
EOF
      ;;
    simulator)
      cat >&2 <<EOF
device $DEVICE is a simulator (simulated), not a physical iPhone:
  - pass the physical iPhone's UDID or name with --device;
  - plug it in (or join the same Wi-Fi) and unlock it.
EOF
      ;;
    not-found)
      cat >&2 <<EOF
device $DEVICE was not found by \`xcrun devicectl list devices\` after $DEVICE_GATE_ATTEMPTS attempt(s):
  - plug it in (or join the same Wi-Fi) and unlock it;
  - tap "Trust" (or finish pairing) if asked — an untrusted or unpaired phone is not listed as available;
  - check the UDID/name passed to --device.
EOF
      ;;
    list-failed)
      first_line=$(printf '%s\n' "$gate_output" | head -n 1)
      cat >&2 <<EOF
could not run \`xcrun devicectl list devices\` (exit $gate_rc) after $DEVICE_GATE_ATTEMPTS attempt(s):
  ${first_line:-no output}
  - check Xcode / \`xcrun devicectl\` is installed and callable, then retry.
EOF
      ;;
    *)
      cat >&2 <<EOF
device $DEVICE is listed but not ready after $DEVICE_GATE_ATTEMPTS attempt(s):
  - unlock the iPhone and keep the screen on;
  - plug it in (or join the same Wi-Fi) and tap "Trust" if asked;
  - then run this script again.
EOF
      ;;
  esac
  exit 1
fi

if [ "$GATE_ONLY" = "1" ]; then
  echo "device gate ok: $DEVICE"
  exit 0
fi

# --- bundle id --------------------------------------------------------------
BUNDLE_ID=$(python3 -c "import json;print(json.load(open('$APP_DIR/app.json'))['expo'].get('ios',{}).get('bundleIdentifier',''))")
[ -n "$BUNDLE_ID" ] || { echo "ios.bundleIdentifier missing in app.json" >&2; exit 1; }

cd "$APP_DIR"

if [ "$PREBUILD" = "1" ] || [ ! -d ios ]; then
  echo "→ expo prebuild"
  pnpm exec expo prebuild -p ios --clean
fi

# --- native pods (T1380) -----------------------------------------------------
# `pod install` needs the network (it clones source pods); when Pods/Manifest.lock
# already matches Podfile.lock *and* both lockfiles actually contain the native
# modules apps/mobile/package.json declares, there is nothing to resolve, so
# skip it. That makes this script work offline and after a failed pod run.
#
# Equality alone is not enough (T1374/T1380): after `react-native-webview` was
# added to package.json, an old Podfile.lock and its matching Manifest.lock
# still compared equal and the install was skipped — the build had no
# RNCWebViewModule and the app opened to a white screen. The lockfiles must
# agree with package.json too, and an install that still leaves them missing a
# required pod is a hard error instead of a silent bad build.
POD_REQUIRED_DEPS=(react-native-webview)
pod_lock_missing_deps() { # pod_lock_missing_deps <lock-path> -> reason/missing names; rc 1 if unusable
  local lock="$1"
  python3 - "$APP_DIR/package.json" "$lock" "${POD_REQUIRED_DEPS[@]}" <<'PY'
import json
import os
import re
import sys

pkg_path, lock_path = sys.argv[1], sys.argv[2]
wanted = sys.argv[3:]

try:
    with open(pkg_path, encoding="utf-8") as handle:
        pkg = json.load(handle)
except Exception as exc:
    print(f"cannot read {pkg_path}: {exc}")
    raise SystemExit(1)

deps = {}
deps.update(pkg.get("dependencies") or {})
deps.update(pkg.get("devDependencies") or {})
required = [name for name in wanted if name in deps]

if not os.path.isfile(lock_path):
    print(f"{lock_path} missing")
    raise SystemExit(1)
try:
    with open(lock_path, encoding="utf-8", errors="replace") as handle:
        text = handle.read()
except OSError as exc:
    print(f"cannot read {lock_path}: {exc}")
    raise SystemExit(1)

missing = [
    name
    for name in required
    if not re.search(r"(?m)^\s*-\s+" + re.escape(name) + r"\s+\(", text)
]
if missing:
    print(",".join(missing))
    raise SystemExit(1)
raise SystemExit(0)
PY
}

pod_install_needed_reason() { # prints why `pod install` cannot be skipped; rc 0 = safe to skip
  local missing
  if [ ! -f ios/Podfile.lock ]; then
    echo "no ios/Podfile.lock"
    return 1
  fi
  if [ ! -f ios/Pods/Manifest.lock ]; then
    echo "no ios/Pods/Manifest.lock"
    return 1
  fi
  if ! cmp -s ios/Pods/Manifest.lock ios/Podfile.lock; then
    echo "ios/Pods/Manifest.lock differs from ios/Podfile.lock"
    return 1
  fi
  missing=$(pod_lock_missing_deps ios/Podfile.lock) || {
    echo "ios/Podfile.lock missing required pod(s): $missing"
    return 1
  }
  missing=$(pod_lock_missing_deps ios/Pods/Manifest.lock) || {
    echo "ios/Pods/Manifest.lock missing required pod(s): $missing"
    return 1
  }
  return 0
}

if reason=$(pod_install_needed_reason); then
  echo "→ pod install (skipped: Pods already match Podfile.lock; required pods present)"
else
  echo "→ pod install ($reason)"
  (cd ios && pod install >/dev/null) || {
    echo "pod install failed — fix the error above, then retry; if package.json changed native deps run ./scripts/ios-device.sh --prebuild" >&2
    exit 1
  }
  if reason=$(pod_install_needed_reason); then
    echo "→ pods verified after install (Podfile.lock == Pods/Manifest.lock; required pods present)"
  else
    {
      echo "pod install did not fix ios/: $reason"
      echo "  apps/mobile/package.json declares native modules the CocoaPods lock still lacks;"
      echo "  react-native-webview missing means RNCWebViewModule is not linked and the app shows a white screen."
      echo "  try: ./scripts/ios-device.sh --prebuild (expo prebuild --clean), or (cd apps/mobile/ios && pod install)"
    } >&2
    exit 1
  fi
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

# T1379: select the product for *this* CONFIG. `find ... -name Nini.app | head -1`
# could pick a stale product of the other configuration when Debug and Release
# both exist; the path generated by `-derivedDataPath ios/build -configuration
# $CONFIG` is exact.
APP_PATH="$APP_DIR/ios/build/Build/Products/$CONFIG-iphoneos/Nini.app"
[ -d "$APP_PATH" ] || {
  echo "Nini.app not found at $APP_PATH after build (expected the $CONFIG-iphoneos product; see /tmp/nini-ios-build.log)" >&2
  exit 1
}

# The number has to reach the *built* bundle, not just the source tree.
BUILT_BUILD=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP_PATH/Info.plist" 2>/dev/null || true)
[ "$BUILT_BUILD" = "$BUILD_NUMBER" ] || {
  echo "built CFBundleVersion is '$BUILT_BUILD', expected '$BUILD_NUMBER' — CURRENT_PROJECT_VERSION did not reach $APP_PATH/Info.plist" >&2
  exit 1
}
# T1208 — also prove the number reached the JS bundle ('关于' reads that one).
# T1379: Release embeds main.jsbundle, so --verify is mandatory there. Debug
# sets SKIP_BUNDLING=1 in 'Bundle React Native code and images' (JS is loaded
# from the Metro dev server), so Debug-iphoneos/Nini.app ships no main.jsbundle
# and --verify would always fail; skip the marker check unless a bundle is
# actually present (a Debug build with an embedded bundle is verified too).
JS_BUNDLE=""
for candidate in "$APP_PATH/main.jsbundle" "$APP_PATH/main.jsbundle.hbc" "$APP_PATH"/main.jsbundle.*; do
  if [ -f "$candidate" ]; then JS_BUNDLE="$candidate"; break; fi
done
if [ "$CONFIG" = "Release" ] || [ -n "$JS_BUNDLE" ]; then
  "$STAMP" --verify "$APP_PATH" --app-dir "$APP_DIR" || {
    echo "bundled JS build does not match product Info.plist $BUILD_NUMBER" >&2
    exit 1
  }
else
  echo "→ JS bundle marker verify skipped: Debug build has no main.jsbundle (SKIP_BUNDLING=1, JS comes from Metro); Info.plist CFBundleVersion=$BUILD_NUMBER already checked"
fi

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
