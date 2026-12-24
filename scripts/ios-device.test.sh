#!/usr/bin/env bash
# T1201 — ios-device.sh device gate: finite retry + reason-specific action copy.
#
#   ./scripts/ios-device.test.sh
#
# Drives the `--check-device` seam with a stub `xcrun` on PATH; no phone and no
# Xcode build. Scenarios:
#   ready       -> first attempt passes, one-line ok output (no added noise)
#   transient   -> unavailable then available -> retry succeeds (lock-screen jitter)
#   unavailable -> 3 attempts, then the explicit 「设备已连接但处于锁屏/未解锁状态，请解锁后重试」
#   absent      -> 3 attempts, then plug in / trust / check id instructions
#   simulator   -> simulator is named as such, not "not available"
#   error       -> xcrun failure is classified (check Xcode), after 3 attempts
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEVICE_SCRIPT="$ROOT/scripts/ios-device.sh"
UDID="00008130-0001153E2110001C"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

STUB="$TMP/bin"
mkdir -p "$STUB"
cat > "$STUB/xcrun" <<'STUB'
#!/usr/bin/env bash
mode="${XCRUN_STUB_MODE:-ready}"
count_file="${XCRUN_STUB_COUNT:-}"
n=0
if [ -n "$count_file" ]; then
  if [ -f "$count_file" ]; then n=$(cat "$count_file"); fi
  n=$((n + 1))
  printf '%s' "$n" > "$count_file"
fi
header="Name               Hostname   Identifier                                    State                Model                                     Reality"
case "$mode" in
  ready)
    echo "$header"
    echo "iPhone  00008130-0001153E2110001C (UDID)   available (paired)   iPhone 15 Pro (iPhone16,1)                physical"
    ;;
  transient)
    echo "$header"
    if [ "$n" -le 1 ]; then
      echo "iPhone  00008130-0001153E2110001C (UDID)   unavailable          iPhone 15 Pro (iPhone16,1)                physical"
    else
      echo "iPhone  00008130-0001153E2110001C (UDID)   available (paired)   iPhone 15 Pro (iPhone16,1)                physical"
    fi
    ;;
  unavailable)
    echo "$header"
    echo "iPhone  00008130-0001153E2110001C (UDID)   unavailable          iPhone 15 Pro (iPhone16,1)                physical"
    ;;
  absent)
    echo "$header"
    ;;
  simulator)
    echo "$header"
    echo "Composer  00008130-0001153E2110001C (UDID)   shutdown             iPhone 14 (iPhone14,7)                    simulated"
    ;;
  error)
    echo "xcrun: error: unable to find utility devicectl" >&2
    exit 1
    ;;
  *)
    echo "stub xcrun: unknown mode $mode" >&2
    exit 2
    ;;
esac
STUB
chmod +x "$STUB/xcrun"

FAILED=0
LAST_OUT=""
LAST_RC=0

run_gate() { # run_gate <mode> <count-file>
  local mode="$1" count_file="$2"
  LAST_OUT="$(PATH="$STUB:$PATH" XCRUN_STUB_MODE="$mode" XCRUN_STUB_COUNT="$count_file" \
    NINI_DEVICE_GATE_ATTEMPTS=3 NINI_DEVICE_GATE_DELAY=0 \
    bash "$DEVICE_SCRIPT" --check-device --device "$UDID" 2>&1)" && LAST_RC=0 || LAST_RC=$?
}

expect() { # expect <name> <rc> <pattern> [calls]
  local name="$1" want_rc="$2" pattern="$3" calls="${4:-}" count_file="$TMP/count-$1"
  if [ "$LAST_RC" -ne "$want_rc" ]; then
    printf 'FAIL %-12s rc=%s (want %s)\n%s\n' "$name" "$LAST_RC" "$want_rc" "$LAST_OUT" >&2
    FAILED=1
    return
  fi
  if ! printf '%s\n' "$LAST_OUT" | grep -Fq -- "$pattern"; then
    printf 'FAIL %-12s output missing %s\n%s\n' "$name" "$pattern" "$LAST_OUT" >&2
    FAILED=1
    return
  fi
  if [ -n "$calls" ]; then
    local got
    got=$(cat "$count_file" 2>/dev/null || echo 0)
    if [ "$got" != "$calls" ]; then
      printf 'FAIL %-12s xcrun called %s times (want %s)\n' "$name" "$got" "$calls" >&2
      FAILED=1
      return
    fi
  fi
  printf 'ok   %s\n' "$name"
}

