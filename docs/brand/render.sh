#!/usr/bin/env bash
# Nini brand asset pipeline — SVG/HTML -> PNG/ICNS via headless Chrome.
#
#   bash docs/brand/render.sh
#
# Requirements: macOS, Google Chrome, sips, iconutil, perl. No network, no npm deps.
# Override the browser with CHROME=/path/to/chrome.
#
# Exit code 0 = every asset rendered AND its pixel size matches what the brand spec asks for.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$ROOT/../.." && pwd)"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
SHOT_TIMEOUT_TICKS="${SHOT_TIMEOUT_TICKS:-120}"   # × 0.2s = 24s watchdog per attempt
SHOT_RETRIES="${SHOT_RETRIES:-5}"

if [ ! -x "$CHROME" ]; then
  echo "FATAL: Chrome not found at: $CHROME" >&2
  echo "       set CHROME=/path/to/chrome before running." >&2
  exit 1
fi
for bin in sips iconutil perl; do
  command -v "$bin" >/dev/null || { echo "FATAL: missing $bin" >&2; exit 1; }
done

TMP="$(mktemp -d "${TMPDIR:-/tmp}/nini-brand.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

MANIFEST="$TMP/manifest.txt"
: > "$MANIFEST"
PROFILE="$TMP/chrome-profile"
PROFILE_DIRTY=0
FAILED=0
COUNT=0

# ------------------------------------------------------------------ primitives

# chrome_shot <src|html> <out> <w> <h> — one screenshot.
#   * first attempt reuses a warm profile, retries always get a clean one
#   * as soon as the PNG is written AND stable we kill Chrome instead of waiting for it to exit
#     (headless Chrome often lingers after writing the file, especially under heavy load)
#   * hard watchdog per attempt; a stalled attempt marks the warm profile dirty
chrome_shot() {
  local src="$1" out="$2" w="$3" h="$4"
  local attempt=0
  while [ "$attempt" -le "$SHOT_RETRIES" ]; do
    attempt=$((attempt + 1))
    local profile
    if [ "$attempt" -eq 1 ] && [ "$PROFILE_DIRTY" = 0 ]; then
      profile="$PROFILE"
    else
      profile="$TMP/profile-$attempt-$RANDOM"
    fi
    rm -f "$out"
    "$CHROME" --headless=new --disable-gpu --hide-scrollbars --no-first-run --no-default-browser-check \
      --disable-background-networking --disable-component-update --disable-sync --disable-extensions \
      --disable-features=Translate,MediaRouter --mute-audio --disable-crash-reporter \
      --force-device-scale-factor=1 --window-size="$w,$h" \
      --default-background-color=00000000 \
      --user-data-dir="$profile" \
      --screenshot="$out" "file://$src" >/dev/null 2>&1 &
    local pid=$! ticks=0 last=-1
    while kill -0 "$pid" 2>/dev/null; do
      sleep 0.2
      ticks=$((ticks + 1))
      if [ -s "$out" ]; then
        local sz
        sz="$(stat -f%z "$out" 2>/dev/null || echo 0)"
        if [ "$sz" -gt 0 ] && [ "$sz" = "$last" ]; then
          sleep 0.15
          kill -9 "$pid" 2>/dev/null || true
          break
        fi
        last="$sz"
      fi
      if [ "$ticks" -ge "$SHOT_TIMEOUT_TICKS" ]; then
        kill -9 "$pid" 2>/dev/null || true
        pkill -9 -P "$pid" 2>/dev/null || true
        PROFILE_DIRTY=1
        echo "  WARN  chrome stalled >$((SHOT_TIMEOUT_TICKS / 5))s: $(basename "$out") (attempt $attempt)" >&2
        break
      fi
    done
    wait "$pid" 2>/dev/null || true
    # a written-but-truncated file must not count as success
    if [ -s "$out" ] && sips -g pixelWidth "$out" >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}

# expect <path> <w> <h> — record an output for the final manifest + size assertion.
expect() {
  printf '%s|%s|%s\n' "$1" "$2" "$3" >> "$MANIFEST"
  COUNT=$((COUNT + 1))
}

