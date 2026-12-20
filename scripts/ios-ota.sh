#!/usr/bin/env bash
# Build Nini for iOS (Release, device), package an .ipa, upload it, and refresh
# the STABLE install page so any iPhone can install over the network.
#
#   ./scripts/ios-ota.sh                      # auto-detect a connected iPhone
#   ./scripts/ios-ota.sh --device <udid|name>  # works with the phone far away
#   ./scripts/ios-ota.sh --skip-build          # reuse apps/mobile/ios/build-release
#   ./scripts/ios-ota.sh --no-pointer          # upload only, keep stable page as-is
#   ./scripts/ios-ota.sh --dry-run             # everything except remote writes
#   ./scripts/ios-ota.sh --print-build-number  # print the next CFBundleVersion, build nothing
#   ./scripts/ios-ota.sh --print-destination   # print the xcodebuild -destination for --device
#   ./scripts/ios-ota.sh --check-only          # verify the existing build + profile, no build
#
# Flags: --team <id> (DEVELOPMENT_TEAM), --host <ssh host> (default relay.flygpt.cc),
#        --user <ssh user> (default root), --prev-build <n> (with
#        --print-build-number: pretend n was the last build), -h/--help.
#
# Target device (T757): when --device is a *physical* UDID that devicectl reports
# as reality=physical, the build uses `-destination id=<UDID>` instead of
# `generic/platform=iOS`, so -allowProvisioningUpdates can register that phone in
# the team and regenerate the profile. Every build (including --skip-build)
# refuses to proceed when the target UDID is not in the packaged
# embedded.mobileprovision — an uninstallable .ipa must never reach the page.
#
# Signing uses the team Xcode already has. Free personal teams expire in 7 days:
# re-run this script to renew, the stable page never changes.
# Never overwrites an existing /dl/ios/<slug>/ — a new one gets -r2, -r3, ...
# Build identity (T757; shared with the device channel since T1199/T1200): every
# build that actually compiles gets a fresh, monotonic CFBundleVersion — a UTC
# YYYYMMDDHHMM stamp, never <= the previous one. scripts/ios-build-stamp.sh
# writes it into the product Info.plist (through CURRENT_PROJECT_VERSION),
# apps/mobile/app.json (ios.buildNumber only, never expo.version, which stays
# pinned to the 软著 V1.0 filing) and apps/mobile/src/build-info.ts (what the
# in-app About row shows), plus the short commit of this tree. ./scripts/
# ios-device.sh stamps through the same script, so the two channels cannot ship
# different numbers for the same build. The stamp is restored on exit: nothing
# about a build is ever committed (a committed number is what the next build
# used to inherit — that was the 202612121512 / 68173d89 bug). --skip-build
# reuses the number already baked into the product and says so.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="$ROOT/apps/mobile"
BUILD_DIR="ios/build-release"      # relative to APP_DIR
APP_NAME="Nini"
DEVICE=""
TEAM="${DEVELOPMENT_TEAM:-}"
SSH_HOST="relay.flygpt.cc"
SSH_USER="root"
WEBROOT="/opt/nini/web"            # mounted read-only into Caddy as /srv/nini
PUBLIC_BASE="${NINI_PUBLIC_BASE:-https://nini.flygpt.cc}"
SKIP_BUILD=0
NO_POINTER=0
DRY_RUN=0
PRINT_BUILD=0
PREV_BUILD=""
PRINT_DEST=0
CHECK_ONLY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --device) DEVICE="${2:-}"; shift 2 ;;
    --team) TEAM="${2:-}"; shift 2 ;;
    --host) SSH_HOST="${2:-}"; shift 2 ;;
    --user) SSH_USER="${2:-}"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --no-pointer) NO_POINTER=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --print-build-number) PRINT_BUILD=1; shift ;;
    --prev-build) PREV_BUILD="${2:-}"; shift 2 ;;
    --print-destination) PRINT_DEST=1; shift ;;
    --check-only) CHECK_ONLY=1; shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

