#!/usr/bin/env bash
# T1170 — the gate tests itself.
#
# `bash -n scripts/gate.sh` only checks syntax; a change that broke the T1166
# fix (all_members returning only pyproject.toml members, so an apps/web change
# printed `affected members: none` and PASS in 1s) would still pass `bash -n`.
# This script is the semantic half: it builds throwaway repos under `mktemp -d`
# (never touching this clone's git state or ~/.local/share/nini), stubs uv/node/
# pnpm/cargo, and asserts the four judgments the gate exists to make:
#
#   1. clean tree                    -> exit 0
#   2. apps/web file changed         -> affected members is apps/web (NOT "none";
#                                       the T1166 regression), build + eslint due
#   3. Python package file changed   -> pytest runs on that member, the ledger
#                                       counts the 3 Python checks and tests=N
#   4. unknown path changed          -> exit 2, UNGATED printed
#
# plus the later fixes that share the same file:
#   T1189  --status: a batch push's tip covers its ancestors; a --no-verify push
#          is still reported; a ledger line without the new fields still works
#   T1198  a failing fast step writes its full output + ledger log=, --status
#          prints it, and a passing run writes no gate-logs
#   T1196  pre-commit refuses a non-whitelisted author; --precheck reports the
#          shared-config user.* and a non-whitelisted commit author
#   T1195  --install writes core.sshCommand keepalive (only when unset); the
#          hook's SIGPIPE hint prints only when the ssh transport is gone
#   T1297  the T1195 --install cases pin GIT_SSH_COMMAND themselves (unset vs
#          set) so the selftest also passes when pre-push inherits the var
#
# Run: bash scripts/gate-selftest.sh   (also called by `gate.sh --fast` when a
# gate file itself is changed, and by CI's style job)
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GATE_SH="${GATE_SH:-$ROOT/scripts/gate.sh}"
PRE_PUSH="${PRE_PUSH:-$ROOT/.githooks/pre-push}"
PRE_COMMIT="${PRE_COMMIT:-$ROOT/.githooks/pre-commit}"
GATE_SELFTEST="$ROOT/scripts/gate-selftest.sh"

# Never let an inherited git environment from a parent hook/outer repo reach the
# throwaway repos below (same list gate.sh unsets at the top, T1193).
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR \
  GIT_PREFIX GIT_CONFIG_PARAMETERS

FAILED=0
ok() { printf 'ok   %s\n' "$*"; }
fail() {
  printf 'FAIL %s\n' "$*" >&2
  FAILED=1
}
has() { case "$1" in *"$2"*) return 0 ;; *) return 1 ;; esac; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/nini-gate-selftest.XXXXXX")" || {
  echo "gate-selftest: mktemp failed" >&2
  exit 1
}
trap 'rm -rf "$tmp"' EXIT

# Commit with an explicit whitelisted identity through the environment, so the
# temp repo never writes user.* into its shared config (T1196 checks that).
commit_all() { # commit_all <repo> <message> [extra git commit args...]
  local repo=$1 msg=$2
  shift 2
  (
    cd "$repo" &&
      git add -A &&
      GIT_AUTHOR_NAME=selftest GIT_AUTHOR_EMAIL=xusai@presence.email \
        GIT_COMMITTER_NAME=selftest GIT_COMMITTER_EMAIL=xusai@presence.email \
        git commit -qm "$msg" "$@"
  )
}