# shot_svg <src.svg> <out.png> <w> <h> [bg]
#   bg: page backdrop CSS color ("#0B0B10"), or "transparent" (default).
shot_svg() {
  local src="$1" out="$2" w="$3" h="$4" bg="${5:-transparent}"
  local stem html scaled
  stem="$(basename "$out" .png)"
  html="$TMP/$stem-$w.html"
  scaled="$TMP/$stem-$w.svg"

  mkdir -p "$(dirname "$out")"
  # Pin the root <svg> to the requested pixel box; viewBox keeps the art sharp.
  perl -0pe "s/(<svg\b[^>]*?)\swidth=\"[^\"]*\"/\$1 width=\"$w\"/s; s/(<svg\b[^>]*?)\sheight=\"[^\"]*\"/\$1 height=\"$h\"/s" \
    "$src" > "$scaled"

  {
    printf '<!doctype html><html><head><meta charset="utf-8"><style>'
    printf 'html,body{margin:0;padding:0;overflow:hidden;background:%s}' "$bg"
    printf 'body>svg{display:block;width:%spx;height:%spx}' "$w" "$h"
    printf '</style></head><body>'
    cat "$scaled"
    printf '</body></html>'
  } > "$html"

  if ! chrome_shot "$html" "$out" "$w" "$h"; then
    echo "  FAIL  ${out#$REPO/} (no file produced)" >&2
    FAILED=$((FAILED + 1))
    return 1
  fi
  expect "$out" "$w" "$h"
}

# shot_svg_hidpi <src.svg> <out.png> <target> [bg]
#   Render at 4× then downsample with sips: crisper small icons and avoids
#   Chrome's flaky behaviour at tiny window sizes.
shot_svg_hidpi() {
  local src="$1" out="$2" target="$3" bg="${4:-transparent}"
  local big="$TMP/hidpi-$target.png"
  mkdir -p "$(dirname "$out")"
  shot_svg "$src" "$big" $((target * 4)) $((target * 4)) "$bg" || return 1
  # drop the intermediate (4×) entry from the manifest — the downsampled file is the deliverable
  grep -v "^$big|" "$MANIFEST" > "$MANIFEST.tmp" || true
  mv "$MANIFEST.tmp" "$MANIFEST"
  COUNT=$((COUNT - 1))
  sips -z "$target" "$target" "$big" --out "$out" >/dev/null
  expect "$out" "$target" "$target"
}

# shot_page <src.html> <out.png> <w> <h> — full-page design that lays itself out.
shot_page() {
  local src="$1" out="$2" w="$3" h="$4"
  mkdir -p "$(dirname "$out")"
  if ! chrome_shot "$src" "$out" "$w" "$h"; then
    echo "  FAIL  ${out#$REPO/} (no file produced)" >&2
    FAILED=$((FAILED + 1))
    return 1
  fi
  expect "$out" "$w" "$h"
}

echo "== Nini brand render =="
echo "chrome: $CHROME"
echo

# ------------------------------------------------------------------ 1. marks
echo "-- 1/6 marks"
shot_svg "$ROOT/mark-dark.svg"       "$ROOT/png/mark-dark-512.png"       512 512
shot_svg "$ROOT/mark-light.svg"      "$ROOT/png/mark-light-512.png"      512 512
shot_svg "$ROOT/mark-mono-black.svg" "$ROOT/png/mark-mono-black-512.png" 512 512
shot_svg "$ROOT/mark-mono-white.svg" "$ROOT/png/mark-mono-white-512.png" 512 512
shot_svg "$ROOT/mark-maskable.svg"   "$ROOT/png/mark-maskable-512.png"   512 512
# previews on their real ground, so a reviewer can eyeball contrast
shot_svg "$ROOT/mark-dark.svg"       "$ROOT/png/preview-mark-on-dark.png"       512 512 "#0B0B10"
shot_svg "$ROOT/mark-light.svg"      "$ROOT/png/preview-mark-on-light.png"      512 512 "#FFFFFF"
shot_svg "$ROOT/mark-mono-black.svg" "$ROOT/png/preview-mono-black-on-light.png" 512 512 "#FFFFFF"
shot_svg "$ROOT/mark-mono-white.svg" "$ROOT/png/preview-mono-white-on-dark.png"  512 512 "#0B0B10"