run_gate ready "$TMP/count-ready"
expect ready 0 "device gate ok: $UDID" 1
if [ "$LAST_OUT" != "device gate ok: $UDID" ]; then
  printf 'FAIL ready      added noise: %s\n' "$LAST_OUT" >&2
  FAILED=1
fi

run_gate transient "$TMP/count-transient"
expect transient 0 "device gate ok: $UDID" 2

run_gate unavailable "$TMP/count-unavailable"
expect unavailable 1 "设备已连接但处于锁屏/未解锁状态，请解锁后重试" 3
if ! printf '%s\n' "$LAST_OUT" | grep -Fq -- "after 3 attempt(s)"; then
  printf 'FAIL unavailable missing attempt count\n%s\n' "$LAST_OUT" >&2
  FAILED=1
fi

run_gate absent "$TMP/count-absent"
expect absent 1 "was not found by" 3

run_gate simulator "$TMP/count-simulator"
expect simulator 1 "is a simulator (simulated), not a physical iPhone" 3

run_gate error "$TMP/count-error"
expect error 1 "could not run" 3

# The terminate --pid note stays in the script (T851 migration knowledge).
if ! grep -Fq -- '--pid <pid>' "$DEVICE_SCRIPT"; then
  echo 'FAIL notes        missing the devicectl terminate --pid note' >&2
  FAILED=1
fi
if ! grep -Fq -- '--check-device' "$DEVICE_SCRIPT"; then
  echo 'FAIL notes        missing --check-device seam' >&2
  FAILED=1
fi

# ============================================================================
# T1379 + T1380 — full device script flow against a throwaway repo copy.
#
# The script resolves ROOT from its own directory, so a temp repo with copied
# scripts + fake apps/mobile is driven end to end with stub xcodebuild / xcrun /
# pod / pnpm on PATH: no Xcode, no phone, no network, and neither the real
# apps/mobile nor node_modules is touched.
# ============================================================================
FULL_BIN="$TMP/full-bin"
mkdir -p "$FULL_BIN"

cat > "$FULL_BIN/xcodebuild" <<'STUB'
#!/usr/bin/env bash
log="${STUB_LOG_DIR:?}/xcodebuild.calls"
printf '%s\n' "$*" >> "$log"
config="Debug"; derived=""; build=""
while [ $# -gt 0 ]; do
  case "$1" in
    -configuration) config="${2:-}"; shift 2 ;;
    -derivedDataPath) derived="${2:-}"; shift 2 ;;
    CURRENT_PROJECT_VERSION=*) build="${1#*=}"; shift ;;
    *) shift ;;
  esac
done
[ "${STUB_XCODE_NO_PRODUCT:-0}" = "1" ] && exit 0
app="$derived/Build/Products/$config-iphoneos/Nini.app"
mkdir -p "$app"
plist_build="${STUB_XCODE_PLIST_BUILD:-$build}"
cat > "$app/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleVersion</key><string>${plist_build}</string></dict></plist>
EOF
bundle_mode="${STUB_XCODE_BUNDLE:-auto}"
if [ "$bundle_mode" = "auto" ] && [ "$config" = "Release" ]; then bundle_mode="yes"; fi
if [ "$bundle_mode" = "yes" ]; then
  marker_build="${STUB_XCODE_MARKER_BUILD:-$build}"
  printf 'nini-build:%s:unknown' "$marker_build" > "$app/main.jsbundle"
fi
exit 0
STUB

cat > "$FULL_BIN/xcrun" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${STUB_LOG_DIR:?}/xcrun.calls"
if [ "${1:-}" = "devicectl" ]; then
  case "${2:-} ${3:-}" in
    "list devices")
      echo "Name               Hostname   Identifier                                    State                Model                     Reality"
      echo "iPhone  00008130-0001153E2110001C (UDID)   available (paired)   iPhone 15 Pro (iPhone16,1)                physical"
      exit 0 ;;
    "device install")
      for last in "$@"; do :; done
      printf '%s\n' "$last" > "$STUB_LOG_DIR/installed.path"
      exit 0 ;;
    "device process") exit 0 ;;
    "device info") exit 0 ;;
  esac
fi
exit 0
STUB

cat > "$FULL_BIN/pod" <<'STUB'
#!/usr/bin/env bash
printf 'pod %s\n' "$*" >> "${STUB_LOG_DIR:?}/pod.calls"
if [ -n "${STUB_POD_FIX_DIR:-}" ]; then
  [ -f "$STUB_POD_FIX_DIR/Podfile.lock" ] && cp "$STUB_POD_FIX_DIR/Podfile.lock" "$PWD/Podfile.lock"
  if [ -f "$STUB_POD_FIX_DIR/Manifest.lock" ]; then
    mkdir -p "$PWD/Pods"
    cp "$STUB_POD_FIX_DIR/Manifest.lock" "$PWD/Pods/Manifest.lock"
  fi