REMOTE="$SSH_USER@$SSH_HOST"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 "$REMOTE")
say() { printf '%s\n' "$*"; }
step() { printf '\n== %s ==\n' "$*"; }
code_of() { curl -fsS -o /dev/null -w '%{http_code}' "$1"; }
die() { printf 'ios-ota: %s\n' "$*" >&2; exit 1; }
# ISO8601 with the machine's offset: 2026-12-11T21:21:25+08:00
iso() { local ep=$1 z; z=$(date -r "$ep" +%z); printf '%s%s:%s' "$(date -r "$ep" +%Y-%m-%dT%H:%M:%S)" "${z:0:3}" "${z:3:2}"; }

command -v xcodebuild >/dev/null || die "xcodebuild not found (install Xcode)"
command -v python3 >/dev/null || die "python3 is required"

read -r BUNDLE_ID VERSION <<<"$(python3 -c "import json;e=json.load(open('$APP_DIR/app.json'))['expo'];print(e.get('ios',{}).get('bundleIdentifier',''),e['version'])")"
[ -n "$BUNDLE_ID" ] || die "ios.bundleIdentifier missing in app.json"
APP_TITLE=$(python3 -c "import json;print(json.load(open('$APP_DIR/app.json'))['expo']['name'])")

TMP=$(mktemp -d "${TMPDIR:-/tmp}/nini-ota.XXXXXX")
STAMP="$ROOT/scripts/ios-build-stamp.sh"
STAMP_BACKUP=""
# The stamp rewrites app.json and src/build-info.ts before the build; put them
# back on every exit path, so the tree is never left claiming to be a build.
cleanup() {
  if [ -n "$STAMP_BACKUP" ]; then
    "$STAMP" --restore --app-dir "$APP_DIR" --backup-dir "$STAMP_BACKUP" >/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

# --- target device / destination ---------------------------------------------
# Shape only — no device is touched:
#   device    00008130-0001153E2110001C  (8-16 hex, older ones are 40 hex)
#   simulator 8CD28B11-BD66-4EEB-ACEF-5D2C39463B30 (36-char UUID)
#   generic   '' / generic / generic/platform=iOS
device_shape() {
  local id="$1"
  case "$id" in
    ''|generic|generic/platform=iOS) printf 'generic'; return 0 ;;
  esac
  if [[ "$id" =~ ^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$ ]]; then
    printf 'simulator'
  elif [[ "$id" =~ ^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{16}$ || "$id" =~ ^[0-9A-Fa-f]{40}$ ]]; then
    printf 'device'
  else
    printf 'unknown'
  fi
}

# Prints "<reality>\t<label>" for a UDID devicectl knows, nothing otherwise.
# reality comes from hardwareProperties.reality ("physical" / "simulator").
DEVICES_JSON="$TMP/devices.json"
device_probe() {
  local id="$1" json="$DEVICES_JSON"
  [ -f "$json" ] || xcrun devicectl list devices --json-output "$json" >/dev/null 2>&1 || true
  python3 - "$json" "$id" <<'PY'
import json
import sys

path, want = sys.argv[1], sys.argv[2].upper()
try:
    data = json.load(open(path))
except (OSError, ValueError):
    raise SystemExit(0)
for device in data.get("result", {}).get("devices", []):
    props = device.get("hardwareProperties") or (device.get("properties") or {}).get("hardware") or {}
    udid = (props.get("udid") or device.get("identifier") or "").upper()
    if udid != want:
        continue
    marketing = props.get("marketingName") or ""
    name = (device.get("deviceProperties") or {}).get("name") or ""
    if name in ("iPhone", "iPad", "iPod touch"):
        name = ""  # the default device name adds nothing to the model name
    if marketing and name and name != marketing:
        label = f"{marketing} ({name})"
    else:
        label = marketing or name or "unknown device"
    print(f"{props.get('reality') or 'unknown'}\t{label}")
    raise SystemExit(0)
PY
}

# NINI_OTA_DEVICE_REALITY overrides the probe so the logic is testable without
# a phone attached (used by scripts/ios-ota.test.sh).
device_reality() {
  local id="$1"
  if [ -n "${NINI_OTA_DEVICE_REALITY:-}" ]; then
    printf '%s' "$NINI_OTA_DEVICE_REALITY"
    return 0
  fi
  device_probe "$id" | cut -f1
}