# ------------------------------------------------------------------ 2. lockups
echo "-- 2/6 lockups"
shot_svg "$ROOT/lockup-dark.svg"  "$ROOT/png/lockup-dark-1200.png"  1200 320
shot_svg "$ROOT/lockup-light.svg" "$ROOT/png/lockup-light-1200.png" 1200 320
shot_svg "$ROOT/lockup-dark.svg"  "$ROOT/png/preview-lockup-on-dark.png"  1200 320 "#0B0B10"
shot_svg "$ROOT/lockup-light.svg" "$ROOT/png/preview-lockup-on-light.png" 1200 320 "#FFFFFF"

# ------------------------------------------------------------------ 3. iOS + Android
echo "-- 3/6 iOS + Android"
shot_svg "$ROOT/icon-square.svg"     "$ROOT/icons/ios/AppIcon-1024.png" 1024 1024
shot_svg "$ROOT/icon-rounded.svg"    "$ROOT/icons/android/ic_launcher-512.png" 512 512
shot_svg "$ROOT/mark-foreground.svg" "$ROOT/icons/android/ic_launcher_foreground-432.png" 432 432
shot_svg "$ROOT/icon-background.svg" "$ROOT/icons/android/ic_launcher_background-432.png" 432 432
shot_svg "$ROOT/mark-maskable.svg"   "$ROOT/icons/android/ic_launcher_masking-432.png"    432 432

# ------------------------------------------------------------------ 4. macOS
echo "-- 4/6 macOS iconset -> icon.icns"
ICONSET="$TMP/Nini.iconset"
mkdir -p "$ICONSET"
mac_icon() { # <iconset name> <px>
  local name="$1" px="$2"
  if [ "$px" -ge 512 ]; then
    shot_svg "$ROOT/icon-macos.svg" "$ICONSET/$name" "$px" "$px"
  else
    shot_svg_hidpi "$ROOT/icon-macos.svg" "$ICONSET/$name" "$px"
  fi
}
mac_icon icon_16x16.png      16
mac_icon icon_16x16@2x.png   32
mac_icon icon_32x32.png      32
mac_icon icon_32x32@2x.png   64
mac_icon icon_128x128.png    128
mac_icon icon_128x128@2x.png 256
mac_icon icon_256x256.png    256
mac_icon icon_256x256@2x.png 512
mac_icon icon_512x512.png    512
mac_icon icon_512x512@2x.png 1024

mkdir -p "$ROOT/icons/macos"
cp "$ICONSET/icon_16x16.png"      "$ROOT/icons/macos/icon-16.png"
cp "$ICONSET/icon_32x32.png"      "$ROOT/icons/macos/icon-32.png"
cp "$ICONSET/icon_32x32@2x.png"   "$ROOT/icons/macos/icon-64.png"
cp "$ICONSET/icon_128x128.png"    "$ROOT/icons/macos/icon-128.png"
cp "$ICONSET/icon_256x256.png"    "$ROOT/icons/macos/icon-256.png"
cp "$ICONSET/icon_512x512.png"    "$ROOT/icons/macos/icon-512.png"
cp "$ICONSET/icon_512x512@2x.png" "$ROOT/icons/macos/icon-1024.png"
for s in 16 32 64 128 256 512 1024; do
  expect "$ROOT/icons/macos/icon-$s.png" "$s" "$s"
done
iconutil -c icns "$ICONSET" -o "$ROOT/icons/macos/icon.icns"
echo "  ok    ${ROOT#$REPO/}/icons/macos/icon.icns ($(wc -c < "$ROOT/icons/macos/icon.icns" | tr -d ' ') bytes, $(ls "$ICONSET" | wc -l | tr -d ' ') slices)"

