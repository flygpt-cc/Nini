#!/usr/bin/env bash
# Build the PICO Android APK for the NGE v3 Godot runtime (design §5.1).
#
# Requirements on the build Mac (all checked up front with an explicit message):
#   * Godot 4.3+ (GODOT_BIN or `godot` on PATH or /Applications/Godot.app)
#   * matching Android export templates (release APK + android_source.zip for
#     the Gradle build) installed for that exact Godot version
#   * Android SDK/NDK + JDK configured in Godot Editor Settings
#   * the OpenXR Vendors addon in addons/godotopenxrvendors
#     (scripts/fetch-openxr-vendors.sh — gitignored upstream binaries)
#   * Android signing for release exports: either a local keystore configured
#     in export_presets.cfg, or NGE_ANDROID_KEYSTORE /
#     NGE_ANDROID_KEY_ALIAS / NGE_ANDROID_KEYSTORE_PASSWORD in the environment
#     (injected for the duration of the export and restored afterwards; never
#     commit a keystore or password)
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
PRESETS_FILE="${PROJECT_DIR}/export_presets.cfg"
PRESETS_BACKUP=""
DO_INSTALL=1
SERIAL="${ANDROID_SERIAL:-}"

restore_presets() {
  if [[ -n "${PRESETS_BACKUP}" && -f "${PRESETS_BACKUP}" ]]; then
    cp "${PRESETS_BACKUP}" "${PRESETS_FILE}"
    rm -f "${PRESETS_BACKUP}"
  fi
}
trap restore_presets EXIT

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

GODOT_VERSION_RAW="$("${GODOT}" --version 2>/dev/null | head -n 1 | sed 's/^[^0-9]*//')"
# Keep the release channel: `4.8.stable.official.6b1d9928d` -> `4.8.stable`,
# which is also the export template directory name Godot uses.
GODOT_VERSION="$(printf '%s' "${GODOT_VERSION_RAW}" | sed -E 's/^([0-9]+\.[0-9]+(\.[0-9]+)?\.[a-z0-9]+).*/\1/')"
if [[ ! "${GODOT_VERSION}" =~ ^4\.[0-9]+(\.[0-9]+)?\.[a-z0-9]+$ ]]; then
  echo "error: Godot 4.x required, found '${GODOT_VERSION_RAW}' (${GODOT})." >&2
  exit 1
fi
echo "Godot ${GODOT_VERSION} (${GODOT})"

# Export templates ship per exact version (directory name includes the channel,
# e.g. `4.8.stable`). Android exports also need android_source.zip because the
# OpenXR vendor AAR plugins require the Gradle build.
TEMPLATE_DIR="${HOME}/Library/Application Support/Godot/export_templates/${GODOT_VERSION}"
for required in android_release.apk android_source.zip; do
  if [[ ! -f "${TEMPLATE_DIR}/${required}" ]]; then
    echo "error: Android export templates for Godot ${GODOT_VERSION} are incomplete." >&2
    echo "       Expected ${TEMPLATE_DIR}/${required} (Godot Editor -> Manage Export Templates)." >&2
    exit 1
  fi
done

# OpenXR Vendors plugin (PICO) is required for the XR preset; the preset's
# xr_features/enable_pico_plugin=true fails the export without it.
ADDONS_DIR="${PROJECT_DIR}/addons"
if [[ ! -f "${ADDONS_DIR}/godotopenxrvendors/plugin.gdextension" ]]; then
  echo "error: addons/godotopenxrvendors is missing; the PICO OpenXR vendor plugin must be" >&2
  echo "       installed before a real PICO build. Run scripts/fetch-openxr-vendors.sh." >&2
  exit 1
fi

# Release exports need a release keystore. Keystores/passwords never live in
# git: either the local uncommitted export_presets.cfg already has keystore/release
# configured, or the env vars below are injected into a temporary copy for this
# build and restored afterwards.
if [[ -n "${NGE_ANDROID_KEYSTORE:-}" ]]; then
  if [[ ! -f "${NGE_ANDROID_KEYSTORE}" ]]; then
    echo "error: NGE_ANDROID_KEYSTORE does not exist: ${NGE_ANDROID_KEYSTORE}" >&2
    exit 1
  fi
  if [[ -z "${NGE_ANDROID_KEYSTORE_PASSWORD:-}" ]]; then
    echo "error: NGE_ANDROID_KEYSTORE_PASSWORD is required with NGE_ANDROID_KEYSTORE." >&2
    exit 1
  fi
  PRESETS_BACKUP="$(mktemp)"
  cp "${PRESETS_FILE}" "${PRESETS_BACKUP}"
  python3 - "${PRESETS_FILE}" "${PRESET_NAME}" "${NGE_ANDROID_KEYSTORE}" "${NGE_ANDROID_KEY_ALIAS:-nge}" "${NGE_ANDROID_KEYSTORE_PASSWORD}" <<'PY'
import re, sys

path, preset_name, keystore, alias, password = sys.argv[1:6]
text = open(path, encoding='utf-8').read()
lines = text.splitlines(keepends=True)

# Locate the preset section whose name matches (e.g. name="PICO Android").
preset_index = None
section = None
for line in lines:
    m = re.match(r'^\[([^\]]+)\]\s*$', line.strip())
    if m:
        section = m.group(1)
        continue
    if section and re.fullmatch(r'preset\.\d+', section):
        name_match = re.match(r'^name\s*=\s*"(.*)"\s*$', line.strip())
        if name_match and name_match.group(1) == preset_name:
            preset_index = section.split('.')[1]
            break
if preset_index is None:
    sys.exit(f'error: preset {preset_name!r} not found in export_presets.cfg')

options_section = f'preset.{preset_index}.options'
values = {
    'keystore/release': f'"{keystore}"',
    'keystore/release_user': f'"{alias}"',
    'keystore/release_password': f'"{password}"',
}
out = []
section = None
seen = set()
inserted = False
for line in lines:
    m = re.match(r'^\[([^\]]+)\]\s*$', line.strip())
    if m:
        # Leaving the options block: flush any keys that were not present.
        if section == options_section and not inserted:
            out.extend(f'{k}={v}\n' for k, v in values.items() if k not in seen)
            inserted = True
        section = m.group(1)
        out.append(line)
        continue
    if section == options_section:
        key_match = re.match(r'^(keystore/release(?:_user|_password)?)\s*=', line)
        if key_match:
            key = key_match.group(1)
            out.append(f'{key}={values[key]}\n')
            seen.add(key)
            continue
    out.append(line)
if section == options_section and not inserted:
    if out and not out[-1].endswith('\n'):
        out[-1] += '\n'
    out.extend(f'{k}={v}\n' for k, v in values.items() if k not in seen)
open(path, 'w', encoding='utf-8').write(''.join(out))
PY
fi

# After patching (or not), verify a release keystore is configured.
KEYSTORE_PATH="$(grep -E '^keystore/release=' "${PRESETS_FILE}" | head -n 1 | sed -E 's/^keystore\/release="?([^"]*)"?$/\1/' || true)"
if [[ -z "${KEYSTORE_PATH}" || ! -f "${KEYSTORE_PATH}" ]]; then
  echo "error: release keystore is not configured for preset '${PRESET_NAME}'." >&2
  echo "       Export NGE_ANDROID_KEYSTORE + NGE_ANDROID_KEY_ALIAS + NGE_ANDROID_KEYSTORE_PASSWORD" >&2
  echo "       for this build, or configure keystore/release locally in export_presets.cfg." >&2
  echo "       Never commit a keystore or password." >&2
  exit 1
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
