#!/usr/bin/env bash
#
# deploy-web.sh -- install a web console bundle into a static root, with backups.
#
# This is the *only* deployment path for the static site (`apps/web/dist`).
# CI (`.github/workflows/deploy-web.yml`) and a person at a shell both run this
# script, so the two can never drift: the CI job is just a wrapper that copies
# the tarball over, calls `bash deploy-web.sh <tarball> <root>` and then curls
# the public site.
#
# What it does, in order
#   1. validates the tarball (exists, is a gzip tar, has index.html and
#      home.html at its root — T1345: `/` is the landing page, `/console` the
#      console shell);
#   2. snapshots the current $root to $root.bak-YYYYmmdd-HHMMSS (keeps 5);
#   3. extracts the tarball over $root (stale hashed assets survive on purpose:
#      a browser holding an old index.html can still fetch its /assets/*);
#   4. restores ownership/permissions;
#   5. asserts the new index.html references /assets/ and home.html carries the
#      /console entry;
#   6. records $root.deploy-last so a failed CI run can name the backup.
#
# `--rollback` restores the newest backup instead of extracting a tarball. It is
# the same code path used by the CI rollback dispatch input, so a rollback never
# depends on an artifact that has already been cleaned up.
#
# usage:
#   deploy-web.sh [options] <tarball> [root]
#   deploy-web.sh [options] --rollback [root]
#
# options:
#   --rollback       restore the newest $root.bak-* snapshot, no tarball needed
#   --owner USER     chown -R USER:GROUP (default: www-data when running as root
#                    and that user exists, else the current user)
#   --keep N         how many backups to retain (default 5, or $KEEP_BACKUPS)
#   -h, --help       show this help
#
# exit codes: 0 ok; 1 usage error; 2 any step failed (the message names the step)

set -euo pipefail

PROG="deploy-web.sh"
KEEP_BACKUPS="${KEEP_BACKUPS:-5}"

log() { printf '%s: %s\n' "$PROG" "$*"; }

# die <step>: <message> -- every failure names the step it happened in, so the
# CI log line alone is enough to tell "backup failed" from "smoke test failed".
die() {
  printf '%s: ERROR: %s\n' "$PROG" "$*" >&2
  exit 2
}

usage() {
  cat <<EOF
usage:
  $PROG [options] <tarball> [root]
  $PROG [options] --rollback [root]

options:
  --rollback       restore the newest \$root.bak-* snapshot, no tarball needed
  --owner USER     chown -R USER:GROUP (default: www-data as root, else you)
  --keep N         how many backups to retain (default 5, or \$KEEP_BACKUPS)
  -h, --help       show this help

arguments:
  tarball          nini-web-<sha>.tar.gz, packed with -C apps/web/dist .
  root             static root owned by nginx (default /var/www/nini)

examples:
  bash scripts/deploy-web.sh nini-web-abc1234.tar.gz
  bash scripts/deploy-web.sh --owner deploy:deploy ./nini-web-abc1234.tar.gz /srv/nini
  bash scripts/deploy-web.sh --rollback /var/www/nini
EOF
}

mode=deploy
owner=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --rollback) mode=rollback; shift ;;
    --owner)
      [ "$#" -ge 2 ] || die "usage: --owner needs a value (e.g. --owner www-data)"
      owner="$2"
      shift 2
      ;;
    --owner=*) owner="${1#*=}"; shift ;;
    --keep)
      [ "$#" -ge 2 ] || die "usage: --keep needs a number"
      KEEP_BACKUPS="$2"
      shift 2
      ;;
    --keep=*) KEEP_BACKUPS="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    --) shift; break ;;
    -*) die "usage: unknown option '$1' (see --help)" ;;
    *) break ;;
  esac
done

case "$KEEP_BACKUPS" in
  ''|*[!0-9]*) die "usage: --keep must be a positive integer, got '$KEEP_BACKUPS'" ;;
esac
[ "$KEEP_BACKUPS" -ge 1 ] || die "usage: --keep must be >= 1, got '$KEEP_BACKUPS'"

if [ "$mode" = rollback ]; then
  root="${1:-/var/www/nini}"
  [ "$#" -le 1 ] || die "usage: --rollback takes at most one argument (root), got $#"
else
  [ "$#" -ge 1 ] || die "usage: missing <tarball> (see --help)"
  tarball="$1"
  root="${2:-/var/www/nini}"
  [ "$#" -le 2 ] || die "usage: too many arguments (see --help)"
fi