new_repo() { # new_repo <dir>
  local dir=$1
  mkdir -p "$dir/scripts" "$dir/.githooks" "$dir/bin" "$dir/node_modules" \
    "$dir/apps/web" "$dir/apps/pylib" || return 1
  cp "$GATE_SH" "$dir/scripts/gate.sh" || return 1
  [ -f "$GATE_SELFTEST" ] && cp "$GATE_SELFTEST" "$dir/scripts/gate-selftest.sh"
  cp "$PRE_PUSH" "$dir/.githooks/pre-push" || return 1
  cp "$PRE_COMMIT" "$dir/.githooks/pre-commit" || return 1
  chmod +x "$dir/scripts/gate.sh" "$dir/.githooks/pre-push" "$dir/.githooks/pre-commit"
  printf '{"name":"@t/web","scripts":{"test":"true"}}\n' >"$dir/apps/web/package.json"
  printf '[project]\nname = "t-pylib"\n' >"$dir/apps/pylib/pyproject.toml"
  printf '# fixture\n' >"$dir/docs.md"

  cat >"$dir/bin/uv" <<'STUB'
#!/usr/bin/env bash
printf 'uv %s\n' "$*" >>"${STUB_CALL_LOG:?}"
if [ "${1:-}" = "run" ] && [ "${2:-}" = "pytest" ]; then
  printf '%s passed in 0.01s\n' "${STUB_PYTEST_PASS:-3}"
fi
exit 0
STUB
  cat >"$dir/bin/node" <<'STUB'
#!/usr/bin/env bash
printf 'node %s\n' "$*" >>"${STUB_CALL_LOG:?}"
if [ -n "${STUB_NODE_FAIL:-}" ] && printf '%s' "$*" | grep -q "$STUB_NODE_FAIL"; then
  printf '✖ failing test: %s\n' "${STUB_NODE_FAIL}"
  printf '  AssertionError: deliberate selftest failure\n'
  exit 1
fi
exit 0
STUB
  cat >"$dir/bin/pnpm" <<'STUB'
#!/usr/bin/env bash
printf 'pnpm %s\n' "$*" >>"${STUB_CALL_LOG:?}"
exit 0
STUB
  cat >"$dir/bin/cargo" <<'STUB'
#!/usr/bin/env bash
printf 'cargo %s\n' "$*" >>"${STUB_CALL_LOG:?}"
exit 0
STUB
  chmod +x "$dir/bin/"*
  (
    cd "$dir" &&
      git init -q -b main &&
      commit_all "$dir" init
  ) || return 1
}

run_gate() { # run_gate <repo> <state> <args...> -> stdout+stderr, sets RUN_RC
  local repo=$1 state=$2
  shift 2
  RUN_OUT=$(cd "$repo" && PATH="$repo/bin:$PATH" STUB_CALL_LOG="$repo/calls.log" \
    NINI_GATE_STATE_DIR="$state" NINI_GATE_LOAD1=1 NINI_GATE_SOURCE=cli \
    bash scripts/gate.sh "$@" 2>&1)
  RUN_RC=$?
}

# ---------------------------------------------------------------------------
# 1. clean tree -> exit 0 (the three Python checks still run and are counted)
# ---------------------------------------------------------------------------
repo1="$tmp/repo-clean"
if new_repo "$repo1"; then
  run_gate "$repo1" "$repo1/state" --fast --sha HEAD
  if [ "$RUN_RC" -eq 0 ] && has "$RUN_OUT" 'affected members: none' &&
     has "$RUN_OUT" 'plan: 3 check(s) — 0 member step(s) + 0 repo step(s) + 3 python check(s)' &&
     has "$RUN_OUT" 'PASS in'; then
    ok "clean tree: exit 0, plan counts the 3 Python checks (T1222)"
  else
    fail "clean tree did not exit 0 with the expected plan (rc=$RUN_RC)"
    printf '%s\n' "$RUN_OUT" | tail -20 >&2
  fi
  if [ -d "$repo1/state/gate-logs" ]; then
    fail "passing run created gate-logs (T1198: success must leave no logs)"
  else
    ok "passing run leaves no gate-logs (T1198)"
  fi
else
  fail "could not build clean-tree repo"
fi

