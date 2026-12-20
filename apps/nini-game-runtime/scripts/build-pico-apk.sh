#!/usr/bin/env bash
# Build the PICO Android APK for the NGE v3 Godot runtime (design §5.1).
#
# Requirements on the build Mac (all checked up front with an explicit message):
#   * Godot 4.3+ (GODOT_BIN or `godot` on PATH or /Applications/Godot.app)
#   * matching Android export templates installed for that Godot version
#   * Android SDK/NDK + JDK configured in Godot Editor Settings
#   * a PICO device with developer mode + USB debugging for `adb install`
#
# Usage:
#   scripts/build-pico-apk.sh [--no-install] [--serial <adb-serial>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PRESET_NAME="PICO Android"
OUT_DIR="${PROJECT_DIR}/build/pico"
APK_PATH="${OUT_DIR}/nge-pico.apk"
DO_INSTALL=1
SERIAL="${ANDROID_SERIAL:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-install) DO_INSTALL=0; shift ;;
    --serial) SERIAL="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,14p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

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

GODOT_VERSION="$("${GODOT}" --version 2>/dev/null | head -n 1 | sed 's/^[^0-9]*//')"
if [[ ! "${GODOT_VERSION}" =~ ^4\. ]]; then
  echo "error: Godot 4.x required, found '${GODOT_VERSION}' (${GODOT})." >&2
  exit 1
fi
echo "Godot ${GODOT_VERSION} (${GODOT})"

# Export templates ship per exact version (strip channel suffix like .stable).
TEMPLATE_VERSION="${GODOT_VERSION%%.stable}"
TEMPLATE_DIR="${HOME}/Library/Application Support/Godot/export_templates/${TEMPLATE_VERSION}"
if [[ ! -f "${TEMPLATE_DIR}/android_release.apk" && ! -f "${TEMPLATE_DIR}/android_debug.apk" ]]; then
  echo "error: Android export templates for Godot ${TEMPLATE_VERSION} are not installed." >&2
  echo "       Expected ${TEMPLATE_DIR}/android_release.apk (Godot Editor -> Manage Export Templates)." >&2
  exit 1
fi

# OpenXR Vendors plugin (PICO) is required for the XR preset; the preset's
# xr_features/enable_pico_plugin=true fails the export without it.
ADDONS_DIR="${PROJECT_DIR}/addons"
if [[ ! -d "${ADDONS_DIR}/godot_openxr_vendors" ]]; then
  echo "warning: addons/godot_openxr_vendors not found; the PICO OpenXR vendor plugin must be" >&2
  echo "         vendored into ${ADDONS_DIR} before a real PICO build (design §5.1)." >&2
fi

mkdir -p "${OUT_DIR}"
echo "Exporting '${PRESET_NAME}' -> ${APK_PATH}"
"${GODOT}" --headless --path "${PROJECT_DIR}" --export-release "${PRESET_NAME}" "${APK_PATH}"

if [[ ! -f "${APK_PATH}" ]]; then
  echo "error: export finished but ${APK_PATH} was not produced." >&2
  exit 1
fi

if [[ "${DO_INSTALL}" -eq 0 ]]; then
  echo "built ${APK_PATH} (install skipped)"
  exit 0
fi

ADB="${ADB_BIN:-adb}"
if ! command -v "${ADB}" >/dev/null 2>&1; then
  echo "error: adb not found; set ADB_BIN or install platform-tools." >&2
  exit 1
fi
if [[ -n "${SERIAL}" ]]; then
  "${ADB}" -s "${SERIAL}" install -r "${APK_PATH}"
else
  "${ADB}" install -r "${APK_PATH}"
fi
echo "installed ${APK_PATH}; open NGE Runtime on the PICO headset"
