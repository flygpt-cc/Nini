#!/usr/bin/env bash
# Build the Web export of the NGE v3 Godot runtime (design §5, T1342).
#
# Requirements on the build machine (all checked up front with an explicit
# message):
#   * Godot 4.3+ (GODOT_BIN or `godot` on PATH or /Applications/Godot.app)
#   * matching Web export templates for that exact Godot version:
#     web_nothreads_release.zip (the Web preset sets thread_support=false, so
#     the page needs no COOP/COEP headers)
#   * project.godot + export_presets.cfg with a `Web` preset
#   * the OpenXR Vendors addon in addons/godotopenxrvendors is only needed for
#     the PICO preset; if it is missing a warning is printed (the Web export
#     still runs), see scripts/fetch-openxr-vendors.sh
#
# Output (default: build/web, gitignored):
#   index.html  index.js  index.wasm  index.pck  (+ icon / audio worklets)
# The pck is built with export_filter="all_resources", so the built-in packs
# (com.nini.demo.blocks, com.nini.demo.vr-screen, com.nini.game.zhaoyun-rescue, com.nini.game.copper-bay)
# ship inside it, plus the raw OFL Chinese font bytes via include_filter
# (builtin_packs/**/*.bin — the game reads the raw bytes with FileAccess and
# assigns them to FontFile.data; the `.bin` extension keeps Godot from importing
# the font and writing a `.import` sidecar into the pack directory); the script
# verifies their paths are present in the pck.
#
# Usage:
#   scripts/build-web-runtime.sh [--out <dir>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PRESET_NAME="Web"
OUT_DIR="${PROJECT_DIR}/build/web"
PRESETS_FILE="${PROJECT_DIR}/export_presets.cfg"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      [[ $# -ge 2 && -n "${2:-}" ]] || { echo "error: --out needs a directory" >&2; exit 2; }
      OUT_DIR="$2"
      shift 2
      ;;
    --out=*)
      OUT_DIR="${1#*=}"
      [[ -n "${OUT_DIR}" ]] || { echo "error: --out needs a directory" >&2; exit 2; }
      shift
      ;;
    -h|--help)
      sed -n '2,27p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *) echo "error: unknown argument: $1 (see --help)" >&2; exit 2 ;;
  esac
done

case "${OUT_DIR}" in
  /*) ;;
  *) OUT_DIR="${PWD}/${OUT_DIR}" ;;
esac

find_godot() {
  if [[ -n "${GODOT_BIN:-}" && -x "${GODOT_BIN}" ]]; then
    echo "${GODOT_BIN}"
    return 0
  fi
  if command -v godot >/dev/null 2>&1; then
    command -v godot
    return 0
  fi
  if [[ -x "/Applications/Godot.app/Contents/MacOS/Godot" ]]; then
    echo "/Applications/Godot.app/Contents/MacOS/Godot"
    return 0
  fi
  return 1
}

GODOT="$(find_godot || true)"
if [[ -z "${GODOT}" ]]; then
  echo "error: Godot 4 not found. Install Godot 4.3+ or set GODOT_BIN=/path/to/godot." >&2
  exit 1
fi

GODOT_VERSION_RAW="$("${GODOT}" --version 2>/dev/null | head -n 1 | sed 's/^[^0-9]*//')"
# Keep the release channel: `4.8.stable.official.6b1d9928d` -> `4.8.stable`,
# which is also the export template directory name Godot uses.
GODOT_VERSION="$(printf '%s' "${GODOT_VERSION_RAW}" | sed -E 's/^([0-9]+\.[0-9]+(\.[0-9]+)?\.[a-z0-9]+).*/\1/')"
if [[ ! "${GODOT_VERSION}" =~ ^4\.[0-9]+(\.[0-9]+)?\.[a-z0-9]+$ ]]; then
  echo "error: Godot 4.x required, found '${GODOT_VERSION_RAW}' (${GODOT})." >&2
  exit 1
fi
echo "Godot ${GODOT_VERSION} (${GODOT})"