# ---------------------------------------------------------------------------
# 2. apps/web file changed -> affected apps/web, build + eslint due
#    (this is the T1166 regression: old all_members() only knew pyproject.toml)
# ---------------------------------------------------------------------------
repo2="$tmp/repo-web"
if new_repo "$repo2"; then
  (cd "$repo2" && git checkout -q -b web-change)
  mkdir -p "$repo2/apps/web/scripts"
  printf 'export const x = 1;\n' >"$repo2/apps/web/scripts/probe.mjs"
  commit_all "$repo2" "touch web script"
  run_gate "$repo2" "$repo2/state" --fast --sha HEAD
  if [ "$RUN_RC" -eq 0 ] &&
     has "$RUN_OUT" 'affected members: apps/web' &&
     ! has "$RUN_OUT" 'affected members: none' &&
     grep -q 'pnpm -C apps/web build' "$repo2/calls.log" &&
     grep -q 'pnpm exec eslint apps/web packages/nini-sdk-ts' "$repo2/calls.log"; then
    ok "web change: affected apps/web (not none), build + eslint ran (T1166 regression)"
  else
    fail "web change was not gated as apps/web (rc=$RUN_RC)"
    printf '%s\n' "$RUN_OUT" | tail -25 >&2
    cat "$repo2/calls.log" 2>/dev/null >&2
  fi
  led=$(awk -F'\t' '$2=="fast-pass"' "$repo2/state/push-gate.log" 2>/dev/null | tail -1)
  if has "$led" 'checks=6' &&
     has "$led" 'python_checks=3' &&
     has "$led" 'tests=none'; then
    ok "web change ledger: checks=6 (3 member + 3 python), tests=none (T1222)"
  else
    fail "web change ledger counts wrong: $led"
  fi
else
  fail "could not build web-change repo"
fi

# ---------------------------------------------------------------------------
# 3. Python package file changed -> pytest on that member; tests=N in ledger
# ---------------------------------------------------------------------------
repo3="$tmp/repo-py"
if new_repo "$repo3"; then
  (cd "$repo3" && git checkout -q -b py-change)
  printf 'VALUE = 1\n' >"$repo3/apps/pylib/mod.py"
  commit_all "$repo3" "touch python member"
  run_gate "$repo3" "$repo3/state" --fast --sha HEAD
  if [ "$RUN_RC" -eq 0 ] &&
     has "$RUN_OUT" 'affected members: apps/pylib' &&
     grep -q 'uv run pytest -q apps/pylib' "$repo3/calls.log"; then
    ok "python change: affected apps/pylib and pytest ran on it"
  else
    fail "python change did not run pytest on apps/pylib (rc=$RUN_RC)"
    printf '%s\n' "$RUN_OUT" | tail -25 >&2
    cat "$repo3/calls.log" 2>/dev/null >&2
  fi
  led=$(awk -F'\t' '$2=="fast-pass"' "$repo3/state/push-gate.log" 2>/dev/null | tail -1)
  if has "$led" 'checks=3' &&
     has "$led" 'python_checks=3' &&
     has "$led" 'tests=3'; then
    ok "python change ledger: checks=3, python_checks=3, tests=3 (T1222)"
  else
    fail "python change ledger counts wrong: $led"
  fi
else
  fail "could not build py-change repo"
fi

# ---------------------------------------------------------------------------
# 4. unknown path -> exit 2 + UNGATED (T1166 option C)
# ---------------------------------------------------------------------------
repo4="$tmp/repo-unknown"
if new_repo "$repo4"; then
  (cd "$repo4" && git checkout -q -b unknown-change)
  mkdir -p "$repo4/weird-dir"
  printf 'blob\n' >"$repo4/weird-dir/blob.bin"
  commit_all "$repo4" "touch unknown path"
  run_gate "$repo4" "$repo4/state" --fast --sha HEAD
  if [ "$RUN_RC" -eq 2 ] &&
     has "$RUN_OUT" 'UNGATED: 1 changed path' &&
     has "$RUN_OUT" 'weird-dir/blob.bin'; then
    ok "unknown path: exit 2 and UNGATED lists weird-dir/blob.bin"
  else
    fail "unknown path did not exit 2/UNGATED (rc=$RUN_RC)"
    printf '%s\n' "$RUN_OUT" | tail -20 >&2
  fi
else
  fail "could not build unknown-path repo"
fi

