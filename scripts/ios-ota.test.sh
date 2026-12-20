#!/usr/bin/env bash
# T757 — which xcodebuild -destination an OTA build uses, without building.
#
#   ./scripts/ios-ota.test.sh
#
# The destination decision is pure: UDID *shape* plus devicectl's reported
# `reality`. This test drives the `--print-destination` seam (the same function
# the real build calls) and injects the reality through
# NINI_OTA_DEVICE_REALITY, so no phone and no Xcode build are involved.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OTA="$ROOT/scripts/ios-ota.sh"
FAILED=0

# expect <reality> <device-arg> <expected destination>
expect() {
  local reality="$1" device="$2" want="$3" got
  got=$(NINI_OTA_DEVICE_REALITY="$reality" "$OTA" --print-destination --device "$device")
  if [ "$got" = "$want" ]; then
    printf 'ok   reality=%-9s device=%-40s -> %s\n' "$reality" "${device:-<empty>}" "$got"
  else
    printf 'FAIL reality=%-9s device=%-40s -> %s (want %s)\n' \
      "$reality" "${device:-<empty>}" "$got" "$want" >&2
    FAILED=1
  fi
}

# A physical iPhone: target it, so provisioning can register it.
expect physical "00008020-001E15A42632002E" "id=00008020-001E15A42632002E"
# An older 40-hex UDID is still a phone.
expect physical "aabbccddeeff00112233445566778899aabbccdd" "id=aabbccddeeff00112233445566778899aabbccdd"
# A phone-shaped UDID that devicectl does not report as physical stays generic.
expect absent "00008020-001E15A42632002E" "generic/platform=iOS"
expect simulator "00008020-001E15A42632002E" "generic/platform=iOS"
# A simulator UUID is never a device destination, whatever reality says.
expect physical "8CD28B11-BD66-4EEB-ACEF-5D2C39463B30" "generic/platform=iOS"
# Explicit / empty generic requests stay generic.
expect physical "generic" "generic/platform=iOS"
expect physical "" "generic/platform=iOS"
# A device name (not a UDID) cannot be targeted.
expect physical "jerry's iPhone" "generic/platform=iOS"

# Both generated install pages carry the site-wide Cloudflare Web Analytics
# beacon (same token as home.html / console / share pages), so installs are
# counted too. Static check: the real HTML is only written during an OTA build.
beacon_hits=$(grep -c 'static\.cloudflareinsights\.com/beacon\.min\.js' "$OTA" || true)
if [ "$beacon_hits" = "2" ]; then
  echo "ok   install pages: both heredocs carry the Cloudflare beacon ($beacon_hits hits)"
else
  echo "FAIL install pages: expected 2 beacon tags in ios-ota.sh, found $beacon_hits" >&2
  FAILED=1
fi

if [ "$FAILED" != "0" ]; then
  echo "destination tests: FAILED" >&2
  exit 1
fi
echo "destination tests: all passed"