if [[ ! -f "${PROJECT_DIR}/project.godot" ]]; then
  echo "error: ${PROJECT_DIR}/project.godot is missing — run from the Godot project tree." >&2
  exit 1
fi
if [[ ! -f "${PRESETS_FILE}" ]]; then
  echo "error: ${PRESETS_FILE} is missing." >&2
  exit 1
fi
if ! grep -qE '^platform="Web"$' "${PRESETS_FILE}" || ! grep -qE '^name="Web"$' "${PRESETS_FILE}"; then
  echo "error: export_presets.cfg has no 'Web' preset." >&2
  exit 1
fi
if grep -A 30 '^name="Web"$' "${PRESETS_FILE}" | grep -qE '^platform="Web"$'; then
  :
else
  echo "error: the preset named 'Web' is not a Web platform preset." >&2
  exit 1
fi

# The Web preset uses variant/thread_support=false -> web_nothreads_*.zip.
TEMPLATE_DIR="${HOME}/Library/Application Support/Godot/export_templates/${GODOT_VERSION}"
if [[ ! -d "${TEMPLATE_DIR}" && -d "${HOME}/.local/share/godot/export_templates/${GODOT_VERSION}" ]]; then
  TEMPLATE_DIR="${HOME}/.local/share/godot/export_templates/${GODOT_VERSION}"
fi
if [[ ! -f "${TEMPLATE_DIR}/web_nothreads_release.zip" ]]; then
  echo "error: Web export templates for Godot ${GODOT_VERSION} are missing." >&2
  echo "       Expected ${TEMPLATE_DIR}/web_nothreads_release.zip" >&2
  echo "       (Godot Editor -> Manage Export Templates, or install the matching templates)." >&2
  exit 1
fi

if [[ ! -f "${PROJECT_DIR}/addons/godotopenxrvendors/plugin.gdextension" ]]; then
  echo "warning: addons/godotopenxrvendors is missing (PICO OpenXR plugin)." >&2
  echo "         Web export does not use it; run scripts/fetch-openxr-vendors.sh before PICO builds." >&2
fi

mkdir -p "${OUT_DIR}"
# build/ holds exported output and rendered WAVs; keep Godot from importing them
# into the project (otherwise build/audio/*.wav would be packed into index.pck).
touch "${PROJECT_DIR}/build/.gdignore"
echo "Importing project resources..."
IMPORT_OUT="$("${GODOT}" --headless --path "${PROJECT_DIR}" --import 2>&1 || true)"
if printf '%s\n' "${IMPORT_OUT}" | grep -qE 'SCRIPT ERROR|Parse Error|Compile Error'; then
  printf '%s\n' "${IMPORT_OUT}" >&2
  echo "error: GDScript failed to parse/compile during --import (see above)." >&2
  exit 1
fi

INDEX_HTML="${OUT_DIR}/index.html"
echo "Exporting '${PRESET_NAME}' -> ${INDEX_HTML}"
"${GODOT}" --headless --path "${PROJECT_DIR}" --export-release "${PRESET_NAME}" "${INDEX_HTML}"

missing=0
for file in index.html index.js index.wasm index.pck; do
  if [[ ! -s "${OUT_DIR}/${file}" ]]; then
    echo "error: export finished but ${OUT_DIR}/${file} is missing or empty." >&2
    missing=1
  fi
done
if [[ "${missing}" -ne 0 ]]; then
  exit 1
fi

# T1354: Godot's exported index.html ships a default viewport meta without
# `viewport-fit=cover` and no full-screen CSS, so on notched phones (iOS
# WKWebView / Safari) the layout viewport can be inset by the safe area and the
# canvas never reaches the screen edges. Post-process the exported page:
#   * viewport meta: keep user-scalable=no / initial-scale=1.0, add
#     maximum-scale=1.0 and viewport-fit=cover;
#   * inject <style id="nini-fullscreen"> before </head> so html/body/#canvas
#     fill the viewport with no gaps, no scroll and no touch-action panning.
# The Cloudflare beacon (html/head_include) is untouched.
echo "Post-processing ${INDEX_HTML} (viewport-fit=cover + fullscreen canvas CSS)"
if ! command -v python3 >/dev/null 2>&1; then
  echo "error: python3 is required to post-process ${INDEX_HTML}." >&2
  exit 1
