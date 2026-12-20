#!/usr/bin/env bash
#
# deploy-nge-web.sh -- publish the NGE Web runtime export to the production
# static host (same origin as the web console at https://nini.flygpt.cc).
#
# Source: apps/nini-game-runtime/build/web (created by
#   apps/nini-game-runtime/scripts/build-web-runtime.sh; override with --src).
# Target:
#   host  $NINI_DEPLOY_HOST  (default root@120.27.195.16)
#   root  $NINI_DEPLOY_ROOT  (default /opt/nini/web/games/nge/web)
#   optional: NINI_DEPLOY_PORT, NINI_DEPLOY_SSH_OPTS
#
# What it does, in order
#   1. validates the local bundle (index.html / index.js / index.wasm / index.pck
#      exist and are non-empty);
#   2. tars + scp's it to a temp path on the host;
#   3. on the host: extracts into <root>.staging-<ts>, verifies the four files,
#      snapshots the live tree to <root>.bak-<ts> (keeps 5), swaps the new tree
#      in (rename), sets 0755/0644, prunes old backups;
#   4. prints curl verification hints and the rollback command.
#
# A failed upload/extract never touches the live tree: the new files stay in a
# staging directory and the old <root> is renamed back if the swap fails.
# Keystores, passwords or keys never live in this script (ssh agent/keychain is
# expected, like scripts/deploy-web.sh).
#
# Usage:
#   scripts/deploy-nge-web.sh [--src <dir>] [--keep N] [--dry-run]
#   scripts/deploy-nge-web.sh --rollback
#
# Exit codes: 0 ok; 1 usage error; 2 deploy/rollback step failed.
set -euo pipefail

PROG="deploy-nge-web.sh"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

HOST="${NINI_DEPLOY_HOST:-root@120.27.195.16}"
ROOT="${NINI_DEPLOY_ROOT:-/opt/nini/web/games/nge/web}"
PORT="${NINI_DEPLOY_PORT:-}"
SRC="${REPO_ROOT}/apps/nini-game-runtime/build/web"
KEEP="${NINI_DEPLOY_KEEP:-5}"
MODE="deploy"
DRY_RUN=0

log() { printf '%s: %s\n' "$PROG" "$*"; }
die() { printf '%s: ERROR: %s\n' "$PROG" "$*" >&2; exit 2; }
usage() {
  cat <<EOF
usage:
  $PROG [--src <dir>] [--keep N] [--dry-run]
  $PROG --rollback

environment:
  NINI_DEPLOY_HOST   ssh destination        (default root@120.27.195.16)
  NINI_DEPLOY_ROOT   remote static dir      (default /opt/nini/web/games/nge/web)
  NINI_DEPLOY_PORT   ssh port (optional)
  NINI_DEPLOY_SSH_OPTS extra ssh options (optional, word-split)
  NINI_DEPLOY_KEEP   backups kept on host   (default 5)

examples:
  apps/nini-game-runtime/scripts/build-web-runtime.sh
  $PROG --dry-run
  $PROG
  $PROG --rollback
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --src)
      [[ $# -ge 2 && -n "${2:-}" ]] || { echo "error: --src needs a directory" >&2; exit 1; }
      SRC="$2"; shift 2 ;;
    --src=*)
      SRC="${1#*=}"; shift ;;
    --keep)
      [[ $# -ge 2 ]] || { echo "error: --keep needs a number" >&2; exit 1; }
      KEEP="$2"; shift 2 ;;
    --keep=*)
      KEEP="${1#*=}"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --rollback) MODE="rollback"; shift ;;
    -h|--help) usage; exit 0 ;;
    --) shift; break ;;
    -*) echo "error: unknown option '$1' (see --help)" >&2; exit 1 ;;
    *) echo "error: unexpected argument '$1' (see --help)" >&2; exit 1 ;;
  esac
done

case "${KEEP}" in
  ''|*[!0-9]*) echo "error: --keep must be a positive integer, got '${KEEP}'" >&2; exit 1 ;;
