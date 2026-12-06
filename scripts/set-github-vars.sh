#!/usr/bin/env bash
# Set the GitHub Actions repository variables the workflows read.
#
# The repository moved to flygpt-cc/Nini; workflows on the new repo start with
# no variables, so the optional mirrors are empty and CI falls back to the
# public registries. This script fills the three mirrors and leaves
# PUBLISH_TO_PYPI off (publishing is still manual: scripts/release-all.sh).
#
# Requires an authenticated `gh` with admin on the repo:
#   brew install gh && gh auth login
#
# Usage:
#   ./scripts/set-github-vars.sh            # set the variables
#   ./scripts/set-github-vars.sh --dry-run  # print what would be set
set -euo pipefail

REPO="${NINI_REPO_SLUG:-flygpt-cc/Nini}"
PIP_INDEX="${PIP_INDEX_URL:-https://pypi.tuna.tsinghua.edu.cn/simple}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}"
CARGO_MIRROR="${CARGO_MIRROR:-https://rsproxy.cn}"
DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

command -v gh >/dev/null || {
  echo "gh is not installed: brew install gh && gh auth login" >&2
  exit 1
}
if ! gh auth status >/dev/null 2>&1; then
  echo "gh is not authenticated: gh auth login" >&2
  exit 1
fi

set_var() {
  local name="$1" value="$2"
  if [[ "$DRY_RUN" == 1 ]]; then
    printf 'gh variable set %s --body %q --repo %s\n' "$name" "$value" "$REPO"
  else
    gh variable set "$name" --body "$value" --repo "$REPO"
  fi
}

set_var NPM_REGISTRY "$NPM_REGISTRY"
set_var CARGO_MIRROR "$CARGO_MIRROR"
set_var PIP_INDEX_URL "$PIP_INDEX"

if [[ "$DRY_RUN" == 1 ]]; then
  echo "(dry-run: nothing changed)"
else
  echo
  gh variable list --repo "$REPO"
fi