# A build for a physical phone must target that phone (`id=<UDID>`), so Xcode's
# provisioning can register it; everything else stays a generic device build.
choose_destination() {
  local device="$1"
  if [ "$(device_shape "$device")" = "device" ] && [ "$(device_reality "$device")" = "physical" ]; then
    printf 'id=%s' "$device"
  else
    printf 'generic/platform=iOS'
  fi
}

if [ "$PRINT_DEST" = "1" ]; then
  # Test seam: pure destination selection, no build and no upload.
  printf '%s\n' "$(choose_destination "$DEVICE")"
  exit 0
fi

# --- build number ------------------------------------------------------------
# The number itself, and where it is written, belong to the shared stamp
# (scripts/ios-build-stamp.sh): the same script ./scripts/ios-device.sh calls,
# so the two install channels cannot ship different numbers for one build. It
# picks a UTC YYYYMMDDHHMM CFBundleVersion (what Apple accepts as an integer
# string) that is strictly greater than the previous one — otherwise iOS may
# treat a fresh upload as "already installed" and keep the old binary, the exact
# symptom T757 fixes.
if [ "$PRINT_BUILD" = "1" ]; then
  # Test seam: the same script the real build calls, with no write and no build
  # — enough to prove "same commit, two builds, different numbers".
  print_build_args=(--print --app-dir "$APP_DIR" --build-dir "$BUILD_DIR")
  if [ -n "$PREV_BUILD" ]; then
    print_build_args+=(--prev-build "$PREV_BUILD")
  fi
  exec "$STAMP" "${print_build_args[@]}"
fi

# --- team -------------------------------------------------------------------
if [ -z "$TEAM" ]; then
  TEAM=$(defaults read com.apple.dt.Xcode IDEProvisioningTeamByIdentifier 2>/dev/null \
    | grep -m1 "teamID" | sed 's/.*= *//; s/[";]//g') || true
fi
[ -n "$TEAM" ] || die "no signing team: sign in to Xcode → Settings → Accounts, or pass --team"

# --- device (optional: build is generic, the phone may be on another network) --
if [ -z "$DEVICE" ]; then
  DEVICE=$(xcrun devicectl list devices --json-output /tmp/nini-ota-devices.json >/dev/null 2>&1 && python3 - <<'PY'
import json
try:
    data = json.load(open('/tmp/nini-ota-devices.json'))
except Exception:
    raise SystemExit(0)
devices = []
for d in data.get('result', {}).get('devices', []):
    conn = d.get('connectionProperties') or {}
    if conn.get('transportType') != 'localNetwork':  # simulators are 'sameMachine'
        continue
    devices.append((conn.get('tunnelState') == 'connected',
                    d.get('hardwareProperties', {}).get('udid') or d.get('identifier', '')))
devices.sort(reverse=True)
if devices:
    print(devices[0][1])
PY
  ) || true
fi

