#!/usr/bin/env bash
# Fetch the Godot OpenXR Vendors addon (PICO AARs + GDExtension) into
# apps/nini-game-runtime/addons/godotopenxrvendors.
#
# The addon is ~49 MB of upstream binaries (AARs, .so, framework) and is
# gitignored on purpose: it is a build input, not project source. The version
# and zip sha256 are pinned so a PICO build is reproducible.
#
# Usage:
#   scripts/fetch-openxr-vendors.sh
#   NGE_OPENXR_VENDORS_URL=https://mirror/... scripts/fetch-openxr-vendors.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
VERSION="5.2.1-stable"
SHA256="feeac18cae3274b007607ddd032bdf4aaf3f1f60cba13619b7d7e02019dee2f8"
URL="${NGE_OPENXR_VENDORS_URL:-https://github.com/GodotVR/godot_openxr_vendors/releases/download/${VERSION}/godotopenxrvendorsaddon.zip}"
DEST="${PROJECT_DIR}/addons/godotopenxrvendors"

if [[ -f "${DEST}/plugin.gdextension" ]]; then
  echo "godot_openxr_vendors already installed: ${DEST}"
  exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

echo "Downloading godot_openxr_vendors ${VERSION}..."
curl -fL --retry 3 --retry-delay 2 -o "${TMP_DIR}/addon.zip" "${URL}"

ACTUAL="$(shasum -a 256 "${TMP_DIR}/addon.zip" | awk '{print $1}')"
if [[ "${ACTUAL}" != "${SHA256}" ]]; then
  echo "error: sha256 mismatch for godotopenxrvendorsaddon.zip" >&2
  echo "       expected ${SHA256}" >&2
  echo "       actual   ${ACTUAL}" >&2
  exit 1
fi

unzip -q "${TMP_DIR}/addon.zip" -d "${TMP_DIR}/extract"
SOURCE_DIR="${TMP_DIR}/extract/asset/addons/godotopenxrvendors"
if [[ ! -f "${SOURCE_DIR}/plugin.gdextension" ]]; then
  echo "error: unexpected archive layout (plugin.gdextension not found)" >&2
  exit 1
fi

mkdir -p "${PROJECT_DIR}/addons"
rm -rf "${DEST}"
cp -R "${SOURCE_DIR}" "${DEST}"
echo "installed godot_openxr_vendors ${VERSION} -> ${DEST}"