# ---------------------------------------------------------------------------
# 5. T1198: a failing fast step saves its full output, ledger has log=,
#    --status prints that path (output contains the failing test name)
# ---------------------------------------------------------------------------
repo5="$tmp/repo-fail"
if new_repo "$repo5"; then
  (cd "$repo5" && git checkout -q -b fail-change)
  printf 'export const y = 2;\n' >"$repo5/scripts/fail-probe.mjs"
  commit_all "$repo5" "touch repo-level mjs"
  # repo-level .mjs -> `node --check <path>`; stub node fails on fail-probe
  (cd "$repo5" && PATH="$repo5/bin:$PATH" STUB_CALL_LOG="$repo5/calls.log" \
    NINI_GATE_STATE_DIR="$repo5/state" NINI_GATE_LOAD1=1 NINI_GATE_SOURCE=cli \
    STUB_NODE_FAIL=fail-probe.mjs bash scripts/gate.sh --fast --sha HEAD \
    >"$repo5/out.log" 2>&1)
  rc=$?
  led=$(awk -F'\t' '$2=="fast-fail"' "$repo5/state/push-gate.log" 2>/dev/null | tail -1)
  llog=$(printf '%s\n' "$led" | tr '\t' '\n' | awk '{ for (i = 1; i <= NF; i++) if (index($i, "log=") == 1) { print substr($i, 5); exit } }')
  if [ "$rc" -eq 1 ] && has "$led" 'failed=node --check scripts/fail-probe.mjs' &&
     [ -n "$llog" ] && grep -rq 'failing test: fail-probe.mjs' "$llog" 2>/dev/null; then
    ok "failed fast step saved full output in $llog and ledger has log= (T1198)"
  else
    fail "fast failure did not save full output/ledger log= (rc=$rc log=$llog)"
    tail -20 "$repo5/out.log" >&2
    tail -3 "$repo5/state/push-gate.log" 2>/dev/null >&2
  fi
  run_gate "$repo5" "$repo5/state" --status
  if has "$RUN_OUT" 'last fast fail' &&
     has "$RUN_OUT" 'full step output: ' &&
     has "$RUN_OUT" 'gate-logs' &&
     [ -n "$llog" ] && has "$RUN_OUT" "$llog"; then
    ok "--status prints the last fast-fail log path (T1198)"
  else
    fail "--status did not print the last fast-fail log path"
    printf '%s\n' "$RUN_OUT" | head -30 >&2
  fi
else
  fail "could not build failure repo"
fi