# --- verify the signature before anything leaves this machine ---------------
verify_app() {
  local app="$1" stage="$2" prof="$TMP/prof-$2.plist"
  [ -d "$app" ] || die "$2: $app does not exist"
  codesign --verify --strict "$app" 2>/dev/null || die "$2: codesign --verify --strict failed — the build is not signed for a device"
  [ -f "$app/embedded.mobileprovision" ] || die "$2: embedded.mobileprovision missing (Release build without a signing profile?)"
  [ -f "$app/main.jsbundle" ] || die "$2: main.jsbundle missing — Release did not bundle JS, the app would open blank"
  security cms -D -i "$app/embedded.mobileprovision" > "$prof" 2>/dev/null || die "$2: cannot read embedded profile"
  local appid plist_bundle
  appid=$(/usr/libexec/PlistBuddy -c 'Print :Entitlements:application-identifier' "$prof" 2>/dev/null) || die "$2: profile has no application-identifier"
  [ "$appid" = "$TEAM.$BUNDLE_ID" ] || die "$2: profile is for '$appid', app.json says '$TEAM.$BUNDLE_ID'"
  plist_bundle=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Info.plist")
  [ "$plist_bundle" = "$BUNDLE_ID" ] || die "$2: built bundle id '$plist_bundle' != app.json '$BUNDLE_ID'"

  EXPIRES=$(/usr/libexec/PlistBuddy -c 'Print :ExpirationDate' "$prof")
  EXPIRES_EPOCH=$(date -j -f "%a %b %d %T %Z %Y" "$EXPIRES" +%s 2>/dev/null) || die "$2: cannot parse profile ExpirationDate '$EXPIRES'"
  [ "$EXPIRES_EPOCH" -gt "$(date +%s)" ] || die "$2: profile expired on $EXPIRES — re-run to let Xcode renew it (or sign in to Xcode → Accounts)"

  # PlistBuddy prints `Array { <udid> ... }`; keep just the UDIDs.
  local devices count want label
  devices=$(/usr/libexec/PlistBuddy -c 'Print :ProvisionedDevices' "$prof" 2>/dev/null \
    | sed -e 's/^Array {//' -e 's/}$//' | tr -s ' \n' ' ' | sed 's/^ //; s/ $//' || true)
  count=$(printf '%s\n' $devices | grep -c '[^[:space:]]' || true)
  if [ -n "$DEVICE" ]; then
    want=$(printf '%s' "$DEVICE" | tr '[:lower:]' '[:upper:]')
    # shellcheck disable=SC2086: the list is space-separated by construction.
    if ! printf ' %s ' $devices | tr '[:lower:]' '[:upper:]' | grep -q " $want "; then
      label=$(device_probe "$DEVICE" | cut -f2)
      [ -n "$label" ] || label="${DEVICE_LABEL:-unknown device}"
      die "$2: target device $label ($DEVICE) is not in this profile.
     profile has : $count device(s) — $devices
     This device is not registered in Development Team $TEAM (a free personal
     team allows at most 3 devices; registering it uses one of those slots).
     Fix: keep the phone unlocked and re-run with --device $DEVICE so Xcode
     registers it via -allowProvisioningUpdates, or add it at
     developer.apple.com → Certificates, IDs & Profiles → Devices."
    fi
    say "   profile devices: $count (target $DEVICE present)"
  else
    [ -n "$devices" ] || die "$2: profile has no ProvisionedDevices (it is not a development build)"
    say "   profile devices: $count — $devices"
  fi
}

# --- build ------------------------------------------------------------------
APP_PATH="$APP_DIR/$BUILD_DIR/Build/Products/Release-iphoneos/$APP_NAME.app"
COMMIT=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)
SHORT_SHA=$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)
DEST=$(choose_destination "$DEVICE")
DEVICE_LABEL=""
if [ "$DEST" != "generic/platform=iOS" ]; then
  DEVICE_LABEL=$(device_probe "$DEVICE" | cut -f2)
  [ -n "$DEVICE_LABEL" ] || DEVICE_LABEL="unknown device"
fi
report_target() {
  say "   destination  : $DEST"
  if [ -n "$DEVICE_LABEL" ]; then
    say "   target device: $DEVICE_LABEL ($DEVICE)"
  else
    say "   target device: none (generic build; the profile must still be a development one)"
  fi
}

if [ "$CHECK_ONLY" = "1" ]; then
  step "check-only: existing $APP_NAME.app"
  [ -d "$APP_PATH" ] || die "--check-only: no $APP_NAME.app at $APP_PATH (build once first)"
  BUILD_NUMBER=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP_PATH/Info.plist" 2>/dev/null) \
    || die "--check-only: cannot read CFBundleVersion from $APP_PATH"
  report_target
  # Same gate the real upload passes: signature, profile expiry, and — the point
  # of T757 — the target UDID must be inside ProvisionedDevices.
  verify_app "$APP_PATH" "$APP_NAME.app"
  say "   build $BUILD_NUMBER: the packaged profile covers the target device"
  exit 0
fi