fi
exit 0
STUB

cat > "$FULL_BIN/pnpm" <<'STUB'
#!/usr/bin/env bash
printf 'pnpm %s\n' "$*" >> "${STUB_LOG_DIR:?}/pnpm.calls"
if [ "${STUB_PNPM_PREBUILD:-}" = "remove-locks" ]; then
  rm -f ios/Podfile.lock ios/Pods/Manifest.lock
fi
exit 0
STUB
chmod +x "$FULL_BIN/xcodebuild" "$FULL_BIN/xcrun" "$FULL_BIN/pod" "$FULL_BIN/pnpm"

make_repo() { # make_repo <name> -> prints scenario dir
  local name="$1"
  local dir="$TMP/sc-$name"
  rm -rf "$dir"
  mkdir -p "$dir/logs" "$dir/repo/scripts" "$dir/repo/apps/mobile/src" \
    "$dir/repo/apps/mobile/ios/Nini" "$dir/repo/apps/mobile/ios/Pods"
  cp "$ROOT/scripts/ios-device.sh" "$ROOT/scripts/ios-build-stamp.sh" "$dir/repo/scripts/"
  cat > "$dir/repo/apps/mobile/app.json" <<'EOF'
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
  cat > "$dir/repo/apps/mobile/src/build-info.ts" <<'EOF'
export const BUILD_STAMP_MARKER = 'nini-build:dev:unknown';
EOF
  cat > "$dir/repo/apps/mobile/ios/Nini/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleVersion</key><string>0</string></dict></plist>
EOF
  cat > "$dir/repo/apps/mobile/package.json" <<'EOF'
{ "dependencies": { "react-native-webview": "14.0.1" } }
EOF
  echo "$dir"
}

write_lock() { # write_lock <path> <yes|no: contains react-native-webview>
  local path="$1" webview="$2"
  mkdir -p "$(dirname "$path")"
  if [ "$webview" = "yes" ]; then
    cat > "$path" <<'LOCK'
PODS:
  - react-native-webview (14.0.1)

DEPENDENCIES:
  - react-native-webview (14.0.1)

COCOAPODS: 1.16.2
LOCK
  else
    cat > "$path" <<'LOCK'
PODS:
  - React-Core (0.81.0)

DEPENDENCIES:
  - React-Core (0.81.0)

COCOAPODS: 1.16.2
LOCK
  fi
}

make_stale_product() { # make_stale_product <ios-dir> <CONFIG>
  local app="$1/build/Build/Products/$2-iphoneos/Nini.app"
  mkdir -p "$app"
  cat > "$app/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleVersion</key><string>202001010000</string></dict></plist>
PLIST
  printf 'nini-build:202001010000:unknown' > "$app/main.jsbundle"
}

EXTRA_ENV=""
run_device() { # run_device <scenario-dir> [script args...]
  local dir="$1"; shift
  # shellcheck disable=SC2086
  LAST_OUT="$(env PATH="$FULL_BIN:$PATH" STUB_LOG_DIR="$dir/logs" \
    NINI_DEVICE_GATE_ATTEMPTS=1 NINI_DEVICE_GATE_DELAY=0 $EXTRA_ENV \
    bash "$dir/repo/scripts/ios-device.sh" --device "$UDID" --team TESTTEAM "$@" 2>&1)" \
    && LAST_RC=0 || LAST_RC=$?
}

full_expect() { # full_expect <name> <want_rc> <pattern>...
  local name="$1" want_rc="$2"; shift 2
  if [ "$LAST_RC" -ne "$want_rc" ]; then
    printf 'FAIL %-20s rc=%s (want %s)\n%s\n' "$name" "$LAST_RC" "$want_rc" "$LAST_OUT" >&2
    FAILED=1
    return 0
  fi
  local pattern
  for pattern in "$@"; do
    if ! printf '%s\n' "$LAST_OUT" | grep -Fq -- "$pattern"; then
      printf 'FAIL %-20s output missing %s\n%s\n' "$name" "$pattern" "$LAST_OUT" >&2
      FAILED=1
      return 0
    fi
  done
  printf 'ok   %s\n' "$name"
}

expect_installed() { # expect_installed <name> <scenario-dir> <path-suffix>
  local name="$1" dir="$2" suffix="$3" got=""
  got=$(cat "$dir/logs/installed.path" 2>/dev/null || true)
  case "$got" in
    *"$suffix") printf 'ok   %s\n' "$name" ;;
    *) printf 'FAIL %-20s installed %s (want suffix %s)\n' "$name" "${got:-<nothing>}" "$suffix" >&2; FAILED=1 ;;
  esac
}

