#!/usr/bin/env bash
# Build the Vision OCR helper. No third-party dependencies: swiftc + system Vision framework.
set -euo pipefail

cd "$(dirname "$0")"

OUT_DIR="build"
BIN="$OUT_DIR/ocr"

if ! command -v swiftc >/dev/null 2>&1; then
  echo "build.sh: swiftc not found. Install Xcode Command Line Tools (xcode-select --install)." >&2
  exit 1
fi

mkdir -p "$OUT_DIR"

# -O keeps OCR per-frame latency low enough for a 1s poll loop.
swiftc -O -o "$BIN" ocr.swift

echo "built: $(pwd)/$BIN"
"$BIN" --help
