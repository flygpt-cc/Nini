#!/usr/bin/env bash
#
# Run the NiniUITests XCUITest suite and export every screenshot / element-tree
# attachment to a timestamped folder.
#
# Prerequisites
#   - `ios/NiniUITests` target exists (run `pnpm -C apps/mobile native:uitest`
#     or a fresh `expo prebuild` — the `withUITestTarget` plugin adds it);
#   - `pod install` has been run after the last prebuild.
#
# Usage
#   # booted simulator (auto-detected; pass NINI_UITEST_DEST to override)
#   pnpm -C apps/mobile uitest
#
#   # a specific simulator
#   NINI_UITEST_DEST='platform=iOS Simulator,id=<UDID>' scripts/run-uitest.sh
#
#   # a physical device (automatic signing)
#   NINI_UITEST_DEST='id=00008130-0001153E2110001C' \
#     NINI_UITEST_CONFIGURATION=Debug \
#     scripts/run-uitest.sh DEVELOPMENT_TEAM=ALM7BYL3WW CODE_SIGN_STYLE=Automatic -allowProvisioningUpdates
#
# Notes
#   - Default configuration is **Release**: a Debug build skips JS bundling and
#     expects Metro, which a headless test run does not have. Release embeds the
#     Hermes bundle, so the suite is self-contained.
#   - Attachments are written by XCTest into the .xcresult; after the run they
#     are exported to screenshots/xcuitest/<timestamp>/ (each PNG is checked to
#     be non-empty).
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
IOS_DIR="$APP_ROOT/ios"
WORKSPACE="$IOS_DIR/Nini.xcworkspace"
SCHEME="Nini"
CONFIGURATION="${NINI_UITEST_CONFIGURATION:-Release}"

TS="$(date +%Y%m%d-%H%M%S)"
OUT="$APP_ROOT/screenshots/xcuitest/$TS"
XCRESULT="$OUT/NiniUITests.xcresult"
mkdir -p "$OUT"

DEST="${NINI_UITEST_DEST:-}"
if [[ -z "$DEST" ]]; then
  BOOTED="$(xcrun simctl list devices booted -j | python3 -c 'import json,sys; d=json.load(sys.stdin); devs=[x for v in d["devices"].values() for x in v]; print(devs[0]["udid"] if devs else "")')"
  if [[ -z "$BOOTED" ]]; then
    echo "[uitest] no booted simulator; boot one first or set NINI_UITEST_DEST" >&2
    exit 2
  fi
  DEST="platform=iOS Simulator,id=$BOOTED"
fi

# Deterministic cold start: drop any persisted connection left by an earlier
# manual run, so the suite always exercises ConnectScreen → demo → session list.
# Simulators only; never touch a physical device's data.
if [[ "$DEST" == "platform=iOS Simulator,id="* ]]; then
  SIM_ID="${DEST##*id=}"
  xcrun simctl uninstall "$SIM_ID" cc.flygpt.nini >/dev/null 2>&1 || true
fi

echo "[uitest] destination : $DEST"
echo "[uitest] config      : $CONFIGURATION"
echo "[uitest] xcresult    : $XCRESULT"
echo "[uitest] screenshots : $OUT"

# xcodebuild failing is a normal red test result, not a script crash: keep the
# exit status explicitly so attachments still get exported and xcresult checks
# still run, then exit with it below.
STATUS=0
xcodebuild test \
  -workspace "$WORKSPACE" \
  -scheme "$SCHEME" \
  -configuration "$CONFIGURATION" \
  -destination "$DEST" \
  -resultBundlePath "$XCRESULT" \
  "$@" || STATUS=$?

if [[ -d "$XCRESULT" ]]; then
  ATTACHMENTS="$OUT/attachments"
  mkdir -p "$ATTACHMENTS"
  xcrun xcresulttool export attachments --path "$XCRESULT" --output-path "$ATTACHMENTS" >/dev/null 2>&1 || true

  # Flatten to readable names (01-session-list.png, …) next to the .xcresult.
  if [[ -f "$ATTACHMENTS/manifest.json" ]]; then
    python3 - "$ATTACHMENTS" "$OUT" <<'PY'
import json, os, shutil, sys
att, out = sys.argv[1], sys.argv[2]
manifest = json.load(open(os.path.join(att, 'manifest.json')))
for test in manifest:
    for item in test.get('attachments', []):
        src = os.path.join(att, item['exportedFileName'])
        if not os.path.exists(src):
            continue
        name = item.get('suggestedHumanReadableName') or item['exportedFileName']
        # suggested name is "<attachment name>_<index>_<uuid>.png"
        base = name.split('_')[0] if name.startswith(('0', '1', '2', '3', '4', '5', '6', '7', '8', '9')) else name
        ext = os.path.splitext(name)[1]
        dst = os.path.join(out, base + ext)
        shutil.copy2(src, dst)
PY
  fi

  echo "[uitest] screenshots:"
  find "$OUT" -maxdepth 1 -type f \( -name '*.png' -o -name '*.txt' \) -print | sort | while read -r file; do
    size="$(stat -f%z "$file")"
    echo "  $file (${size} bytes)"
    if [[ "$file" == *.png && "$size" -eq 0 ]]; then
      echo "[uitest] ERROR: zero-byte screenshot $file" >&2
      STATUS=1
    fi
  done
else
  echo "[uitest] no xcresult at $XCRESULT" >&2
  [[ "$STATUS" -eq 0 ]] && STATUS=1
fi

exit "$STATUS"