if [ "$SKIP_BUILD" = "1" ]; then
  [ -f "$APP_PATH/main.jsbundle" ] || die "--skip-build: no Release build at $APP_PATH (run once without it)"
  # Reuse the product as built: its CFBundleVersion stays whatever it was, so
  # the number a user sees keeps pointing at that artifact.
  BUILD_NUMBER=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP_PATH/Info.plist" 2>/dev/null) \
    || die "--skip-build: cannot read CFBundleVersion from $APP_PATH"
  # A skip re-uploads the older artifact: prefer the commit recorded when that
  # artifact was stamped over HEAD, which may already be a newer commit. The
  # record travels with the product (it is written next to the derived data, not
  # into src/build-info.ts, which is restored after every build).
  if [ -f "$APP_DIR/$BUILD_DIR/nini-build.json" ]; then
    read -r BAKED_SHORT BAKED_FULL <<<"$(python3 - "$APP_DIR/$BUILD_DIR/nini-build.json" <<'PY'
import json
import sys

try:
    record = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    raise SystemExit(0)
print(record.get("commit_short", ""), record.get("commit_full", ""))
PY
    )" || true
    if [ -n "${BAKED_SHORT:-}" ]; then
      SHORT_SHA=$BAKED_SHORT
      COMMIT=${BAKED_FULL:-$COMMIT}
    fi
  fi
  step "build (skipped: reusing $BUILD_DIR, build $BUILD_NUMBER)"
  report_target
  say "   reusing build $BUILD_NUMBER — the bundle keeps the number it was built with; run without --skip-build to stamp a new one"
else
  # One shared stamp picks the number — never going backwards: it takes the max
  # of app.json, the last stamp on this machine and every product in the build
  # dir — and writes it into app.json, the product Info.plist and
  # src/build-info.ts before the build, because (a) CURRENT_PROJECT_VERSION
  # stamps the product Info.plist and (b) Metro bundles src/build-info.ts into
  # main.jsbundle.
  eval "$("$STAMP" --app-dir "$APP_DIR" --build-dir "$BUILD_DIR" --config Release)"
  STAMP_BACKUP="$BUILD_BACKUP"
  SHORT_SHA="$BUILD_COMMIT_SHORT"
  COMMIT="$BUILD_COMMIT_FULL"
  step "build (Release, device, team $TEAM, build $BUILD_NUMBER)"
  report_target
  say "   commit       : $SHORT_SHA ($COMMIT)"
  ( cd "$APP_DIR" && xcodebuild \
      -workspace ios/Nini.xcworkspace \
      -scheme "$APP_NAME" \
      -configuration Release \
      -destination "$DEST" \
      -allowProvisioningUpdates \
      DEVELOPMENT_TEAM="$TEAM" \
      CURRENT_PROJECT_VERSION="$BUILD_NUMBER" \
      -derivedDataPath "$BUILD_DIR" \
      build > /tmp/nini-ios-ota-build.log 2>&1 ) || {
    echo "build failed — errors from /tmp/nini-ios-ota-build.log:" >&2
    grep -E "error:|BUILD FAILED" /tmp/nini-ios-ota-build.log | tail -15 >&2
    die "build failed (full log: /tmp/nini-ios-ota-build.log)"
  }
fi
[ -d "$APP_PATH" ] || die "no $APP_NAME.app at $APP_PATH after build"

# The number shown on the install page must be the one inside the signed bundle.
PRODUCT_BUILD=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP_PATH/Info.plist" 2>/dev/null) \
  || die "cannot read CFBundleVersion from $APP_PATH/Info.plist"
[ "$PRODUCT_BUILD" = "$BUILD_NUMBER" ] || die "product CFBundleVersion is '$PRODUCT_BUILD', expected '$BUILD_NUMBER' — CURRENT_PROJECT_VERSION did not reach the built Info.plist"
# T1208 — the number must also be the one Metro bundled into the JS ("关于"
# reads it): plist new + JS old is the silent wrong-order failure.
"$STAMP" --verify "$APP_PATH" --app-dir "$APP_DIR" \
  || die "bundled JS build does not match product Info.plist $BUILD_NUMBER"
say "   product CFBundleVersion: $BUILD_NUMBER"

# --- verify the signature before anything leaves this machine ---------------
step "verify signature"
verify_app "$APP_PATH" "$APP_NAME.app"