# --- T1379: Debug picks Debug-iphoneos, tolerates no main.jsbundle ----------
dir=$(make_repo t1379-debug)
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" yes
write_lock "$dir/repo/apps/mobile/ios/Pods/Manifest.lock" yes
make_stale_product "$dir/repo/apps/mobile/ios" Release
EXTRA_ENV="STUB_XCODE_BUNDLE=auto"
run_device "$dir"
full_expect t1379-debug 0 "JS bundle marker verify skipped" "installed cc.flygpt.nini build"
expect_installed t1379-debug "$dir" "/Debug-iphoneos/Nini.app"

# --- T1379: Release picks Release-iphoneos and verifies the JS marker -------
dir=$(make_repo t1379-release)
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" yes
write_lock "$dir/repo/apps/mobile/ios/Pods/Manifest.lock" yes
make_stale_product "$dir/repo/apps/mobile/ios" Debug
EXTRA_ENV="STUB_XCODE_BUNDLE=auto"
run_device "$dir" --release
full_expect t1379-release 0 "verified build" "installed cc.flygpt.nini build"
expect_installed t1379-release "$dir" "/Release-iphoneos/Nini.app"

# --- T1379: Release with a wrong JS marker still fails through --verify -----
dir=$(make_repo t1379-release-bad-marker)
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" yes
write_lock "$dir/repo/apps/mobile/ios/Pods/Manifest.lock" yes
EXTRA_ENV="STUB_XCODE_BUNDLE=auto STUB_XCODE_MARKER_BUILD=202001010000"
run_device "$dir" --release
full_expect t1379-release-bad-marker 1 "bundled JS build does not match product Info.plist" "--verify"
if [ -f "$dir/logs/installed.path" ]; then
  printf 'FAIL %-20s installed despite bad JS marker\n' t1379-release-bad-marker >&2
  FAILED=1
fi

# --- T1379: a Debug product that does embed a bundle is verified too -------
dir=$(make_repo t1379-debug-with-bundle)
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" yes
write_lock "$dir/repo/apps/mobile/ios/Pods/Manifest.lock" yes
EXTRA_ENV="STUB_XCODE_BUNDLE=yes"
run_device "$dir"
full_expect t1379-debug-with-bundle 0 "verified build" "installed cc.flygpt.nini build"
expect_installed t1379-debug-with-bundle "$dir" "/Debug-iphoneos/Nini.app"

# --- T1379: product Info.plist build must equal this stamp (both configs) ---
dir=$(make_repo t1379-plist-mismatch)
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" yes
write_lock "$dir/repo/apps/mobile/ios/Pods/Manifest.lock" yes
EXTRA_ENV="STUB_XCODE_BUNDLE=auto STUB_XCODE_PLIST_BUILD=202001010000"
run_device "$dir"
full_expect t1379-plist-mismatch 1 "built CFBundleVersion is '202001010000'"

# --- T1379: the exact CONFIG-iphoneos product missing -> clear error --------
dir=$(make_repo t1379-missing-product)
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" yes
write_lock "$dir/repo/apps/mobile/ios/Pods/Manifest.lock" yes
make_stale_product "$dir/repo/apps/mobile/ios" Release
EXTRA_ENV="STUB_XCODE_BUNDLE=auto STUB_XCODE_NO_PRODUCT=1"
run_device "$dir"
full_expect t1379-missing-product 1 "Nini.app not found at" "Debug-iphoneos/Nini.app"

# --- T1380: matching locks that include webview -> pod install skipped -----
dir=$(make_repo t1380-skip)
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" yes
write_lock "$dir/repo/apps/mobile/ios/Pods/Manifest.lock" yes
EXTRA_ENV="STUB_XCODE_BUNDLE=auto"
run_device "$dir"
full_expect t1380-skip 0 "pod install (skipped" "required pods present"
if [ -f "$dir/logs/pod.calls" ]; then
  printf 'FAIL %-20s pod was called\n' t1380-skip >&2
  FAILED=1
fi

# --- T1380: locks equal but both lack webview -> pod install runs; still
#     missing afterwards -> hard failure naming react-native-webview ---------
dir=$(make_repo t1380-missing-webview)
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" no
write_lock "$dir/repo/apps/mobile/ios/Pods/Manifest.lock" no
EXTRA_ENV="STUB_XCODE_BUNDLE=auto"
run_device "$dir"
full_expect t1380-missing-webview 1 "pod install did not fix ios/" "react-native-webview" "--prebuild"
if [ ! -f "$dir/logs/pod.calls" ]; then
  printf 'FAIL %-20s pod install was not triggered\n' t1380-missing-webview >&2
  FAILED=1
