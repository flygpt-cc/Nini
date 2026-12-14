#!/usr/bin/env bash
# T1236 — install-cli.sh must not silently overwrite another channel's `nini`.
#
#   ./scripts/install-cli.test.sh
#
# Runs the real script against a stub `uv` (no network, no build, no touched
# $HOME): the stub creates a venv-shaped directory whose bin/nini prints a
# version. What is under test is prefix linking, the ownership guard, and the
# channel hint printed after a successful install.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALLER="$ROOT/scripts/install-cli.sh"
FAILED=0

tmp="$(mktemp -d "${TMPDIR:-/tmp}/nini-install-test.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/stub"
cat >"$tmp/stub/uv" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
cmd="${1:-}"
shift || true
case "$cmd" in
  build)
    out=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --out-dir) out="$2"; shift 2 ;;
        *) shift ;;
      esac
    done
    [[ -n "$out" ]] || exit 1
    : >"$out/stub-0.0.0-py3-none-any.whl"
    ;;
  venv)
    dir="${!#}"
    mkdir -p "$dir/bin"
    printf '#!/bin/sh\necho "nini 0.1.0"\n' >"$dir/bin/nini"
    chmod +x "$dir/bin/nini"
    ;;
  pip) : ;;
  *) echo "stub uv: unsupported subcommand: $cmd" >&2; exit 1 ;;
esac
STUB
chmod +x "$tmp/stub/uv"

run_installer() { # run_installer <home> <prefix> <venv> [extra args...]
  local home="$1" prefix="$2" venv="$3"
  shift 3
  (cd "$ROOT" && HOME="$home" PATH="$tmp/stub:$PATH" \
    bash "$INSTALLER" --prefix "$prefix" --venv "$venv" "$@")
}

ok() { printf 'ok   %s\n' "$*"; }
fail() {
  printf 'FAIL %s\n' "$*" >&2
  FAILED=1
}

# --- 1. a foreign regular file is never overwritten -------------------------
h1="$tmp/h1"; p1="$tmp/p1"; v1="$tmp/v1"
mkdir -p "$h1" "$p1"
printf '#!/bin/sh\necho OTHER\n' >"$p1/nini"
chmod +x "$p1/nini"
rc=0
out="$(run_installer "$h1" "$p1" "$v1" 2>&1)" || rc=$?
if [[ $rc -ne 0 ]] && grep -q 'OTHER' "$p1/nini"; then
  ok "foreign regular file refused (rc=$rc)"
else
  fail "foreign regular file was overwritten or accepted (rc=$rc)"
fi
if printf '%s' "$out" | grep -q 'uv tool install'; then
  ok "refusal names the uv tool channel"
else
  fail "refusal gives no uv tool install guidance"
fi
if printf '%s' "$out" | grep -q 'pipx install --force'; then
  ok "refusal names the pipx channel and its --force switch"
else
  fail "refusal gives no pipx install --force guidance"
fi

# --- 2. a foreign symlink (e.g. uv tool / pipx) is never overwritten --------
h2="$tmp/h2"; p2="$tmp/p2"; v2="$tmp/v2"
mkdir -p "$h2" "$p2" "$tmp/elsewhere"
printf '#!/bin/sh\necho OTHER\n' >"$tmp/elsewhere/nini"
ln -s "$tmp/elsewhere/nini" "$p2/nini"
rc=0
out="$(run_installer "$h2" "$p2" "$v2" 2>&1)" || rc=$?
if [[ $rc -ne 0 && -L "$p2/nini" && "$(readlink "$p2/nini")" = "$tmp/elsewhere/nini" ]]; then
  ok "foreign symlink refused and left intact (rc=$rc)"
else
  fail "foreign symlink was replaced or accepted (rc=$rc)"
fi

# --- 3. a fresh prefix installs, links, and explains the channel conflict ---
h3="$tmp/h3"; p3="$tmp/p3"; v3="$tmp/v3"
mkdir -p "$h3" "$p3"
rc=0
out="$(run_installer "$h3" "$p3" "$v3" 2>&1)" || rc=$?
if [[ $rc -eq 0 && -L "$p3/nini" && "$(readlink "$p3/nini")" = "$v3/bin/nini" ]]; then
  ok "fresh install links $p3/nini"
else
  fail "fresh install failed (rc=$rc): $out"
fi
if printf '%s' "$out" | grep -q 'uv tool install'; then
  ok "success prints the uv tool channel hint"
else
  fail "success printout has no uv tool install hint"
fi
if printf '%s' "$out" | grep -q 'pipx install --force'; then
  ok "success prints the pipx channel hint"
else
  fail "success printout has no pipx install --force hint"
fi
if printf '%s' "$out" | grep -q 'Upgrade by re-running'; then
  ok "success states how to upgrade"
else
  fail "success does not say how to upgrade"
fi

# --- 4. re-running (upgrade) over our own symlink succeeds ------------------
rc=0
out="$(run_installer "$h3" "$p3" "$v3" 2>&1)" || rc=$?
if [[ $rc -eq 0 && -L "$p3/nini" && "$(readlink "$p3/nini")" = "$v3/bin/nini" ]]; then
  ok "upgrade over own symlink succeeds"
else
  fail "upgrade over own symlink failed (rc=$rc): $out"
fi

# --- 5. --help documents both channels and the switch command ---------------
rc=0
out="$(bash "$INSTALLER" --help 2>&1)" || rc=$?
if [[ $rc -eq 0 ]] && printf '%s' "$out" | grep -q 'uv tool install'; then
  ok "--help documents the uv tool channel"
else
  fail "--help missing uv tool channel guidance (rc=$rc)"
fi
if [[ $rc -eq 0 ]] && printf '%s' "$out" | grep -q 'pipx install --force'; then
  ok "--help documents the pipx channel"
else
  fail "--help missing pipx channel guidance (rc=$rc)"
fi

if [[ $FAILED -eq 0 ]]; then
  echo "all install-cli checks passed"
else
  echo "install-cli checks FAILED" >&2
fi
exit "$FAILED"