fi
python3 - "${INDEX_HTML}" <<'PY'
import re
import sys
from pathlib import Path

path = Path(sys.argv[1])
html = path.read_text(encoding="utf-8")

viewport_content = (
    "width=device-width, user-scalable=no, initial-scale=1.0, "
    "maximum-scale=1.0, viewport-fit=cover"
)
viewport_tag = '<meta name="viewport" content="%s">' % viewport_content
meta_re = re.compile(r'<meta\b[^>]*\bname=["\']viewport["\'][^>]*>', re.IGNORECASE)
if meta_re.search(html):
    html = meta_re.sub(viewport_tag, html, count=1)
elif "</head>" in html:
    html = html.replace("</head>", "  " + viewport_tag + "\n</head>", 1)
else:
    raise SystemExit("error: index.html has no </head> to inject the viewport meta")

fullscreen_css = (
    '<style id="nini-fullscreen">\n'
    "html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; overscroll-behavior: none; }\n"
    "body { position: fixed; inset: 0; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }\n"
    "#canvas { width: 100%; height: 100%; display: block; touch-action: none; }\n"
    "#status { max-width: 100%; }\n"
    "</style>\n"
)
if 'id="nini-fullscreen"' not in html:
    if "</head>" not in html:
        raise SystemExit("error: index.html has no </head> to inject the fullscreen style")
    html = html.replace("</head>", fullscreen_css + "</head>", 1)

if "viewport-fit=cover" not in html or 'id="nini-fullscreen"' not in html:
    raise SystemExit("error: post-processing failed: viewport-fit=cover / fullscreen style missing")
path.write_text(html, encoding="utf-8")
PY
if ! grep -q "viewport-fit=cover" "${INDEX_HTML}" || ! grep -q 'id="nini-fullscreen"' "${INDEX_HTML}"; then
  echo "error: ${INDEX_HTML} is missing viewport-fit=cover or the fullscreen style." >&2
  exit 1
fi
echo "index.html: viewport-fit=cover + fullscreen canvas CSS injected"

# The built-in packs are data resources under res://builtin_packs and the pck
# stores their paths in plain text; fail loudly if they were excluded.
for pack in com.nini.demo.blocks com.nini.demo.vr-screen com.nini.game.zhaoyun-rescue com.nini.game.copper-bay; do
  if ! grep -aq "builtin_packs/${pack}/manifest.json" "${OUT_DIR}/index.pck"; then
    echo "error: index.pck does not contain builtin_packs/${pack} (export_filter?)." >&2
    exit 1
  fi
done
if ! grep -aq "builtin_packs/com.nini.game.zhaoyun-rescue/fonts/NotoSansSC-Zhaoyun.bin" "${OUT_DIR}/index.pck"; then
  echo "error: index.pck does not contain the zhaoyun OFL font (include_filter builtin_packs/**/*.bin?)." >&2
  exit 1
fi
echo "pck: built-in packs present (com.nini.demo.blocks, com.nini.demo.vr-screen, com.nini.game.zhaoyun-rescue, com.nini.game.copper-bay) + zhaoyun OFL font"

echo "Web export ready in ${OUT_DIR}:"
ls -lh "${OUT_DIR}" | sed 's/^/  /'
echo
echo "Next steps:"
echo "  local check:  python3 -m http.server 8080 --directory ${OUT_DIR}"
echo "                open http://127.0.0.1:8080/index.html?pack=com.nini.demo.blocks"
echo "                open http://127.0.0.1:8080/index.html?pack=com.nini.game.zhaoyun-rescue (landscape, fullscreen)"
echo "                open http://127.0.0.1:8080/index.html?pack=com.nini.game.copper-bay (landscape, 3D 5v5 tank)"
echo "  embed in web console: serve ${OUT_DIR} at /games/nge/web/ (or set VITE_NGE_WEB_BASE)"
echo "  deploy:       scripts/deploy-nge-web.sh --src ${OUT_DIR}"
