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

if [ "$FAILED" != "0" ]; then
  echo "ios-device gate tests: FAILED" >&2
  exit 1
fi
echo "ios-device gate tests: all passed"