# --- package ----------------------------------------------------------------
step "package Nini.ipa"
mkdir -p "$TMP/Payload"
ditto "$APP_PATH" "$TMP/Payload/$APP_NAME.app"
( cd "$TMP" && ditto -c -k --sequesterRsrc --keepParent Payload Nini.ipa )
unzip -q "$TMP/Nini.ipa" -d "$TMP/unzipped"
verify_app "$TMP/unzipped/Payload/$APP_NAME.app" "ipa"
IPA_BYTES=$(stat -f%z "$TMP/Nini.ipa")
say "   Nini.ipa  $IPA_BYTES bytes   profile expires $EXPIRES"

# --- version information shown to the user ----------------------------------
DATE_TAG=$(date +%Y%m%d)
NOW=$(date +%s)
BUILT_AT=$(iso "$NOW")
BUILT_HUMAN=$(date -r "$NOW" +"%Y-%m-%d %H:%M")
TZ_LABEL=$(date -r "$NOW" +%z)
EXPIRES_ISO=$(iso "$EXPIRES_EPOCH")
EXPIRES_HUMAN=$(date -r "$EXPIRES_EPOCH" +"%Y-%m-%d %H:%M")
VERSION_LINE="$APP_TITLE $VERSION ($BUILD_NUMBER) · $SHORT_SHA"

# --- slug / urls ------------------------------------------------------------
BASE_SLUG="$VERSION-$DATE_TAG-$SHORT_SHA"
SLUG="$BASE_SLUG"
REMOTE_DL="$WEBROOT/dl/ios"
rev=2
while "${SSH[@]}" "test -d '$REMOTE_DL/$SLUG'" 2>/dev/null; do
  SLUG="$BASE_SLUG-r$rev"; rev=$((rev + 1))
done
DIR_URL="$PUBLIC_BASE/dl/ios/$SLUG"
MANIFEST_URL="$DIR_URL/manifest.xml"
IPA_URL="$DIR_URL/Nini.ipa"
ITMS="itms-services://?action=download-manifest&url=$MANIFEST_URL"

# --- local staging ----------------------------------------------------------
cp "$APP_DIR/assets/icon.png" "$TMP/icon.png"
# .xml, not .plist: Caddy has no MIME for .plist, and iOS then refuses the
# manifest and the install silently does nothing.
cat > "$TMP/manifest.xml" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>items</key>
  <array>
    <dict>
      <key>assets</key>
      <array>
        <dict>
          <key>kind</key><string>software-package</string>
          <key>url</key><string>$IPA_URL</string>
        </dict>
        <dict><key>kind</key><string>display-image</string>
          <key>needs-shine</key><false/>
          <key>url</key><string>$DIR_URL/icon.png</string>
        </dict>
      </array>
      <key>metadata</key>
      <dict>
        <key>bundle-identifier</key><string>$BUNDLE_ID</string>
        <key>bundle-version</key><string>$BUILD_NUMBER</string>
        <key>kind</key><string>software</string>
        <key>subtitle</key><string>$VERSION ($BUILD_NUMBER) · $SHORT_SHA</string>
        <key>title</key><string>$APP_TITLE $VERSION ($BUILD_NUMBER)</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>
EOF
cat > "$TMP/index.html" <<EOF
<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>安装 $APP_TITLE $VERSION</title>
<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token": "a90a214e0bc64ffe84a59f7c7497dccf"}'></script>
<body style="font-family:-apple-system;background:#000;color:#eee;text-align:center;padding:48px 24px">
<h1>$APP_TITLE $VERSION</h1>
<p style="color:#aaa;font-size:15px">构建号 $BUILD_NUMBER · commit $SHORT_SHA<br>构建时间 $BUILT_HUMAN ($TZ_LABEL)<br>有效期至 $EXPIRES_HUMAN ($TZ_LABEL)</p>
<p><a href="$ITMS"
 style="display:inline-block;margin-top:24px;padding:16px 40px;background:#0a84ff;color:#fff;border-radius:12px;text-decoration:none;font-size:18px">安装 $APP_TITLE</a></p>