case "$root" in
  ""|/) die "usage: refusing to use '$root' as the deployment root" ;;
  /*) ;;
  *) die "usage: root must be an absolute path, got '$root'" ;;
esac
# No trailing slash: keeps "$root.bak-*" and "$root.deploy-last" predictable.
root="${root%/}"

ts="$(date +%Y%m%d-%H%M%S)"
backup_dir=""
marker="${root}.deploy-last"

resolve_owner() {
  if [ -n "$owner" ]; then
    printf '%s' "$owner"
    return
  fi
  if [ "$(id -u)" -eq 0 ]; then
    if id -u www-data >/dev/null 2>&1; then
      printf '%s' "www-data:www-data"
      return
    fi
    if id -u nginx >/dev/null 2>&1; then
      printf '%s' "nginx:nginx"
      return
    fi
  fi
  printf '%s:%s' "$(id -un)" "$(id -gn)"
}

fix_permissions() {
  local who
  who="$(resolve_owner)"
  chown -R "$who" "$root" || die "permissions: chown -R '$who' '$root' failed"
  find "$root" -type d -exec chmod 0755 {} + \
    || die "permissions: chmod 0755 on directories failed"
  find "$root" -type f -exec chmod 0644 {} + \
    || die "permissions: chmod 0644 on files failed"
  log "permissions: $root owned by $who, dirs 0755, files 0644"
}

prune_backups() {
  local seen=0 dir
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    seen=$((seen + 1))
    if [ "$seen" -gt "$KEEP_BACKUPS" ]; then
      log "prune: removing old backup '$dir' (keeping $KEEP_BACKUPS)"
      rm -rf -- "$dir" || die "prune: rm -rf '$dir' failed"
    fi
  done < <(ls -1dt "${root}.bak-"* 2>/dev/null || true)
}

assert_assets_reference() {
  [ -f "$root/index.html" ] || die "verify: '$root/index.html' is missing after deploy"
  if ! grep -q '/assets/' "$root/index.html"; then
    die "verify: '$root/index.html' does not reference /assets/ -- wrong or empty bundle"
  fi
  log "verify: index.html references /assets/"
}

assert_landing_page() {
  [ -f "$root/home.html" ] || die "verify: '$root/home.html' is missing after deploy"
  if ! grep -q 'href="/console"' "$root/home.html"; then
    die "verify: '$root/home.html' has no /console entry -- wrong or empty landing page"
  fi
  log "verify: home.html carries the /console entry"
}

do_rollback() {
  [ -d "$root" ] || die "rollback: '$root' does not exist, nothing to roll back"
  local latest
  latest="$(ls -1dt "${root}.bak-"* 2>/dev/null | head -n 1 || true)"
  [ -n "$latest" ] || die "rollback: no snapshot matching '${root}.bak-*' found"
  [ -d "$latest" ] || die "rollback: '$latest' is not a directory"
  [ -f "$latest/index.html" ] \
    || die "rollback: '$latest' has no index.html -- refusing to restore a partial snapshot"

  log "rollback: restoring '$latest' -> '$root'"
  find "$root" -mindepth 1 -delete || die "rollback: failed to clear '$root'"
  cp -a "$latest"/. "$root"/ || die "rollback: cp -a from '$latest' failed"
  fix_permissions
  assert_assets_reference
  # Pre-T1345 snapshots predate home.html; rolling back to one must still work.
  if [ -f "$root/home.html" ]; then
    assert_landing_page
  else
    log "warn: restored snapshot has no home.html (pre-T1345 backup)"
  fi
  {
    printf 'time=%s\n' "$ts"
    printf 'mode=rollback\n'
    printf 'restored_from=%s\n' "$latest"
    printf 'operator=%s\n' "$(id -un)"
  } >"$marker" || log "warn: could not write marker '$marker' (continuing)"
  log "rollback: done -- '$root' is now the snapshot from '$latest'"
  log "rollback: to go forward again, deploy a tarball (the snapshot is kept)"
}

do_deploy() {
  [ -f "$tarball" ] || die "tarball: '$tarball' is not a file"
  [ -r "$tarball" ] || die "tarball: '$tarball' is not readable"
  local listing
  listing="$(tar -tzf "$tarball")" \
    || die "tarball: '$tarball' is not a readable gzip tar archive"
  grep -qE '^(\./)?index\.html$' <<<"$listing" \
    || die "tarball: '$tarball' has no index.html at the archive root (pack with: tar -czf x.tgz -C apps/web/dist .)"
  grep -qE '^(\./)?home\.html$' <<<"$listing" \
    || die "tarball: '$tarball' has no home.html at the archive root (the build must ship public/home.html -> dist/home.html)"
  log "tarball: '$tarball' ok ($(printf '%s\n' "$listing" | wc -l | tr -d ' ') entries)"

  if [ -d "$root" ]; then
    backup_dir="${root}.bak-${ts}"
    local n=1
    while [ -e "$backup_dir" ]; do
      backup_dir="${root}.bak-${ts}-${n}"
      n=$((n + 1))
    done
    cp -a "$root" "$backup_dir" \
      || die "backup: cp -a '$root' -> '$backup_dir' failed"
    log "backup: '$root' -> '$backup_dir'"
  else
    log "backup: '$root' does not exist yet, creating it (first deploy, no snapshot)"
    mkdir -p "$root" || die "extract: mkdir -p '$root' failed"
  fi

  tar -xzf "$tarball" -C "$root" \
    || die "extract: tar -xzf '$tarball' -C '$root' failed"
  log "extract: '$tarball' -> '$root'"

  fix_permissions
  assert_assets_reference
  assert_landing_page

  {
    printf 'time=%s\n' "$ts"
    printf 'mode=deploy\n'
    printf 'tarball=%s\n' "$tarball"
    printf 'backup=%s\n' "${backup_dir:-<none: first deploy>}"
    printf 'operator=%s\n' "$(id -un)"
  } >"$marker" || log "warn: could not write marker '$marker' (continuing)"

  prune_backups

  log "deployed: '$tarball' -> '$root'"
  if [ -n "$backup_dir" ]; then
    log "rollback: bash $0 --rollback '$root'   (restores '$backup_dir')"
  fi
}

if [ "$mode" = rollback ]; then
  do_rollback
else
  do_deploy
fi