# ---------------------------------------------------------------------------
# 6. T1189: --status coverage
#    (a) batch push of 3 commits records only the tip -> 0 uncovered
#    (b) old ledger line (no new fields) still works
#    (c) a --no-verify push is still reported (must not silence real alarms)
# ---------------------------------------------------------------------------
repo6="$tmp/repo-status"
remote6="$tmp/remote-status.git"
if new_repo "$repo6" && git init -q --bare "$remote6"; then
  base6=$(cd "$repo6" && git rev-parse HEAD)
  (cd "$repo6" && git checkout -q -b work)
  for n in 1 2 3; do
    printf 'doc %s\n' "$n" >>"$repo6/docs.md"
    commit_all "$repo6" "work commit $n"
  done
  tip6=$(cd "$repo6" && git rev-parse HEAD)
  (cd "$repo6" && git remote add origin "$remote6" && git config core.hooksPath .githooks)
  mkdir -p "$repo6/state"
  printf '2026-12-15T00:00:00Z\tfull-pass\tsha=%s\tbranch=main\tuser=selftest\tdur=1s\tdirty=no\tlog=/dev/null\tsummary=ok\n' \
    "$base6" >"$repo6/state/push-gate.log"
  (cd "$repo6" && PATH="$repo6/bin:$PATH" STUB_CALL_LOG="$repo6/calls.log" \
    NINI_GATE_STATE_DIR="$repo6/state" NINI_GATE_LOAD1=1 \
    git push -q origin work >"$repo6/push1.log" 2>&1)
  rc=$?
  if [ "$rc" -eq 0 ] && grep -q "fast-pass.*sha=$tip6" "$repo6/state/push-gate.log"; then
    ok "hook push of 3 commits ran the gate and recorded only the tip"
  else
    fail "batch push through hook failed (rc=$rc)"
    cat "$repo6/push1.log" >&2
    exit_log="$repo6/state/push-gate.log"
    [ -f "$exit_log" ] && tail -3 "$exit_log" >&2
  fi
  run_gate "$repo6" "$repo6/state" --status origin/work
  if [ "$RUN_RC" -eq 0 ] &&
     has "$RUN_OUT" 'every commit on origin/work is covered'; then
    ok "batch push of 3 commits: --status reports 0 uncovered (T1189)"
  else
    fail "--status reported uncovered commits for a batch push (T1189)"
    printf '%s\n' "$RUN_OUT" | tail -15 >&2
  fi

  # (b) an old-format ledger line (only ts/event/sha/branch/user) still covers
  #     the tip and its ancestors.
  (cd "$repo6" && printf '2026-12-15T00:00:01Z\tfast-pass\tsha=%s\tbranch=work\tuser=selftest\n' "$tip6" \
    >"$repo6/state/push-gate.log.old" &&
    printf '2026-12-15T00:00:00Z\tfull-pass\tsha=%s\tbranch=main\tuser=selftest\n' "$base6" >>"$repo6/state/push-gate.log.old")
  cp "$repo6/state/push-gate.log.old" "$repo6/state/push-gate.log"
  run_gate "$repo6" "$repo6/state" --status origin/work
  if has "$RUN_OUT" 'every commit on origin/work is covered'; then
    ok "old-format ledger (tip only, no new fields) still covers the batch (T1189)"
  else
    fail "old-format ledger stopped working"
    printf '%s\n' "$RUN_OUT" | tail -15 >&2
  fi

  # (c) real --no-verify push -> must be reported
  printf 'doc 4\n' >>"$repo6/docs.md"
  GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=user.email GIT_CONFIG_VALUE_0=xusai@presence.email \
    GIT_CONFIG_KEY_1=user.name GIT_CONFIG_VALUE_1=selftest \
    commit_all "$repo6" "work commit 4 (no-verify)"
  tip6b=$(cd "$repo6" && git rev-parse HEAD)
  (cd "$repo6" && git push -q --no-verify origin work >"$repo6/push2.log" 2>&1)
  rc=$?
  run_gate "$repo6" "$repo6/state" --status origin/work
  if [ "$rc" -eq 0 ] &&
     has "$RUN_OUT" '1 commit(s) on origin/work have NO gate record' &&
     has "$RUN_OUT" "$(cd "$repo6" && git rev-parse --short "$tip6b")"; then
    ok "real --no-verify push is still reported by --status (T1189: real alarm kept)"
  else
    fail "--no-verify push was not reported (rc=$rc)"
    printf '%s\n' "$RUN_OUT" | tail -15 >&2
  fi
else
  fail "could not build status repo"
fi

# ---------------------------------------------------------------------------
# 7. T1196: pre-commit author guard + --precheck shared config/author checks
# ---------------------------------------------------------------------------
repo7="$tmp/repo-author"
if new_repo "$repo7"; then
  base7=$(cd "$repo7" && git rev-parse HEAD)
  (cd "$repo7" && git update-ref refs/remotes/origin/main "$base7")
  # bad author commit on main (hooks not installed yet)
  (
    cd "$repo7" &&
      printf 'bad\n' >bad.txt &&
      GIT_AUTHOR_NAME=Bad GIT_AUTHOR_EMAIL=bad@example.com \
        GIT_COMMITTER_NAME=Bad GIT_COMMITTER_EMAIL=bad@example.com \
        git add -A &&
      GIT_AUTHOR_NAME=Bad GIT_AUTHOR_EMAIL=bad@example.com \
        GIT_COMMITTER_NAME=Bad GIT_COMMITTER_EMAIL=bad@example.com \
        git commit -qm "bad author"
  )
  run_gate "$repo7" "$repo7/state" --precheck
  if [ "$RUN_RC" -eq 1 ] && has "$RUN_OUT" 'SUSPICIOUS (author not whitelisted)' &&
     has "$RUN_OUT" 'bad@example.com'; then
    ok "--precheck reports a non-whitelisted commit author (T1196 C)"
  else
    fail "--precheck did not report the bad author (rc=$RUN_RC)"
    printf '%s\n' "$RUN_OUT" | tail -15 >&2
  fi

  # shared-config user.* -> --precheck fails and pre-commit refuses
  (cd "$repo7" && git config user.email bad@example.com && git config user.name Bad)
  run_gate "$repo7" "$repo7/state" --precheck
  if [ "$RUN_RC" -eq 1 ] && has "$RUN_OUT" 'shared git config has user' ; then
    ok "--precheck reports user.* in shared git config (T1196 C)"
  else
    fail "--precheck did not report shared-config user.* (rc=$RUN_RC)"
    printf '%s\n' "$RUN_OUT" | tail -15 >&2
  fi
  (cd "$repo7" && git config core.hooksPath .githooks)
  (cd "$repo7" && GIT_AUTHOR_NAME=Bad GIT_AUTHOR_EMAIL=bad@example.com \
    GIT_COMMITTER_NAME=Bad GIT_COMMITTER_EMAIL=bad@example.com \
    git commit --allow-empty -qm "should be refused" >"$repo7/out.log" 2>&1)
  rc=$?
  if [ "$rc" -ne 0 ] && grep -q 'T1196' "$repo7/out.log"; then
    ok "pre-commit refuses a non-whitelisted author (T1196 B)"
  else
    fail "pre-commit did not refuse the bad author (rc=$rc)"
    cat "$repo7/out.log" >&2
  fi
  (cd "$repo7" && git config --unset-all user.email && git config --unset-all user.name)