<p style="color:#777;font-size:12px">$VERSION_LINE · $SLUG</p>
<p style="color:#555;font-size:13px;margin-top:32px">安装后如提示未受信任的开发者：设置 → 通用 → VPN与设备管理 → 信任 jerryxu521@gmail.com</p>
</body>
EOF
cat > "$TMP/ios-latest.json" <<EOF
{
  "app": "$APP_TITLE",
  "version": "$VERSION",
  "build": "$BUILD_NUMBER",
  "commit": "$COMMIT",
  "short_sha": "$SHORT_SHA",
  "built_at": "$BUILT_AT",
  "expires": "$EXPIRES_ISO",
  "slug": "$SLUG",
  "manifest_url": "$MANIFEST_URL",
  "ipa_url": "$IPA_URL",
  "size_bytes": $IPA_BYTES
}
EOF

# --- the one block every run ends with --------------------------------------
summary() {
  step "本次发布"
  say "版本        : $APP_TITLE $VERSION"
  say "构建号      : $BUILD_NUMBER"
  say "commit      : $SHORT_SHA ($COMMIT)"
  say "构建时间    : $BUILT_HUMAN ($TZ_LABEL)"
  say "profile 过期: $EXPIRES_HUMAN ($TZ_LABEL)"
  say "稳定入口    : $PUBLIC_BASE/ios.html"
  say "直装链接    : $VERSION_LINE → $ITMS"
  say "note        : a free personal team expires in 7 days — re-run this script before then; the URL stays the same."
}

if [ "$DRY_RUN" = "1" ]; then
  step "dry-run — nothing was uploaded"
  say "would upload to $REMOTE:$REMOTE_DL/$SLUG/:"
  ( cd "$TMP" && ls -l Nini.ipa manifest.xml index.html icon.png | awk '{printf "   %-14s %s bytes\n", $9, $5}' )
  [ "$NO_POINTER" = "1" ] || say "would also update $REMOTE:$WEBROOT/ios-latest.json"
  say "manifest   : $MANIFEST_URL"
  summary
  exit 0
fi

# --- upload ---------------------------------------------------------------
step "upload to $REMOTE:$REMOTE_DL/$SLUG"
"${SSH[@]}" "mkdir -p '$REMOTE_DL/$SLUG'"
scp -q -o BatchMode=yes "$TMP/Nini.ipa" "$TMP/manifest.xml" "$TMP/index.html" "$TMP/icon.png" "$REMOTE:$REMOTE_DL/$SLUG/"
"${SSH[@]}" "chown -R www-data:www-data '$REMOTE_DL/$SLUG' && chmod -R a+rX '$REMOTE_DL/$SLUG'"

if [ "$NO_POINTER" = "0" ]; then
  step "refresh stable page"
  # Atomic: the pointer is replaced by mv, so a reader sees old or new, never half.
  scp -q -o BatchMode=yes "$TMP/ios-latest.json" "$REMOTE:$WEBROOT/ios-latest.json.tmp"
  "${SSH[@]}" "chown www-data:www-data '$WEBROOT/ios-latest.json.tmp' && chmod a+r '$WEBROOT/ios-latest.json.tmp' && mv '$WEBROOT/ios-latest.json.tmp' '$WEBROOT/ios-latest.json'"

  # ios.html is a static shell: it renders /ios-latest.json at load time, so it
  # only has to be (re)written when missing or its text changes.
  cat > "$TMP/ios.html" <<'EOF'
