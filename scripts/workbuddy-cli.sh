#!/usr/bin/env bash
# Run `codebuddy` as the **WorkBuddy** CLI, so an ACP client sees the WorkBuddy
# product (www.workbuddy.cn endpoints, WorkBuddy auth methods, WorkBuddy models)
# instead of the plain CodeBuddy one.
#
# Usage (from a nini `[[runtime.agents]]` command line):
#
#   /path/to/scripts/workbuddy-cli.sh --acp
#
# Why a wrapper at all: the product identity lives in a JSON file shipped inside
# the WorkBuddy.app bundle. The CLI reads it from `ACC_PRODUCT_CONFIG_V3`
# (falling back to `ACC_PRODUCT_CONFIG_PATH`), so the only thing that turns
# `codebuddy` into `workbuddy` is that environment variable being set to the
# file's content before exec.
#
# This script deliberately performs **no login and no network request**: it only
# reads a local file, exports it and `exec`s the real binary (same pid, so
# signals and stdio pipes pass straight through to the ACP client).
#
# Overrides:
#   WORKBUDDY_PRODUCT_JSON  path to product.json (default: the WorkBuddy.app one)
#   WORKBUDDY_CLI           path to the codebuddy binary (default: auto-detect)
#   WORKBUDDY_APP           path to WorkBuddy.app (default: /Applications/WorkBuddy.app)

set -euo pipefail

APP_DIR="${WORKBUDDY_APP:-/Applications/WorkBuddy.app}"
CLI_DIR="${APP_DIR}/Contents/Resources/app.asar.unpacked/cli"
PRODUCT_JSON="${WORKBUDDY_PRODUCT_JSON:-${CLI_DIR}/product.json}"

if [ ! -f "${PRODUCT_JSON}" ]; then
  cat >&2 <<EOF
workbuddy-cli.sh: cannot find the WorkBuddy product config:
  ${PRODUCT_JSON}

WorkBuddy is not installed at "${APP_DIR}" (or the app bundle layout changed).
Set WORKBUDDY_PRODUCT_JSON to a product.json that looks like:

  {"productName": "WorkBuddy", "endpoint": "https://www.workbuddy.cn", "platform": "CLI", ...}

or set WORKBUDDY_APP to the WorkBuddy.app path.
EOF
  exit 1
fi

# Tell "empty/garbage file" apart from "no file": a silently empty export would
# start the plain CodeBuddy CLI, which looks like a WorkBuddy auth bug.
if ! grep -q '"productName"' "${PRODUCT_JSON}"; then
  echo "workbuddy-cli.sh: ${PRODUCT_JSON} does not look like a product.json (no productName)" >&2
  exit 1
fi

if [ -n "${WORKBUDDY_CLI:-}" ]; then
  CLI="${WORKBUDDY_CLI}"
elif command -v codebuddy >/dev/null 2>&1; then
  # The `codebuddy` on PATH (usually ~/.local/bin/codebuddy → the native binary
  # that WorkBuddy's own installer put there) is the binary that honours
  # ACC_PRODUCT_CONFIG_V3 per invocation.
  CLI="$(command -v codebuddy)"
elif [ -x "${CLI_DIR}/bin/codebuddy" ]; then
  # Fallback: the launcher shipped inside the app bundle (a node script).
  CLI="${CLI_DIR}/bin/codebuddy"
else
  cat >&2 <<EOF
workbuddy-cli.sh: cannot find the codebuddy binary.
Looked for:
  codebuddy in \$PATH
  ${CLI_DIR}/bin/codebuddy
Set WORKBUDDY_CLI to the binary to run (e.g. ~/.local/bin/codebuddy).
EOF
  exit 1
fi

# The CLI reads its product identity from here. The whole file is one document,
# so it goes into the variable verbatim (command substitution keeps it intact).
ACC_PRODUCT_CONFIG_V3="$(cat "${PRODUCT_JSON}")"
export ACC_PRODUCT_CONFIG_V3

exec "${CLI}" "$@"