else
  fail "could not build author repo"
fi

# ---------------------------------------------------------------------------
# 8. T1195: --install writes core.sshCommand keepalive when unset (and leaves a
#    custom one alone, or any existing setting when GIT_SSH_COMMAND is set);
#    the hook's SIGPIPE hint prints only when ssh is gone.
#    T1297: this script runs inside pre-push when a push has GIT_SSH_COMMAND
#    set (git passes core.sshCommand to the hook through that variable), so
#    each --install case below pins the env var explicitly instead of relying
#    on whatever the caller inherited.
# ---------------------------------------------------------------------------
repo8="$tmp/repo-ssh"
if new_repo "$repo8"; then
  # custom core.sshCommand must not be overwritten
  (cd "$repo8" && git config core.sshCommand "ssh -o User=someone@example.com")
  (cd "$repo8" && PATH="$repo8/bin:$PATH" NINI_GATE_STATE_DIR="$repo8/state" \
    env -u GIT_SSH_COMMAND bash scripts/gate.sh --install >"$tmp/install1.log" 2>&1)
  custom=$(cd "$repo8" && git config --get core.sshCommand)
  if [ "$custom" = "ssh -o User=someone@example.com" ]; then
    ok "--install leaves a custom core.sshCommand untouched (T1195)"
  else
    fail "--install overwrote custom core.sshCommand: $custom"
  fi
  # GIT_SSH_COMMAND non-empty (the pre-push inherited case) -> --install must
  # not write core.sshCommand; the user's own transport wins.
  (cd "$repo8" && git config --unset core.sshCommand && git config --unset core.hooksPath)
  (cd "$repo8" && PATH="$repo8/bin:$PATH" NINI_GATE_STATE_DIR="$repo8/state" \
    GIT_SSH_COMMAND="ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=8" \
    bash scripts/gate.sh --install >"$tmp/install-set.log" 2>&1)
  inherited=$(cd "$repo8" && git config --get core.sshCommand || true)
  if [ -z "$inherited" ] && has "$(cat "$tmp/install-set.log")" 'GIT_SSH_COMMAND / core.sshCommand left untouched'; then
    ok "--install leaves core.sshCommand unset when GIT_SSH_COMMAND is set (T1297)"
  else
    fail "--install touched core.sshCommand with GIT_SSH_COMMAND set: '$inherited'"
    printf '%s\n' "$(cat "$tmp/install-set.log")" | tail -5 >&2
  fi
  (cd "$repo8" && git config --unset core.sshCommand && git config --unset core.hooksPath)
  (cd "$repo8" && PATH="$repo8/bin:$PATH" NINI_GATE_STATE_DIR="$repo8/state" \
    env -u GIT_SSH_COMMAND bash scripts/gate.sh --install >"$tmp/install2.log" 2>&1)
  wrote=$(cd "$repo8" && git config --get core.sshCommand || true)
  case "$wrote" in
    *ServerAliveInterval=15*ServerAliveCountMax=8*)
      ok "--install sets repo-local core.sshCommand keepalive (T1195)" ;;
    *)
      fail "--install did not set keepalive core.sshCommand: $wrote" ;;
  esac

  # hook hint: ssh remote with no ssh child alive -> prints SIGPIPE hint.
  (cd "$repo8" && git checkout -q -b hook-branch &&
    printf 'hook doc\n' >>docs.md && commit_all "$repo8" "hook doc")
  sha8=$(cd "$repo8" && git rev-parse HEAD)
  hook_in="refs/heads/hook-branch $sha8 refs/heads/hook-branch $sha8"
  hook_run() { # hook_run <remote_url> -> HOOK_OUT/HOOK_RC (hook's PPID = this shell)
    printf '%s\n' "$hook_in" >"$repo8/hook.in"
    (
      cd "$repo8" || exit 1
      PATH="$repo8/bin:$PATH" STUB_CALL_LOG="$repo8/calls.log" \
        NINI_GATE_STATE_DIR="$repo8/state" NINI_GATE_LOAD1=1 \
        bash .githooks/pre-push origin "$1" <"$repo8/hook.in" >"$repo8/hook.out" 2>&1
    )
    HOOK_RC=$?
    HOOK_OUT=$(cat "$repo8/hook.out")
  }
  hook_run "ssh://example.invalid/x.git"
  if [ "$HOOK_RC" -eq 0 ] && has "$HOOK_OUT" 'exit 141' &&
     has "$HOOK_OUT" 'not on a gate failure'; then
    ok "hook prints the SIGPIPE hint when the ssh transport is gone (T1195 D)"
  else
    fail "hook did not print the SIGPIPE hint with no ssh child (rc=$HOOK_RC)"
    printf '%s\n' "$HOOK_OUT" | tail -10 >&2
  fi
  # same push, but an ssh-looking child is alive under the parent -> no hint.
  # The hook's parent is this script's shell (the `( ... )` above is a subshell
  # child of this shell, and the hook is a child of that subshell); spawn the
  # fake ssh from *this* shell and run the hook without another subshell so the
  # fake transport is a sibling in the same process tree.
  mkdir -p "$tmp/fakessh"
  cat >"$tmp/fakessh/ssh" <<'STUB'