<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>安装 Nini</title>
<meta name="robots" content="noindex">
<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token": "a90a214e0bc64ffe84a59f7c7497dccf"}'></script>
<body style="font-family:-apple-system;background:#000;color:#eee;text-align:center;padding:48px 24px">
<h1 id="title">Nini</h1>
<p id="meta" style="color:#aaa;font-size:15px;min-height:4.2em">正在读取最新构建…</p>
<p><a id="install" href="#" style="display:none;margin-top:8px;padding:16px 40px;background:#0a84ff;color:#fff;border-radius:12px;text-decoration:none;font-size:18px">安装 Nini</a></p>
<p id="under" style="color:#777;font-size:12px;min-height:1.2em"></p>
<p style="color:#555;font-size:13px;margin-top:32px">安装后如提示未受信任的开发者：设置 → 通用 → VPN与设备管理 → 信任 jerryxu521@gmail.com</p>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  // Keep the publisher's offset: the phone may be in another timezone, and the
  // expiry date must read the same as the one in Xcode.
  var human = function (iso) {
    if (!iso) return '';
    return iso.slice(0, 16).replace('T', ' ') + (iso.length > 19 ? ' ' + iso.slice(19) : '');
  };
  fetch('/ios-latest.json?t=' + Date.now(), { cache: 'no-store' })
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(function (d) {
      var name = (d.app || 'Nini') + ' ' + d.version + ' (' + d.build + ')';
      $('title').textContent = d.app || 'Nini';
      $('meta').innerHTML = '版本 ' + d.version + ' · 构建号 ' + d.build + ' · commit ' + d.short_sha +
        '<br>构建时间 ' + human(d.built_at) + '<br>有效期至 ' + human(d.expires);
      $('install').href = 'itms-services://?action=download-manifest&url=' + encodeURIComponent(d.manifest_url);
      $('install').textContent = '安装 ' + (d.app || 'Nini');
      $('install').style.display = 'inline-block';
      $('under').textContent = '本次安装：' + name + ' · ' + d.short_sha + ' · ' + d.slug;
    })
    .catch(function () {
      $('meta').textContent = '暂时读不到最新构建，请刷新页面重试；仍然失败说明这次发布没有上传成功。';
    });
})();
</script>
</body>
EOF
  if "${SSH[@]}" "cat '$WEBROOT/ios.html'" 2>/dev/null | cmp -s - "$TMP/ios.html"; then
    say "   ios.html unchanged"
  else
    scp -q -o BatchMode=yes "$TMP/ios.html" "$REMOTE:$WEBROOT/ios.html"
    "${SSH[@]}" "chown www-data:www-data '$WEBROOT/ios.html' && chmod a+r '$WEBROOT/ios.html'"
    say "   ios.html written"
  fi
else
  step "stable page (kept: --no-pointer)"
fi

# --- verify what the phone will actually see -------------------------------
step "verify over https"
code=$(code_of "$PUBLIC_BASE/ios.html") || die "GET $PUBLIC_BASE/ios.html failed"
[ "$code" = "200" ] || die "stable page returned $code"
say "   ios.html      $code"
if [ "$NO_POINTER" = "0" ]; then
  code=$(code_of "$PUBLIC_BASE/ios-latest.json?t=$(date +%s)") || die "GET ios-latest.json failed"
  [ "$code" = "200" ] || die "stable pointer returned $code"
  curl -fsS "$PUBLIC_BASE/ios-latest.json?t=$(date +%s)" \
    | python3 -c "import json,sys;d=json.load(sys.stdin);print('   ios-latest.json %s %s(%s) %s' % (d['slug'],d['version'],d['build'],d['short_sha']))"
fi
code=$(code_of "$MANIFEST_URL") || die "GET manifest failed"
[ "$code" = "200" ] || die "manifest returned $code"
ct=$(curl -fsSI "$MANIFEST_URL" | tr -d '\r' | sed -n 's/^[Cc]ontent-[Tt]ype: *//p')
case "$ct" in text/xml*) ;; *) die "manifest content-type is '$ct', not text/xml (iOS rejects it)" ;; esac
say "   manifest.xml  $code  ($ct)"
ipa_len=$(curl -fsS -o /dev/null -w '%{size_download}' "$IPA_URL") || die "GET ipa failed"
[ "$ipa_len" = "$IPA_BYTES" ] || die "ipa is $ipa_len bytes over https but $IPA_BYTES locally (truncated upload?)"
say "   Nini.ipa      $ipa_len bytes"
code=$(code_of "$PUBLIC_BASE/latest.json") || die "public site health check failed"
[ "$code" = "200" ] || die "$PUBLIC_BASE/latest.json returned $code"
say "   public site   $code"
code=$(code_of "https://$SSH_HOST/health") || die "relay health check failed"
[ "$code" = "200" ] || die "relay health returned $code"
say "   relay health  $code"

summary