fi
if [ -f "$dir/logs/xcodebuild.calls" ]; then
  printf 'FAIL %-20s xcodebuild ran after failed pod lock check\n' t1380-missing-webview >&2
  FAILED=1
fi

# --- T1380: locks lack webview, pod install fixes them -> build proceeds ----
dir=$(make_repo t1380-fixed)
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" no
write_lock "$dir/repo/apps/mobile/ios/Pods/Manifest.lock" no
write_lock "$dir/fix/Podfile.lock" yes
write_lock "$dir/fix/Manifest.lock" yes
EXTRA_ENV="STUB_XCODE_BUNDLE=auto STUB_POD_FIX_DIR=$dir/fix"
run_device "$dir"
full_expect t1380-fixed 0 "pods verified after install" "installed cc.flygpt.nini build"
if [ "$(wc -l < "$dir/logs/pod.calls" 2>/dev/null | tr -d ' ')" != "1" ]; then
  printf 'FAIL %-20s expected exactly one pod install call\n' t1380-fixed >&2
  FAILED=1
fi

# --- T1380: only Podfile.lock has webview (manifest differs) -> pod install --
dir=$(make_repo t1380-diff)
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" yes
write_lock "$dir/repo/apps/mobile/ios/Pods/Manifest.lock" no
write_lock "$dir/fix/Podfile.lock" yes
write_lock "$dir/fix/Manifest.lock" yes
EXTRA_ENV="STUB_XCODE_BUNDLE=auto STUB_POD_FIX_DIR=$dir/fix"
run_device "$dir"
full_expect t1380-diff 0 "pod install (ios/Pods/Manifest.lock differs" "pods verified after install"
if [ ! -f "$dir/logs/pod.calls" ]; then
  printf 'FAIL %-20s pod install was not triggered\n' t1380-diff >&2
  FAILED=1
fi

# --- T1380: Manifest.lock missing -> pod install ----------------------------
dir=$(make_repo t1380-no-manifest)
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" yes
rm -f "$dir/repo/apps/mobile/ios/Pods/Manifest.lock"
write_lock "$dir/fix/Podfile.lock" yes
write_lock "$dir/fix/Manifest.lock" yes
EXTRA_ENV="STUB_XCODE_BUNDLE=auto STUB_POD_FIX_DIR=$dir/fix"
run_device "$dir"
full_expect t1380-no-manifest 0 "no ios/Pods/Manifest.lock" "pods verified after install"

# --- T1380: --prebuild removes locks, script reinstalls and verifies --------
dir=$(make_repo t1380-prebuild)
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" yes
write_lock "$dir/repo/apps/mobile/ios/Pods/Manifest.lock" yes
write_lock "$dir/fix/Podfile.lock" yes
write_lock "$dir/fix/Manifest.lock" yes
EXTRA_ENV="STUB_XCODE_BUNDLE=auto STUB_PNPM_PREBUILD=remove-locks STUB_POD_FIX_DIR=$dir/fix"
run_device "$dir" --prebuild
full_expect t1380-prebuild 0 "pod install (no ios/Podfile.lock" "pods verified after install" "installed cc.flygpt.nini build"
if [ ! -f "$dir/logs/pnpm.calls" ] || [ ! -f "$dir/logs/pod.calls" ]; then
  printf 'FAIL %-20s prebuild/pod stub not called\n' t1380-prebuild >&2
  FAILED=1
fi

# --- T1380: package.json without webview does not require it in the lock ----
dir=$(make_repo t1380-no-declared-dep)
printf '{ "dependencies": { "expo": "54.0.0" } }\n' > "$dir/repo/apps/mobile/package.json"
write_lock "$dir/repo/apps/mobile/ios/Podfile.lock" no
write_lock "$dir/repo/apps/mobile/ios/Pods/Manifest.lock" no
EXTRA_ENV="STUB_XCODE_BUNDLE=auto"
run_device "$dir"
full_expect t1380-no-declared-dep 0 "pod install (skipped"
if [ -f "$dir/logs/pod.calls" ]; then
  printf 'FAIL %-20s pod was called without a declared webview dep\n' t1380-no-declared-dep >&2
  FAILED=1
fi

if [ "$FAILED" != "0" ]; then
  echo "ios-device tests: FAILED" >&2
  exit 1
fi
echo "ios-device tests: all passed"