esac
[[ "${KEEP}" -ge 1 ]] || { echo "error: --keep must be >= 1" >&2; exit 1; }
case "${ROOT}" in
  ""|/) die "refusing to deploy to '${ROOT}'" ;;
  /*) ;;
  *) die "NINI_DEPLOY_ROOT must be an absolute path, got '${ROOT}'" ;;
esac
ROOT="${ROOT%/}"
[[ -n "${HOST}" ]] || die "NINI_DEPLOY_HOST is empty"

SSH_ARGS=()
SCP_ARGS=()
if [[ -n "${PORT}" ]]; then
  SSH_ARGS+=(-p "${PORT}")
  SCP_ARGS+=(-P "${PORT}")
fi
if [[ -n "${NINI_DEPLOY_SSH_OPTS:-}" ]]; then
  # shellcheck disable=SC2206
  EXTRA_SSH=(${NINI_DEPLOY_SSH_OPTS})
  SSH_ARGS+=("${EXTRA_SSH[@]}")
  SCP_ARGS+=("${EXTRA_SSH[@]}")
fi

TS="$(date +%Y%m%d-%H%M%S)"

do_rollback() {
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    log "dry-run: would restore newest ${ROOT}.bak-* on ${HOST} to ${ROOT}"
    return 0
  fi
  ssh ${SSH_ARGS[@]+"${SSH_ARGS[@]}"} "${HOST}" "bash -s -- $(printf '%q' "${ROOT}")" <<'REMOTE'
set -euo pipefail
root=$1
latest="$(ls -1dt "${root}.bak-"* 2>/dev/null | head -n 1 || true)"
if [ -z "${latest}" ] || [ ! -d "${latest}" ]; then
  echo "error: no ${root}.bak-* snapshot found on host" >&2
  exit 2
fi
if [ ! -s "${latest}/index.html" ]; then
  echo "error: ${latest} has no index.html — refusing to restore a partial snapshot" >&2
  exit 2
fi
staging="${root}.restore-$$"
old="${root}.old-$$"
rm -rf "${staging}"
cp -a "${latest}" "${staging}"
if [ -d "${root}" ]; then
  mv "${root}" "${old}"
fi
if mv "${staging}" "${root}"; then
  rm -rf "${old}"
else
  [ -d "${old}" ] && mv "${old}" "${root}" || true
  echo "error: rollback swap failed, previous tree restored" >&2
  exit 2
fi
echo "ROLLBACK_OK root=${root} restored_from=${latest}"
REMOTE
  log "rollback complete on ${HOST}:${ROOT}"
}

if [[ "${MODE}" = "rollback" ]]; then
  do_rollback
  exit 0
fi

[[ -d "${SRC}" ]] || die "source directory not found: ${SRC} (run apps/nini-game-runtime/scripts/build-web-runtime.sh)"
for required in index.html index.js index.wasm index.pck; do
  [[ -s "${SRC}/${required}" ]] \
    || die "source bundle is missing ${required}: ${SRC} (run apps/nini-game-runtime/scripts/build-web-runtime.sh)"
done
TOTAL_SIZE="$(du -sh "${SRC}" | awk '{print $1}')"
log "source: ${SRC} (${TOTAL_SIZE})"
log "target: ${HOST}:${ROOT} (keep ${KEEP} backups)"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  log "dry-run: would upload index.html/index.js/index.wasm/index.pck,"
  log "dry-run: stage -> verify -> backup ${ROOT}.bak-${TS} -> swap -> prune"
  log "dry-run: nothing was sent to ${HOST}"
  exit 0
fi

TGZ="$(mktemp "${TMPDIR:-/tmp}/nge-web-${TS}.XXXXXX.tgz")"
cleanup() { rm -f "${TGZ}"; }
trap cleanup EXIT

tar -czf "${TGZ}" -C "${SRC}" .
log "packed $(wc -c < "${TGZ}" | tr -d ' ') bytes"

REMOTE_TMP="/tmp/nge-web-${TS}-$$.tgz"
scp ${SCP_ARGS[@]+"${SCP_ARGS[@]}"} "${TGZ}" "${HOST}:${REMOTE_TMP}" || die "scp failed (${HOST}:${REMOTE_TMP})"
log "uploaded -> ${HOST}:${REMOTE_TMP}"

ssh ${SSH_ARGS[@]+"${SSH_ARGS[@]}"} "${HOST}" \
  "bash -s -- $(printf '%q' "${ROOT}") $(printf '%q' "${REMOTE_TMP}") $(printf '%q' "${KEEP}") $(printf '%q' "${TS}")" <<'REMOTE' \
  || die "remote deploy failed; live tree was not replaced (staging/backup paths are printed above)"
set -euo pipefail
root=$1
tmp=$2
keep=$3
ts=$4

if [ ! -f "${tmp}" ]; then
  echo "error: uploaded archive ${tmp} is missing" >&2
  exit 2
fi
staging="${root}.staging-${ts}"
backup="${root}.bak-${ts}"
rm -rf "${staging}"
mkdir -p "$(dirname "${root}")" "${staging}"
if ! tar -xzf "${tmp}" -C "${staging}"; then
  rm -f "${tmp}"
  rm -rf "${staging}"
  echo "error: tar extract failed" >&2
  exit 2
fi
rm -f "${tmp}"

for f in index.html index.js index.wasm index.pck; do
  if [ ! -s "${staging}/${f}" ]; then
    rm -rf "${staging}"
    echo "error: uploaded bundle is missing ${f}; live tree untouched" >&2
    exit 2
  fi
done
find "${staging}" -type d -exec chmod 0755 {} +
find "${staging}" -type f -exec chmod 0644 {} +

if [ -d "${root}" ]; then
  cp -a "${root}" "${backup}"
  echo "backup: ${root} -> ${backup}"
  old="${root}.old-${ts}"
  mv "${root}" "${old}"
  if mv "${staging}" "${root}"; then
    rm -rf "${old}"
  else
    mv "${old}" "${root}" || true
    echo "error: swap failed; previous tree restored" >&2
    exit 2
  fi
else
  echo "backup: ${root} did not exist (first deploy)"
  mv "${staging}" "${root}"
fi

if ls -1dt "${root}.bak-"* >/dev/null 2>&1; then
  ls -1dt "${root}.bak-"* | awk -v keep="${keep}" 'NR > keep' | while IFS= read -r dir; do
    [ -n "${dir}" ] && rm -rf -- "${dir}"
  done
fi
printf 'time=%s\nmode=deploy\n' "${ts}" > "${root}.deploy-last" 2>/dev/null || true

echo "DEPLOY_OK root=${root} backup=${backup}"
du -sh "${root}" || true
ls -lh "${root}/index.html" "${root}/index.js" "${root}/index.wasm" "${root}/index.pck"
REMOTE

log "deployed to ${HOST}:${ROOT}"
log "verify (from your machine):"
log "  curl -sI https://nini.flygpt.cc/games/nge/web/index.html"
log "  curl -sI https://nini.flygpt.cc/games/nge/web/index.wasm   # expect content-type: application/wasm"
log "  curl -s https://nini.flygpt.cc/games/nge/web/index.pck | wc -c"
log "rollback: bash ${SCRIPT_DIR}/deploy-nge-web.sh --rollback"