#!/usr/bin/env bash
sleep 30
STUB
  chmod +x "$tmp/fakessh/ssh"
  "$tmp/fakessh/ssh" 30 &
  fake_ssh_pid=$!
  printf '%s\n' "$hook_in" >"$repo8/hook.in"
  cd "$repo8" || true
  PATH="$repo8/bin:$PATH" STUB_CALL_LOG="$repo8/calls.log" \
    NINI_GATE_STATE_DIR="$repo8/state" NINI_GATE_LOAD1=1 \
    bash .githooks/pre-push origin "ssh://example.invalid/x.git" \
    <"$repo8/hook.in" >"$repo8/hook.out" 2>&1
  HOOK_RC=$?
  cd "$ROOT" || true
  HOOK_OUT=$(cat "$repo8/hook.out")
  if [ "$HOOK_RC" -eq 0 ] && ! has "$HOOK_OUT" 'exit 141'; then
    ok "hook stays silent when the ssh transport is alive (T1195 D: no noise)"
  else
    fail "hook printed the SIGPIPE hint while an ssh child was alive (rc=$HOOK_RC)"
    printf '%s\n' "$HOOK_OUT" | tail -10 >&2
  fi
  kill "$fake_ssh_pid" 2>/dev/null || true
  wait "$fake_ssh_pid" 2>/dev/null || true
else
  fail "could not build ssh repo"
fi

if [ "$FAILED" -eq 0 ]; then
  echo "gate-selftest: all passed"
else
  echo "gate-selftest: FAILED" >&2
fi
exit "$FAILED"