# ------------------------------------------------------------------ 5. web
echo "-- 5/6 web icons"
shot_svg_hidpi "$ROOT/icon-square.svg" "$ROOT/icons/web/favicon-32.png"      32
shot_svg "$ROOT/icon-square.svg" "$ROOT/icons/web/apple-touch-icon-180.png"    180 180
shot_svg "$ROOT/icon-square.svg" "$ROOT/icons/web/icon-192.png"                192 192
shot_svg "$ROOT/icon-square.svg" "$ROOT/icons/web/icon-512.png"                512 512
shot_svg "$ROOT/mark-maskable.svg" "$ROOT/icons/web/icon-maskable-512.png"     512 512
cat > "$ROOT/icons/web/site.webmanifest" <<'JSON'
{
  "name": "Nini",
  "short_name": "Nini",
  "description": "Remote control for coding agents — one daemon, any client.",
  "start_url": "/",
  "display": "standalone",
  "background_color": "#0B0B10",
  "theme_color": "#0B0B10",
  "icons": [
    { "src": "/brand/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
    { "src": "/brand/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" },
    { "src": "/brand/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" },
    { "src": "/brand/apple-touch-icon-180.png", "sizes": "180x180", "type": "image/png" }
  ]
}
JSON
echo "  ok    ${ROOT#$REPO/}/icons/web/site.webmanifest"

# ------------------------------------------------------------------ 6. social + store
echo "-- 6/6 social + store screens"
shot_svg  "$ROOT/social/github-social.svg"    "$ROOT/social/out/github-social-1280x640.png" 1280 640
shot_svg  "$ROOT/social/og-image.svg"         "$ROOT/social/out/og-image-1200x630.png"      1200 630
shot_page "$ROOT/store/screens/phone.html"    "$ROOT/store/out/phone-1290x2796.png"   1290 2796
shot_page "$ROOT/store/screens/tablet.html"   "$ROOT/store/out/tablet-2048x2732.png"  2048 2732
shot_page "$ROOT/store/screens/desktop.html"  "$ROOT/store/out/desktop-2880x1800.png" 2880 1800

# ------------------------------------------------------------------ verify
echo
echo "-- verify every PNG with sips"
while IFS='|' read -r f we he; do
  [ -f "$f" ] || { echo "  MISSING  ${f#$REPO/}"; FAILED=$((FAILED + 1)); continue; }
  got="$(sips -g pixelWidth -g pixelHeight "$f" 2>/dev/null | awk '/pixelWidth/{w=$2} /pixelHeight/{h=$2} END{print w"x"h}')"
  want="${we}x${he}"
  if [ "$got" = "$want" ]; then
    printf '  ok   %-9s %s\n' "$got" "${f#$REPO/}"
  else
    printf '  BAD  %-9s want %-9s %s\n' "$got" "$want" "${f#$REPO/}"
    FAILED=$((FAILED + 1))
  fi
done < "$MANIFEST"

# ------------------------------------------------------------------ mirror to web
echo
echo "-- mirror web-safe assets to apps/web/public/brand"
DEST="$REPO/apps/web/public/brand"
mkdir -p "$DEST"
for f in mark-dark.svg mark-light.svg mark-mono-black.svg mark-mono-white.svg \
         mark-maskable.svg lockup-dark.svg lockup-light.svg; do
  cp "$ROOT/$f" "$DEST/$f"
done
cp "$ROOT/icons/web/favicon-32.png"           "$DEST/favicon-32.png"
cp "$ROOT/icons/web/apple-touch-icon-180.png" "$DEST/apple-touch-icon-180.png"
cp "$ROOT/icons/web/icon-192.png"             "$DEST/icon-192.png"
cp "$ROOT/icons/web/icon-512.png"             "$DEST/icon-512.png"
cp "$ROOT/icons/web/icon-maskable-512.png"    "$DEST/icon-maskable-512.png"
cp "$ROOT/icons/web/site.webmanifest"         "$DEST/site.webmanifest"
cp "$ROOT/social/out/github-social-1280x640.png" "$DEST/github-social-1280x640.png"
cp "$ROOT/social/out/og-image-1200x630.png"      "$DEST/og-image-1200x630.png"
echo "  ok    apps/web/public/brand/ ($(ls -1 "$DEST" | wc -l | tr -d ' ') files)"

echo
echo "== manifest ($COUNT png + 1 icns) =="
while IFS='|' read -r f we he; do
  [ -f "$f" ] || continue
  printf '%-58s %5s x %-5s %9s\n' "${f#$REPO/}" "$we" "$he" "$(wc -c < "$f" | tr -d ' ')B"
done < "$MANIFEST"

echo
if [ "$FAILED" -ne 0 ]; then
  echo "RESULT: FAIL ($FAILED problem(s))"
  exit 1
fi
echo "RESULT: PASS — $COUNT png renders + icon.icns, all pixel sizes verified"
