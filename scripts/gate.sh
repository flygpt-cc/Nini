#!/usr/bin/env bash
# The push gate.  See docs/DEV-GATE.md for why it is shaped this way.
#
# One command with five jobs, because a rule that lives in someone's memory is not
# a gate (T1134 wrote "run the whole-repo pytest before you push" into the global
# agent config; the next incident arrived before the sentence was a week old):
#
#   --fast    what `.githooks/pre-push` runs.  Member-level: only the members
#             touched by this push, plus the protocol schema --check (the exact
#             check whose absence let T1109's stale schema reach main), plus ruff.
#             Measured here: 3 s when no member is touched, 1:36 for nini-core,
#             4:29 for nini-service — slow enough to be noticed, cheap enough to
#             sit in the push path (the whole repo is 13:45).
#             Two tiers (T1166): `fast` steps run on every push, `main` steps
#             additionally when the push targets refs/heads/main (the hook passes
#             --escalate), because that is where red becomes history — the same
#             boundary --covers already uses.
#             A changed path that no member and no repo rule covers does NOT pass:
#             `--fast` prints it and exits 2 (T1166).  "Nothing checked it" used to
#             print as `PASS in 1s`, which is how T1118/T1164's eslint reds reached
#             main twice — see the members section below.
#   --full    the whole-repo `uv run pytest -q`.  Measured at 13:25 cold / 13:45
#             hot on this machine, so it is NOT in the push path; a passing run
#             records the commit it validated in ~/.local/share/nini/last-full-green.
#   --status  answers "how would we know if the hook was skipped?".  Compares
#             what actually reached the upstream ref with the gate ledger and,
#             where they disagree, writes the trace itself.
#
#   --covers  "has the ~13 min suite passed on this commit or an ancestor?"
#             The hook calls it for pushes to refs/heads/main, so T1134's rule
#             ("whole-repo pytest before you push") is a precondition instead of
#             a sentence in a config file.
#
#   --install / --uninstall   set core.hooksPath=.githooks (local config only),
#               installing both `.githooks/pre-push` and `.githooks/pre-commit`
#               (T1194: the pre-commit refuses direct commits on `main` in the
#               main worktree and lets merges and linked-worktree commits pass)
#
#   --precheck  list `git log --format='%h %an <%ae> %s' origin/main..main`
#               and highlight any commit whose author is not in the local
#               whitelist (default: xusai@presence.email; override with
#               NINI_GATE_AUTHOR_WHITELIST="a@b c@d").  Exit 1 when a
#               non-whitelisted commit is found, 0 when clean.  This is the
#               cheap half of T1194: it does not block the commit, it makes the
#               "nobody would notice" gap visible before `git push`.
#
#   --selftest  harness self-test for the three hook-state lies T1160/T1188/T1232
#               fixed: "NOT INSTALLED" warning on EVERY --fast run (run twice in
#               a throwaway clone), a foreign executable pre-push (e.g.
#               `exit 0`) reported stale instead of installed, and no sha256
#               tool reported `unverifiable` instead of stale (still exit 0).
#
#   --precheck  also refuses to pass when the shared git config carries
#               `user.*` (T1196: a test that writes `git config user.email`
#               overwrites identity for every worktree of this clone).  The
#               author whitelist covers `origin/main..main`; the hard block on a
#               wrong identity is `.githooks/pre-commit` (same whitelist).
#
# State (all outside the repo, so a dirty worktree cannot fake it):
#   ${NINI_GATE_STATE_DIR:-~/.local/share/nini}/push-gate.log    every run, pass or fail
#   ${NINI_GATE_STATE_DIR:-~/.local/share/nini}/hook-skips.log   attempted/suspected skips
#   ${NINI_GATE_STATE_DIR:-~/.local/share/nini}/last-full-green  the last --full pass
#   ${NINI_GATE_STATE_DIR:-~/.local/share/nini}/gate-logs/       full output of each --full
#                                                      and of every failing --fast step (T1202)
#
# Exit codes: 0 = gate passed, 1 = gate failed, 2 = could not run the gate
# (missing tool / unknown base / no hooks / a changed path no rule covers).
# Exit 2 is deliberately distinct: "I could not check" must never look like
# "I checked and it is fine".
set -uo pipefail

# ---------------------------------------------------------------------------
# git's own environment must not reach the checks  (T1193)
# ---------------------------------------------------------------------------
# `git push` runs pre-push with the *pushing* repository exported in the
# environment.  Measured 2026-12-14 through a pass-through hook (the hook only
# printed `env`):
#
#     GIT_DIR=/Users/jerry/nini/.git/worktrees/nini-t761
#     GIT_CONFIG_PARAMETERS='core.hooksPath'='.githooks'
#     GIT_PREFIX=   (empty)          GIT_EXEC_PATH=…/usr/libexec/git-core
#
# With GIT_DIR set, a child `git init` / `git clone` / `git diff` — exactly what
# the git tests in apps/nini-service run inside their own `tmp_path` — resolves
# against *this* repository instead of the test's directory.  The suite then
# fails five times (a plain directory "is not a git repository", `git clone …
# exit status 128`) and errors six more, while the identical
# `scripts/gate.sh --fast` from a terminal is green: the environment was wrong,
# not the code.  Result before this: every push touching that member was blocked
# for ~8 minutes, and the only way through was `--no-verify` / NINI_GATE_SKIP —
# the two things this gate exists to make unnecessary (T1193).
#
# Cleared ONCE, here, before anything else, so pytest / ruff / export_schema /
# node / pnpm / `bash -c` all inherit a clean environment and none of them needs
# its own wrapper (a wrapper at each call site is what a variable here replaces;
# a new step needs no change at all).
#
# The gate's own `git rev-parse` / `git diff` / `git merge-base` keep working:
# git runs hooks with the worktree root as cwd, so repository *discovery* (the
# `.git` file of a linked worktree, or `.git/` of a plain clone) — not the
# inherited GIT_DIR — is what identifies it.  Verified after the unset, from
# inside the hook, in three shapes:
#
#   linked worktree  /Users/jerry/nini-t1193  toplevel same, git-common-dir
#                     /Users/jerry/nini/.git, HEAD ff88ae45, merge-base + diff ok
#   linked worktree  /Users/jerry/nini-t761   toplevel same, git-common-dir
#                     /Users/jerry/nini/.git — the worktree the incident pushed from
#   plain clone      throwaway temp repo      toplevel same, git-dir .git
#
# If a future step ever needs the *outer* repository's identity it must ask git
# from its own cwd; it must not read GIT_DIR back out of the environment.
EXT_GIT_ENV_VARS="GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_PREFIX GIT_CONFIG_PARAMETERS"
unset_ext_git_env() {
  local v
  for v in $EXT_GIT_ENV_VARS; do unset "$v"; done
}
unset_ext_git_env

# Witness for the check that hands work to pytest (T1193 anti-regression): the
# count must be 0, and every run that runs pytest prints it.  One list, two
# uses, so the unset above and the pattern below cannot drift apart.
EXT_GIT_ENV_RE="^(${EXT_GIT_ENV_VARS// /|})="
ext_git_env_count() { # ext_git_env_count -> "0" when the environment is clean
  local n
  n=$(env | grep -cE "$EXT_GIT_ENV_RE" 2>/dev/null || true)
  echo "${n:-0}"
}
ext_git_env_line() { # ext_git_env_line <prefix> -> one line, plus the vars when not clean
  local n; n=$(ext_git_env_count)
  echo "$1 inherited git env: $n (${EXT_GIT_ENV_VARS// /, }; expect 0 — T1193)"
  [ "$n" = 0 ] && return 0
  env | grep -E "$EXT_GIT_ENV_RE" | sed "s|^|$1   |" >&2
  return 1
}

REPO_ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || {
  echo "gate: not inside a git work tree" >&2
  exit 2
}
cd "$REPO_ROOT" || exit 2

STATE_DIR=${NINI_GATE_STATE_DIR:-$HOME/.local/share/nini}
LEDGER="$STATE_DIR/push-gate.log"
SKIPS="$STATE_DIR/hook-skips.log"
LAST_FULL="$STATE_DIR/last-full-green"
LOG_DIR="$STATE_DIR/gate-logs"
USER_NAME=$(git config user.email 2>/dev/null || echo "${USER:-unknown}")
TS() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# ---------------------------------------------------------------------------
# ledger
# ---------------------------------------------------------------------------
# One line per event, tab separated so `awk -F'\t'` stays readable:
#   <ts> <event> sha=<sha> branch=<b> user=<who> <key=value ...>
# never overwrite: this file is the only witness of what ran.
ledger() {
  local event=$1 sha=$2; shift 2
  mkdir -p "$STATE_DIR" || return 0
  printf '%s\t%s\tsha=%s\tbranch=%s\tuser=%s\t%s\n' \
    "$(TS)" "$event" "${sha:-unknown}" "$(current_branch)" "$USER_NAME" "$*" >>"$LEDGER"
}
current_branch() { git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown; }
# ledger field 2 is the bare event name ("fast-pass"), not "event=fast-pass".
last_line_for() { # last_line_for <event> -> last matching ledger line
  [ -f "$LEDGER" ] || return 1
  awk -F'\t' -v e="$1" '$2==e' "$LEDGER" | tail -1
}

# ---------------------------------------------------------------------------
# machine witness + load-aware single retry  (T1202)
# ---------------------------------------------------------------------------
# 2026-12-14: the push of 4bb4ed21 ran behind seven orphaned headless-Chrome
# processes, load average 111.76 on 8 cores, and `--fast` came back
# `FAILED in 998s: node scripts/test-all.mjs --filter apps/web` — byte for byte
# what a red commit looks like.  The same sha passed at load ~40 (741s) and
# again after the Chrome processes were killed (386s, load 14.35).  Nothing in
# the output or the ledger said the box was busy, and the failed step's output
# was thrown away, so the only way to tell was a six-minute re-run by hand.
#
# What this adds (and what it deliberately does not):
#   * every fast ledger line carries the machine state — load= (1-min load
#     average), ncpu=, mem= (swap used %) — so a red can be read as "busy box"
#     without re-running the suite;
#   * a failed step's FULL output is saved under gate-logs/fast-<ts>-<sha>/
#     before anything else (the minimal half of T1198);
#   * a failed step is retried AT MOST ONCE, and only when the 1-min load is
#     above LOAD_RETRY_FACTOR x ncpu (2 x 8 = 16 here; the incident was 111,
#     a normal quiet box is 7-14).  A normal-load failure is never retried.
#   * a retry pass is NOT green: it prints FLAKY, ledgers fast-flaky (never
#     fast-pass) and exits 1 — silently passing on retry would be the next
#     false green.  Two failures are FAILED, ledgered fast-fail like any red.
LOAD_RETRY_FACTOR=2
env_load1() { # 1-min load average; NINI_GATE_LOAD1 is a selftest seam only
  local v=""
  if [ -n "${NINI_GATE_LOAD1:-}" ]; then echo "$NINI_GATE_LOAD1"; return 0; fi
  if command -v sysctl >/dev/null 2>&1; then
    v=$(sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}')
  fi
  if [ -z "$v" ] && [ -r /proc/loadavg ]; then
    v=$(awk '{print $1}' /proc/loadavg 2>/dev/null)
  fi
  if [ -z "$v" ]; then
    v=$(uptime 2>/dev/null | sed -E 's/.*load averages?: *([0-9.]+).*/\1/')
  fi
  echo "${v:-?}"
}
env_ncpu() {
  local n=""
  if command -v sysctl >/dev/null 2>&1; then
    n=$(sysctl -n hw.ncpu 2>/dev/null)
  fi
  if [ -z "$n" ] && command -v nproc >/dev/null 2>&1; then
    n=$(nproc 2>/dev/null)
  fi
  echo "${n:-1}"
}
env_swap_pct() { # used share of swap, or ? when the box does not report it
  local v total used
  if command -v sysctl >/dev/null 2>&1; then
    v=$(sysctl -n vm.swapusage 2>/dev/null || true)
    if [ -n "$v" ]; then
      total=$(printf '%s' "$v" | sed -E 's/.*total = ([0-9.]+)M.*/\1/')
      used=$(printf '%s' "$v" | sed -E 's/.*used = ([0-9.]+)M.*/\1/')
      awk -v t="$total" -v u="$used" 'BEGIN { if (t + 0 > 0) printf "%.0f%%", 100 * u / t; else printf "0%%" }'
      return 0
    fi
  fi
  if [ -r /proc/meminfo ]; then
    total=$(awk '/^SwapTotal:/{print $2}' /proc/meminfo)
    used=$(awk '/^SwapFree:/{print $2}' /proc/meminfo)
    awk -v t="$total" -v f="$used" 'BEGIN { if (t + 0 > 0) printf "%.0f%%", 100 * (t - f) / t; else printf "0%%" }'
    return 0
  fi
  echo "?"
}
# 0 when load > LOAD_RETRY_FACTOR * ncpu.  Non-numeric "load" (no uptime/sysctl)
# is never treated as overloaded: "could not measure" must not trigger retries.
load_over_retry_threshold() { # <load> <ncpu>
  awk -v l="$1" -v n="$2" -v f="$LOAD_RETRY_FACTOR" \
    'BEGIN { if (l ~ /^[0-9]+([.][0-9]+)?$/ && n ~ /^[0-9]+$/) exit !(l + 0 > f * (n + 0)); exit 1 }'
}
fast_log_dir_for() { # <sha> -> gate-logs/fast-<ts>-<sha>
  echo "$LOG_DIR/fast-$(date -u +%Y%m%dT%H%M%SZ)-$(short "$1")"
}
fast_save_log() { # fast_save_log <name> <content> -> path on stdout
  local name=$1 content=$2 slug path
  mkdir -p "$FAST_LOG_DIR" 2>/dev/null || { echo "(log dir $FAST_LOG_DIR unavailable)"; return 0; }
  FAST_LOG_SEQ=$(( ${FAST_LOG_SEQ:-0} + 1 ))
  slug=$(printf '%s' "$name" | sed 's/[^A-Za-z0-9._-]/_/g' | cut -c1-60)
  path=$(printf '%s/step-%02d-%s.log' "$FAST_LOG_DIR" "$FAST_LOG_SEQ" "$slug")
  printf '%s\n' "$content" >"$path" 2>/dev/null || true
  echo "$path"
}
# Run one fast-gate step.  On success returns 0.  On failure:
#   1. writes the COMPLETE output to gate-logs/fast-<ts>-<sha>/ (not the last
#      30 lines the terminal shows) and prints the path;
#   2. if the 1-min load is > LOAD_RETRY_FACTOR x ncpu, runs it once more;
#   3. a retry pass prints FLAKY and returns 0 with FAST_LAST_FLAKY=1 (the
#      caller's final ledger becomes fast-flaky, never fast-pass); two
#      failures return 1 (FAILED).
# Reads globals: FAST_START, FAST_LOG_DIR, FAST_LOG_SEQ; appends FLAKY_STEPS.
fast_check() { # fast_check <label> <cmd> <fail_tail> [ok_tail]
  local label=$1 cmd=$2 fail_tail=${3:-30} ok_tail=${4:-0}
  local out rc start dur log fail_load ncpu retry_start retry_dur rlog elapsed
  FAST_LAST_FLAKY=0
  FAST_LAST_OUT=""
  start=$SECONDS
  out=$(bash -c "$cmd" 2>&1); rc=$?
  FAST_LAST_OUT=$out
  if [ $rc -eq 0 ]; then
    [ "$ok_tail" -gt 0 ] && [ -n "$out" ] && printf '%s\n' "$out" | tail -n "$ok_tail"
    return 0
  fi
  dur=$((SECONDS - start))
  log=$(fast_save_log "fail-$label" "$out")
  fail_load=$(env_load1)
  ncpu=$(env_ncpu)
  FAIL_LOAD_LAST=$fail_load
  echo "gate:fast    FAILED in ${dur}s: '$label'" >&2
  [ -n "$out" ] && printf '%s\n' "$out" | tail -n "$fail_tail" >&2
  echo "gate:fast    full output: $log" >&2
  if load_over_retry_threshold "$fail_load" "$ncpu"; then
    echo "gate:fast    load $fail_load > ${LOAD_RETRY_FACTOR} x $ncpu cpu — retrying once" >&2
    retry_start=$SECONDS
    out=$(bash -c "$cmd" 2>&1); rc=$?
    FAST_LAST_OUT=$out
    retry_dur=$((SECONDS - retry_start))
    if [ $rc -eq 0 ]; then
      rlog=$(fast_save_log "retry-pass-$label" "$out")
      elapsed=$((SECONDS - FAST_START))
      FLAKY_STEPS+=("$label")
      printf 'gate:fast  FLAKY (load %s): step '\''%s'\''\n' "$fail_load" "$label"
      printf 'gate:fast  failed in %ss, passed on retry in %ss — logged as flaky, not green\n' "$elapsed" "$retry_dur"
      echo "gate:fast  first-attempt output: $log"
      echo "gate:fast  retry output:         $rlog"
      FAST_LAST_FLAKY=1
      return 0
    fi
    rlog=$(fast_save_log "retry-fail-$label" "$out")
    echo "gate:fast    retry FAILED in ${retry_dur}s: '$label'" >&2
    [ -n "$out" ] && printf '%s\n' "$out" | tail -n "$fail_tail" >&2
    echo "gate:fast    full retry output: $rlog" >&2
  fi
  return 1
}

# ---------------------------------------------------------------------------
# members: what the gate knows how to check
# ---------------------------------------------------------------------------
# Discovered from disk, never from a hand-kept list, in three kinds:
#
#   py     apps/*, packages/* that carry pyproject.toml   (12 today)
#   js     apps/*, packages/* that carry package.json     (7 today)
#   cargo  apps/*, packages/* that carry Cargo.toml       (1 today)
#
# T1166 (2026-12-14): until this change `all_members` only knew `py`, so eight
# members were invisible — apps/web, apps/mobile, apps/desktop,
# packages/nini-sdk-ts, packages/nini-client-data, packages/nini-creative,
# packages/nini-game-runtime, packages/nini-client-db-rs.  `member_for_path
# apps/web/scripts/lib/e2e-suite.mjs` returned "", `run_fast` took the
# `if [ ${#affected[@]} -eq 0 ]` branch, printed
#
#     affected packages: none (no Python package file touched)
#     gate:fast  PASS in 1s
#
# and passed a push that changed the tier classifier all 43 browser E2E scripts
# share.  T1118 and T1164 each changed only `apps/web/scripts/**` and each turned
# the CI `web` job red (eslint `no-regex-spaces`); this gate said "none" both
# times.  "PASS in 1s" was not fast — it was nothing.
all_members() {
  local d
  for d in apps/* packages/*; do
    [ -d "$d" ] || continue
    if [ -f "$d/pyproject.toml" ] || [ -f "$d/package.json" ] || [ -f "$d/Cargo.toml" ]; then
      echo "$d"
    fi
  done
}

member_kind() { # member_kind <member> -> py | js | cargo
  if [ -f "$1/pyproject.toml" ]; then echo py
  elif [ -f "$1/package.json" ]; then echo js
  elif [ -f "$1/Cargo.toml" ]; then echo cargo
  fi
}

# Path -> member, longest prefix wins (apps/nini-cli/tests/x.py -> apps/nini-cli).
member_for_path() {
  local path=$1 best="" cand
  for cand in $(all_members); do
    case "$path" in
      "$cand"/*) [ ${#cand} -gt ${#best} ] && best=$cand ;;
    esac
  done
  echo "$best"
}

# Glob match for the step table's `when` field. Only `*` wildcards are used;
# implemented as a regex translation so `case $x in $pattern)` does not trip
# the shell linter's "quote expansion in case" warning for an intentional glob.
glob_match() { # glob_match <text> <pattern-with-*>
  local text=$1 pattern=$2 re
  re=$(printf '%s' "$pattern" | sed 's/[][\\.^$+?(){}|]/\\&/g; s/\*/.*/g')
  [[ "$text" =~ ^${re}$ ]]
}

# ---------------------------------------------------------------------------
# the per-member step table  (T1160 / T1163: append a line, do not restructure)
# ---------------------------------------------------------------------------
# One line per (member, tier, condition), and each command is copied from the
# job that covers that member in `.github/workflows/ci.yml` — never from memory
# (repo AGENTS.md: "package right is not step right").  Fields, `|` separated:
#
#     <member>|<tier>|<when glob>|<command>
#
#   tier  fast = every push;  main = additionally on pushes to refs/heads/main.
#   when  glob matched against the changed path, so a step can be conditional
#         (the browser-E2E coverage check only fires when apps/web/scripts/**
#         changed — that is the file T1164 touched).
#   cmd   `-` = "declared: no further step in this tier".  Written down on
#         purpose, so a deliberate no-op is distinguishable from "nobody thought
#         about this member" (which is what the ungated rule below blocks).
#
# Members with no line fall back to member_default_checks().  Every line below
# names its ci.yml step; keep it that way when you add one.
#
# Which tier a step belongs in is a measured decision, not taste (T1166 report):
#   static half (typecheck / build / lint / coverage / cargo check) -> fast tier,
#     it is 1-24 s per member;
#   a suite under ~15 s -> fast tier too (creative 4 s, game-runtime 4 s,
#     nini-sdk-ts 15 s are cheap enough to run on every push);
#   a suite over ~60 s -> main tier (apps/web 232 s, nini-client-data 74 s,
#     apps/mobile 68 s).  On a branch push those are *named* as not run.
member_checks_table() {
  cat <<'TABLE'
apps/web|fast|apps/web/scripts/*|cd apps/web && node scripts/lib/e2e-suite.mjs --check-coverage
apps/web|fast|*|pnpm -C apps/web build
apps/mobile|fast|*|pnpm -C apps/mobile exec tsc --noEmit
apps/desktop|fast|*|cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml
apps/desktop|main|*|-
packages/nini-sdk-ts|fast|*|pnpm -C packages/nini-sdk-ts build
packages/nini-client-data|fast|*|pnpm -C packages/nini-client-data exec tsc --noEmit
packages/nini-creative|fast|*|node scripts/test-all.mjs --filter packages/nini-creative
packages/nini-classic-games|fast|*|pnpm -C packages/nini-classic-games test
packages/nini-game-runtime|fast|*|node scripts/test-all.mjs --filter packages/nini-game-runtime
packages/nini-game-contract|fast|*|node scripts/test-all.mjs --filter packages/nini-game-contract
packages/nini-game-cli|fast|*|node scripts/test-all.mjs --filter packages/nini-game-cli
apps/nini-game-runtime|fast|*|node scripts/test-all.mjs --filter apps/nini-game-runtime
packages/nini-sdk-ts|fast|*|node scripts/test-all.mjs --filter packages/nini-sdk-ts
TABLE
}

# Defaults for the members that need no special line.
#   py    -> its own pytest suite, fast tier (the pre-T1166 behaviour).
#         (ci.yml `python` job: `uv run pytest -q`; package-level here.)
#   js    -> its own `test` script via scripts/test-all.mjs, main tier.  That is
#            exactly ci.yml's `web` job "Test (web + mobile + TS SDK)" step,
#            which is `pnpm test` -> `node scripts/test-all.mjs`.  It is the main
#            tier because it is the expensive half: measured 232 s for apps/web
#            alone, and the fast tier already runs the type check + build + lint
#            of the same tree (T1166 report).
#   cargo -> `cargo test`, fast tier (ci.yml `desktop` job, nini-client-db step).
member_default_checks() { # member_default_checks <member> <tier>
  case "$(member_kind "$1")" in
    py)    [ "$2" = fast ] && echo "uv run pytest -q $1" ;;
    js)    [ "$2" = main ] && echo "node scripts/test-all.mjs --filter $1" ;;
    cargo) [ "$2" = fast ] && echo "cargo test --locked --manifest-path $1/Cargo.toml" ;;
  esac
  return 0
}

# What to run for one member at one tier: the table lines for that (member,
# tier), or the default when the table says nothing about that pair.
member_checks() { # member_checks <member> <tier> <changed files, newline separated>
  local m=$1 tier=$2 files=$3 lm lt lw lc f hit declared=0
  local out=""
  while IFS='|' read -r lm lt lw lc; do
    [ -n "$lm" ] || continue
    [ "$lm" = "$m" ] || continue
    [ "$lt" = "$tier" ] || continue
    declared=1
    [ "$lc" = "-" ] && continue
    hit=0
    while IFS= read -r f; do
      case "$f" in "$m"/*) ;; *) continue ;; esac
      if glob_match "$f" "$lw"; then hit=1; break; fi
    done <<EOF
$files
EOF
    [ $hit -eq 1 ] && out="$out$lc
"
  done <<TABLE
$(member_checks_table)
TABLE
  if [ $declared -eq 0 ]; then
    out=$(member_default_checks "$m" "$tier")
  fi
  [ -n "$out" ] && printf '%s' "$out"
  return 0
}

# ci.yml's ESLint step lints exactly these two trees, in one command
# (`pnpm exec eslint apps/web packages/nini-sdk-ts`).  It is a *scope*, not a
# member, so it is declared once and run at most once per push.  This is the
# check whose absence let T1118/T1164's `no-regex-spaces` reach main: apps/web's
# `npm test` is `tsc --noEmit` + node assertions and contains no ESLint at all.
ESLINT_SCOPES="apps/web packages/nini-sdk-ts"
eslint_scope_for_path() { # path -> matching eslint scope, or ""
  local p=$1 s
  for s in $ESLINT_SCOPES; do
    case "$p" in "$s"/*|"$s") echo "$s"; return 0 ;; esac
  done
  return 1
}

base_ref() {
  local r
  for r in "${NINI_GATE_BASE:-}" origin/main main; do
    [ -n "$r" ] || continue
    git rev-parse --verify --quiet "$r" >/dev/null && { echo "$r"; return 0; }
  done
  return 1
}

# changed_files <sha> -> files this gate cares about.
#   hook mode (INCLUDE_WORKTREE=0): the files the pushed commit introduces
#     relative to the merge-base — a dirty worktree must not leak into a gate
#     that is reporting on a commit that is already made.
#   cli mode (INCLUDE_WORKTREE=1): the same, plus staged, unstaged and untracked
#     files, because "run the gate before you commit" is how people actually use
#     it and "affected: none" on a tree with ten edited package files is a lie.
INCLUDE_WORKTREE=1
changed_files() {
  local sha=${1:-HEAD} base merge
  {
    if base=$(base_ref); then
      merge=$(git merge-base "$base" "$sha" 2>/dev/null) || merge=""
      if [ -n "$merge" ]; then
        git diff --name-only "$merge" "$sha"
      else
        # No usable merge-base: compare against the empty tree so *everything*
        # counts as changed.  Costs a full run, but this only happens on a clone
        # with no main and no origin/main, and silence here would be a false green.
        git diff --name-only "$(git hash-object -t tree /dev/null)" "$sha"
      fi
    else
      git diff --name-only "$(git hash-object -t tree /dev/null)" "$sha"
    fi
    if [ "$INCLUDE_WORKTREE" = 1 ]; then
      git diff --name-only "$sha" --
      git diff --name-only --cached
      git ls-files --others --exclude-standard
    fi
  } | grep . | sort -u
}

affected_members() {
  local f m
  { changed_files "${1:-HEAD}"; } | while IFS= read -r f; do
    m=$(member_for_path "$f")
    [ -n "$m" ] && echo "$m"
  done | sort -u
}

# ---------------------------------------------------------------------------
# paths outside every member  (T1166, option C)
# ---------------------------------------------------------------------------
# Before this, "no workspace member owns this path" was the *PASS* path: the
# `if [ ${#affected[@]} -eq 0 ]` branch printed `skipped (no affected package)`
# and the run ended green.  Every changed path now gets one of three verdicts
# and all three are printed by the run:
#
#   gated    something real runs for it (the commands below)
#   exempt   declared here with a reason; nothing to run, and the run says so
#   ungated  neither -> the gate prints them and exits 2
#
# Exit 2 for an ungated path is the same rule the script already applies to
# `uv` missing: "I could not check this" must never print as "checked, fine".
# The escape hatch is the normal one (`NINI_GATE_SKIP=1`, logged) — deliberately
# not a silent pass.
#
# Commands are per changed file (`$1` is the path), shell-quoted by the caller.
# A command of `-` means "already covered by a repo-wide step" and costs nothing.
repo_checks_for_path() { # repo_checks_for_path <path> <tier> -> 0 gated | 1 unknown
  local p=$1 tier=$2
  case "$p" in
    # --- prose: no build or test surface, and no linter reads them ----------
    *.md|docs/*)              echo "exempt:prose — no build or test surface"; return 0 ;;

    # --- real, cheap checks that need nothing but this file -----------------
    scripts/install-cli.sh|scripts/install-cli.test.sh)
      # install-cli.sh has a behavioural test (T1238).  bash -n only checks
      # syntax and let the ownership guard / channel hints regress silently;
      # the test runs the real installer against a stub uv in an isolated temp
      # HOME/PREFIX (no network, no build, ~4 s), so it is fast-tier safe.
      echo "bash -n $p"
      echo "bash scripts/install-cli.test.sh"
      return 0 ;;
    scripts/check_conflict_markers.py)
      # T1068: the marker guard's `docs/** + ```diff fence` exemption has its own
      # selftest (inside fence green / outside fence red / unclosed fence red).
      echo "python3 scripts/check_conflict_markers.py --selftest"
      echo "-"
      return 0 ;;
    scripts/gate.sh|scripts/gate-selftest.sh|.githooks/pre-push|.githooks/pre-commit)
      # T1170: the gate must test itself.  Editing gate.sh or a hook runs the
      # pure-bash semantic selftest (web path is not "none", Python member runs
      # pytest, unknown path exits 2, clean tree exits 0) plus, for the gate
      # files, the existing --selftest (hook-state lies + retry semantics).
      echo "bash -n $p"
      echo "bash scripts/gate-selftest.sh"
      case "$p" in
        scripts/gate.sh|.githooks/pre-push|.githooks/pre-commit)
          echo "bash scripts/gate.sh --selftest" ;;
      esac
      return 0 ;;
    uv.lock)                  echo "uv lock --check"; return 0 ;;

    # --- root JS dependency files: they can break every JS member -----------
    package.json|pnpm-lock.yaml|pnpm-workspace.yaml)
      if [ "$tier" = main ]; then
        echo "node scripts/test-all.mjs"          # ci.yml web job: `pnpm test`
      else
        echo "pnpm exec eslint $ESLINT_SCOPES"
        echo "pnpm -C apps/web build"
        echo "pnpm -C packages/nini-sdk-ts build"
      fi
      return 0 ;;

    # --- JS/TS tooling config: only a real consumer can validate it ---------
    # Specific paths MUST precede the generic `*.mjs` / `*.yaml` rules above
    # (T1170 shellcheck SC2221/SC2222): `case` does not know the generic glob
    # was meant for source files, so eslint.config.mjs and pnpm-lock.yaml used
    # to fall into `node --check` / YAML-parse instead of their real consumer.
    eslint.config.mjs|*.eslintrc.*) echo "pnpm exec eslint $ESLINT_SCOPES"; return 0 ;;
    tsconfig.base.json)             echo "pnpm -C apps/web build"; return 0 ;;
    *.py)                     echo "-"; return 0 ;;   # step 2: ruff, repo-wide
    *.mjs|*.js|*.cjs)         echo "node --check $p"; return 0 ;;
    *.sh|*.bash|.githooks/*)  echo "bash -n $p"; return 0 ;;
    *.yml|*.yaml)             echo "uv run python -c 'import sys,yaml; yaml.safe_load(open(sys.argv[1]))' $p"; return 0 ;;
    *.toml)                   echo "uv run python -c 'import sys,tomllib; tomllib.load(open(sys.argv[1],\"rb\"))' $p"; return 0 ;;

    # --- declared exemptions (reason printed on every run that hits one) ----
    # Not "we are sure this is fine": it is "this tree has no check anywhere,
    # locally or in ci.yml, and pretending otherwise would be the lie".
    LICENSE|Makefile|.env.example|.editorconfig|.prettierignore|.prettierrc.json|.python-version|.gitignore|.dockerignore|.npmrc)
      echo "exempt:no local check exists and ci.yml has no step for it"; return 0 ;;
    examples/*|fixtures/*)
      echo "exempt:demo/fixture trees — ci.yml builds and tests none of them"; return 0 ;;
    deploy/*|packaging/*)
      echo "exempt:deploy/packaging — hadolint/nginx absent locally, no ci.yml step"; return 0 ;;
  esac
  return 1
}

# Split the verdict for one path: prints "gated:<cmds>", "exempt:<reason>" or
# "ungated".  Kept separate from repo_checks_for_path so the caller can count
# and print the three groups without re-parsing commands.
classify_path() { # classify_path <path> <tier>
  local p=$1 tier=$2 r
  if r=$(repo_checks_for_path "$p" "$tier"); then
    case "$r" in
      exempt:*) echo "exempt:${r#exempt:}" ;;
      *)        printf 'gated:%s\n' "$r" ;;
    esac
    return 0
  fi
  echo "ungated"
}

# ---------------------------------------------------------------------------
# --covers <sha>
# ---------------------------------------------------------------------------
# "Has the whole-repo suite passed on this commit, or on an ancestor of it?"
# Used by the hook for pushes to refs/heads/main: that is the one push where the
# ~10 min run must be a precondition (T1134's rule), and the one place where
# making it mechanical costs nothing — the run happens *before* the push, not
# inside the push's wait.
run_covers() {
  local sha=${1:-HEAD} fsha
  sha=$(git rev-parse --verify "$sha" 2>/dev/null) || {
    echo "covers: no such commit: ${1:-}" >&2; return 2; }
  if [ ! -f "$LAST_FULL" ]; then
    echo "covers  NO — the whole-repo suite has never run on this machine"
    echo "covers  run it first:  scripts/gate.sh --full"
    return 1
  fi
  fsha=$(kv sha "$LAST_FULL")
  if git merge-base --is-ancestor "$fsha" "$sha" 2>/dev/null; then
    echo "covers  YES — full gate green on $(short "$fsha") ($(kv ts "$LAST_FULL")), which is in $(short "$sha")"
    [ "$(kv dirty "$LAST_FULL")" = yes ] && echo "covers  NOTE that run had a dirty worktree (uncommitted files were not in $fsha)"
    return 0
  fi
  echo "covers  NO — last full green is $(short "$fsha") ($(kv ts "$LAST_FULL")), not an ancestor of $(short "$sha")"
  echo "covers  run:  scripts/gate.sh --full   (last one took $(kv dur "$LAST_FULL" 2>/dev/null || echo '13m'))"
  return 1
}

# ---------------------------------------------------------------------------
# --fast
# ---------------------------------------------------------------------------
FAST_SHA=""; FAST_REMOTE=""; FAST_SOURCE=${NINI_GATE_SOURCE:-cli}; FAST_ESCALATE=0
run_fast() {
  # Say it before any work, every run (T1160).  A run that is not installed
  # cannot stop the push it is checking for; the exit code stays 0/1/2 as usual.
  warn_if_gate_not_installed
  local sha=${FAST_SHA:-HEAD}
  sha=$(git rev-parse --verify "$sha" 2>/dev/null) || {
    echo "gate: no such commit: ${FAST_SHA}" >&2
    exit 2
  }
  local start=$SECONDS rc=0 failed=()
  FAST_START=$start
  FAST_LOG_DIR=$(fast_log_dir_for "$sha")
  FAST_LOG_SEQ=0
  FLAKY_STEPS=()
  local run_load run_ncpu run_mem
  run_load=$(env_load1)
  run_ncpu=$(env_ncpu)
  run_mem=$(env_swap_pct)
  FAIL_LOAD_LAST=$run_load
  local tier=branch
  [ "$FAST_ESCALATE" = 1 ] && tier=main
  local changed; changed=$(changed_files "$sha")
  local -a affected=()
  local _m
  while IFS= read -r _m; do
    [ -n "$_m" ] && affected+=("$_m")
  done < <(affected_members "$sha")

  command -v uv >/dev/null || { echo "gate:fast  uv not on PATH — cannot check" >&2; exit 2; }

  # ---- classify every changed path -----------------------------------------
  # Member paths are gated by their member.  Everything else needs a repo-level
  # verdict, and an unclassifiable path is a *failure to check*, not a pass.
  local -a repo_cmds=() exempt_paths=() ungated_paths=() notes=() deleted_paths=()
  local f r line
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    [ -n "$(member_for_path "$f")" ] && continue
    # A deletion leaves no file to check; say so instead of blocking forever.
    # (The member that *used* the file still gets its own steps above.)
    if [ ! -e "$f" ]; then deleted_paths+=("$f"); continue; fi
    if r=$(repo_checks_for_path "$f" "$tier"); then
      case "$r" in
        exempt:*) exempt_paths+=("$f  (${r#exempt:})") ;;
        -)        notes+=("$f  (covered by a repo-wide step)") ;;
        *)
          while IFS= read -r line; do
            case "$line" in ''|-|exempt:*) continue ;; esac
            repo_cmds+=("$line")
          done <<EOF
$r
EOF
          ;;
      esac
    else
      ungated_paths+=("$f")
    fi
  done <<EOF
$changed
EOF

  # ---- what each affected member has to run --------------------------------
  local -a member_cmds=() escalated=()
  local m mc kind
  for m in ${affected[@]+"${affected[@]}"}; do
    kind=$(member_kind "$m")
    mc=$(member_checks "$m" fast "$changed")
    if [ "$kind" = py ]; then
      # step 3 runs every affected py member in one pytest invocation; drop the
      # per-member duplicate so the suite is not collected twice.
      mc=$(printf '%s\n' "$mc" | grep -Fxv "uv run pytest -q $m" || true)
    fi
    while IFS= read -r line; do
      [ -n "$line" ] && [ "$line" != "-" ] && member_cmds+=("$line")
    done <<EOF
$mc
EOF
    mc=$(member_checks "$m" main "$changed")
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      [ "$line" = "-" ] && continue
      if [ "$tier" = main ]; then member_cmds+=("$line"); else escalated+=("$m: $line"); fi
    done <<EOF
$mc
EOF
  done

  # ci.yml lints exactly two trees in one command; run it once when either moved.
  local eslint_hit=0
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    if eslint_scope_for_path "$f" >/dev/null; then eslint_hit=1; fi
  done <<EOF
$changed
EOF
  [ $eslint_hit -eq 1 ] && member_cmds+=("pnpm exec eslint $ESLINT_SCOPES")

  # Two paths can ask for the same command (apps/web + eslint.config.mjs both
  # want the ESLint step); run each command once, keeping the first order.
  local -a d=()
  if [ ${#member_cmds[@]} -gt 0 ]; then
    while IFS= read -r line; do d+=("$line"); done <<EOF
$(printf '%s\n' "${member_cmds[@]}" | awk '!seen[$0]++')
EOF
    member_cmds=("${d[@]}")
  fi
  d=()
  if [ ${#repo_cmds[@]} -gt 0 ]; then
    while IFS= read -r line; do d+=("$line"); done <<EOF
$(printf '%s\n' "${repo_cmds[@]}" | awk '!seen[$0]++')
EOF
    repo_cmds=("${d[@]}")
  fi

  # The "main-tier, NOT run" list must not name a step that just ran in the fast
  # tier (nini-sdk-ts runs its suite in both tiers; saying "not run" would be the
  # exact kind of lie this gate exists to prevent).
  if [ ${#escalated[@]} -gt 0 ]; then
    local -a esc=() x skip
    for line in "${escalated[@]}"; do
      skip=0
      for x in ${member_cmds[@]+"${member_cmds[@]}"}; do
        [ "$x" = "${line#*: }" ] && skip=1 && break
      done
      [ $skip -eq 0 ] && esc+=("$line")
    done
    escalated=(${esc[@]+"${esc[@]}"})
  fi

  # ---- tool guards: a missing toolchain is exit 2, never a silent pass -----
  local c
  for c in ${member_cmds[@]+"${member_cmds[@]}"} ${repo_cmds[@]+"${repo_cmds[@]}"}; do
    case "$c" in
      pnpm*|node*|*scripts/test-all.mjs*)
        command -v node >/dev/null || { echo "gate:fast  node not on PATH but a JS step is due — cannot check" >&2; exit 2; }
        case "$c" in pnpm*) command -v pnpm >/dev/null || { echo "gate:fast  pnpm not on PATH but a JS step is due — cannot check" >&2; exit 2; } ;; esac
        # No node_modules -> pnpm cannot run anything.  That is "could not
        # check" (2), not "checked and it is red" (1): the tree is not installed.
        [ -d "$REPO_ROOT/node_modules" ] || {
          echo "gate:fast  node_modules missing but a JS step is due — run: pnpm install" >&2
          echo "gate:fast  refusing to report a build/lint result for an uninstalled tree." >&2
          exit 2
        } ;;
      cargo*) command -v cargo >/dev/null || { echo "gate:fast  cargo not on PATH but a Rust step is due — cannot check" >&2; exit 2; } ;;
    esac
  done

  local -a py_affected=()
  for m in ${affected[@]+"${affected[@]}"}; do
    [ "$(member_kind "$m")" = py ] && py_affected+=("$m")
  done

  # ---- say what this run is going to do ------------------------------------
  echo "gate:fast  sha=$sha  branch=$(current_branch)  tier=$tier$([ "$tier" = main ] && echo ' (push to main: fast + main steps)' || echo ' (fast steps; main steps wait for a push to main)')"
  echo "gate:fast  changed files: $(echo "$changed" | grep -c . || true)"
  if [ ${#affected[@]} -eq 0 ]; then
    echo "gate:fast  affected members: none"
  else
    echo "gate:fast  affected members: ${affected[*]}"
  fi
  # T1222: the three Python steps below always run (schema / ruff / pytest),
  # even when no Python member is touched; excluding them printed `0 check(s)`
  # for a push that ran 2621 tests for 7 minutes.  `python_checks` is kept as
  # its own field so the ledger can say what the 3 are.
  local python_checks=3
  local ncmds=$(( ${#member_cmds[@]} + ${#repo_cmds[@]} + python_checks ))
  echo "gate:fast  plan: ${ncmds} check(s) — ${#member_cmds[@]} member step(s) + ${#repo_cmds[@]} repo step(s) + ${python_checks} python check(s)"
  [ ${#exempt_paths[@]} -gt 0 ] && printf 'gate:fast  exempt: %s\n' "${exempt_paths[@]}"
  [ ${#deleted_paths[@]} -gt 0 ] && printf 'gate:fast  deleted (no file left to check): %s\n' "${deleted_paths[@]}"
  [ ${#notes[@]} -gt 0 ] && printf 'gate:fast  covered by a repo-wide step: %s\n' "${notes[@]}"
  [ ${#escalated[@]} -gt 0 ] && printf 'gate:fast  main-tier (NOT run for a branch push): %s\n' "${escalated[@]}"

  # ---- ungated paths block, before any slow work ---------------------------
  if [ ${#ungated_paths[@]} -gt 0 ]; then
    echo "gate:fast  ─────────────────────────────────────────────────────────" >&2
    echo "gate:fast  UNGATED: ${#ungated_paths[@]} changed path(s) have no check at all:" >&2
    printf 'gate:fast    %s\n' "${ungated_paths[@]}" >&2
    echo "gate:fast  No member owns them and repo_checks_for_path() has no rule." >&2
    echo "gate:fast  Give the path a real check (a member, or a rule in" >&2
    echo "gate:fast  scripts/gate.sh) — or record an exemption there with a reason." >&2
    echo "gate:fast  'nothing checked it' is not 'it passed' (T1166)." >&2
    echo "gate:fast  ─────────────────────────────────────────────────────────" >&2
    ledger fast-ungated "$sha" "dur=$((SECONDS - start))s" "ungated=${ungated_paths[*]}" \
      "load=$run_load" "ncpu=$run_ncpu" "mem=$run_mem" \
      "source=$FAST_SOURCE" "remote=${FAST_REMOTE:--}"
    return 2
  fi

  # 1. schema freshness.  Always, not only for protocol changes: a stale
  #    *_data.json is produced by editing a model, but the file that goes stale
  #    can sit in a package the author never opened (T1109).
  echo "gate:fast  [1/5] export_schema --check"
  if ! fast_check "schema" "uv run python packages/nini-protocol/scripts/export_schema.py --check" 20 0; then
    failed+=("schema")
    rc=1
  elif [ "$FAST_LAST_FLAKY" -eq 0 ]; then
    echo "gate:fast  [1/5] schema ok"
  fi

  # 2. ruff.  Both halves: `check` for lint, `format --check` for the
  #    formatting nit that kept main red four times in a row (ci.yml header).
  echo "gate:fast  [2/5] ruff check + ruff format --check"
  fast_check "ruff-check" "uv run ruff check ." 20 0 || { failed+=("ruff-check"); rc=1; }
  fast_check "ruff-format" "uv run ruff format --check ." 20 0 || { failed+=("ruff-format"); rc=1; }
  [ $rc -eq 0 ] && [ ${#FLAKY_STEPS[@]} -eq 0 ] && echo "gate:fast  [2/5] ruff ok"

  # 3. the touched Python members' own suites, in one invocation.  Member level,
  #    NOT whole repo: the full suite is ~10 min and does not belong between a
  #    developer and `git push` (docs/DEV-GATE.md, "why not the full suite here").
  echo "gate:fast  [3/5] pytest on affected Python members"
  local tests=none
  # T1193: say out loud that the suite is about to run without git's own
  # environment.  If it is ever polluted again (someone reads GIT_DIR back in,
  # or exports it after the top-of-file unset), refuse instead of producing a
  # red that belongs to the environment: "I will not check under GIT_DIR" is the
  # same class of answer as exit 2 elsewhere in this file.
  if ! ext_git_env_line "gate:fast  [3/5]"; then
    echo "gate:fast  [3/5] refusing to run pytest under an inherited GIT_DIR — those reds are the environment, not the code (T1193)" >&2
    failed+=("pytest-env:inherited-git"); rc=1
  elif [ ${#py_affected[@]} -eq 0 ]; then
    echo "gate:fast  [3/5] skipped (no Python member touched)"
  else
    if fast_check "pytest ${py_affected[*]}" "uv run pytest -q ${py_affected[*]}" 30 3; then
      # T1222: the ledger must say whether 2621 tests ran or nothing did.  Parse
      # pytest's own summary ("2621 passed in ...") from the captured output.
      tests=$(printf '%s\n' "$FAST_LAST_OUT" | grep -oE '[0-9]+ passed' | tail -1 | awk '{print $1}')
      tests=${tests:-0}
    else
      failed+=("pytest:${py_affected[*]}"); rc=1
      tests=$(printf '%s\n' "$FAST_LAST_OUT" | grep -oE '[0-9]+ passed' | tail -1 | awk '{print $1}')
      tests=${tests:-0}
    fi
  fi

  # 4. the non-Python members' steps, copied from the ci.yml job that covers
  #    them (see member_checks_table).  This is the half T1166 was missing: for
  #    apps/web it is the build + the browser-e2e coverage check + ESLint.
  echo "gate:fast  [4/5] member steps (non-Python)"
  if [ ${#member_cmds[@]} -eq 0 ]; then
    echo "gate:fast  [4/5] nothing due"
  else
    for c in "${member_cmds[@]}"; do
      echo "gate:fast    \$ $c"
      fast_check "$c" "$c" 30 3 || { failed+=("$c"); rc=1; }
    done
    echo "gate:fast  [4/5] member steps done"
  fi

  # 5. repo-level paths outside every member (T1166 option C).  Before this,
  #    `scripts/*.mjs`, `.githooks/*`, root lockfiles and `eslint.config.mjs`
  #    were "no affected package" → PASS.
  echo "gate:fast  [5/5] repo-level paths"
  if [ ${#repo_cmds[@]} -eq 0 ]; then
    echo "gate:fast  [5/5] nothing due"
  else
    for c in "${repo_cmds[@]}"; do
      echo "gate:fast    \$ $c"
      fast_check "$c" "$c" 30 2 || { failed+=("$c"); rc=1; }
    done
    echo "gate:fast  [5/5] repo-level steps done"
  fi

  local dur=$((SECONDS - start))
  local -a ledger_args=()
  if [ $rc -eq 0 ] && [ ${#FLAKY_STEPS[@]} -eq 0 ]; then
    ledger fast-pass "$sha" "dur=${dur}s" "tier=$tier" "affected=${affected[*]:-none}" \
      "checks=$ncmds" "python_checks=$python_checks" "tests=$tests" \
      "load=$run_load" "ncpu=$run_ncpu" "mem=$run_mem" \
      "source=$FAST_SOURCE" "remote=${FAST_REMOTE:--}"
    echo "gate:fast  PASS in ${dur}s  (${ncmds} check(s), tier=$tier, tests=$tests, load=$run_load, ncpu=$run_ncpu)"
    full_gate_note
    return 0
  fi
  if [ $rc -eq 0 ]; then
    # First attempt failed under load, the single retry passed: NOT a green.
    # fast-flaky is a distinct ledger event so `--status` cannot read it as a
    # gated commit and nobody can mistake it for fast-pass.
    ledger_args=("dur=${dur}s" "tier=$tier" "flaky=${FLAKY_STEPS[*]}" \
      "checks=$ncmds" "python_checks=$python_checks" "tests=$tests" \
      "load=${FAIL_LOAD_LAST:-$run_load}" "ncpu=$run_ncpu" "mem=$run_mem" \
      "source=$FAST_SOURCE" "remote=${FAST_REMOTE:--}")
    [ -d "${FAST_LOG_DIR:-}" ] && ledger_args+=("log=$FAST_LOG_DIR")
    ledger fast-flaky "$sha" "${ledger_args[@]}"
    echo "gate:fast  FLAKY in ${dur}s: ${FLAKY_STEPS[*]} — NOT green (ledger: fast-flaky)" >&2
    echo "gate:fast  nothing was pushed; a step failed once under load and passed on retry." >&2
    echo "gate:fast  for a clean fast-pass re-run when load is under ${LOAD_RETRY_FACTOR} x ${run_ncpu} (now $(env_load1)):  scripts/gate.sh --fast" >&2
    echo "gate:fast  logs: ${FAST_LOG_DIR:-$LOG_DIR}" >&2
    return 1
  fi
  ledger_args=("dur=${dur}s" "tier=$tier" "failed=${failed[*]}" \
    "checks=$ncmds" "python_checks=$python_checks" "tests=$tests" \
    "load=$run_load" "fail_load=${FAIL_LOAD_LAST:-$run_load}" \
    "ncpu=$run_ncpu" "mem=$run_mem" \
    "source=$FAST_SOURCE" "remote=${FAST_REMOTE:--}")
  [ -d "${FAST_LOG_DIR:-}" ] && ledger_args+=("log=$FAST_LOG_DIR")
  ledger fast-fail "$sha" "${ledger_args[@]}"
  echo "gate:fast  FAILED in ${dur}s: ${failed[*]:-unknown}  (load=$run_load fail_load=${FAIL_LOAD_LAST:-$run_load} ncpu=$run_ncpu mem=$run_mem)" >&2
  echo "gate:fast  nothing was pushed.  Fix, or (deliberately) run scripts/gate.sh --full." >&2
  return 1
}

# The half of the gate that is too slow to sit in the push path.  Say so out
# loud, every time, with the exact command and how stale the last full run is.
full_gate_note() {
  if [ ! -f "$LAST_FULL" ]; then
    echo "gate:fast  ─────────────────────────────────────────────────────────"
    echo "gate:fast  FULL GATE HAS NEVER RUN on this machine."
    echo "gate:fast  Before merging/pushing to main:  scripts/gate.sh --full"
    echo "gate:fast  ─────────────────────────────────────────────────────────"
    return 0
  fi
  local fsha fts fuser behind
  fsha=$(kv sha "$LAST_FULL"); fts=$(kv ts "$LAST_FULL"); fuser=$(kv user "$LAST_FULL")
  behind=$(git rev-list --count "$fsha..HEAD" 2>/dev/null || echo '?')
  echo "gate:fast  ── full gate: last green $(short "$fsha") at $fts by $fuser (${behind} commit(s) behind HEAD)"
  echo "gate:fast  ── the ~13 min whole-repo suite has not run on this commit;"
  echo "gate:fast  ── --covers decides whether an ancestor's run counts (pushes to main only)."
  echo "gate:fast  ── whole repo:  scripts/gate.sh --full     status:  scripts/gate.sh --status"
  echo "gate:fast  ─────────────────────────────────────────────────────────"
}

kv() { [ -f "$2" ] && grep -m1 "^$1=" "$2" | cut -d= -f2- ; }
short() { git rev-parse --short "$1" 2>/dev/null || echo "$1"; }
has() { case "$1" in *"$2"*) return 0 ;; *) return 1 ;; esac; }
line_kv() { # line_kv <ledger line> <key> -> value, or empty
  # ledger() packs the trailing key=value list into ONE tab field separated by
  # spaces, so split tabs and then scan whitespace-separated tokens.
  printf '%s\n' "$1" | tr '\t' '\n' |
    awk -v p="$2=" '{ for (i = 1; i <= NF; i++) if (index($i, p) == 1) { print substr($i, length(p) + 1); exit } }'
}
# T1189: a commit on the upstream ref is covered by a fast-pass record when the
# record's sha is that commit OR a descendant of it (the ledger records the tip
# of a push, and changed_files() gates the whole merge-base..tip range).  Reads
# the caller's `fast_shas` array (bash dynamic scoping).
fast_pass_tip_for() { # fast_pass_tip_for <commit> -> covering tip sha on stdout
  local c=$1 f
  for f in ${fast_shas[@]+"${fast_shas[@]}"}; do
    [ "$f" = "$c" ] && { echo "$f"; return 0; }
  done
  for f in ${fast_shas[@]+"${fast_shas[@]}"}; do
    if git merge-base --is-ancestor "$c" "$f" 2>/dev/null; then echo "$f"; return 0; fi
  done
  return 1
}

# ---------------------------------------------------------------------------
# --full
# ---------------------------------------------------------------------------
run_full() {
  # Same warning as --fast: a green --full on an uninstalled clone is exactly
  # the "we checked" that nobody turns into "the push was stopped" (T1160).
  warn_if_gate_not_installed
  mkdir -p "$LOG_DIR"
  local sha; sha=$(git rev-parse HEAD)
  local log
  log="$LOG_DIR/$(date -u +%Y%m%dT%H%M%SZ)-$(short "$sha").log"
  local start=$SECONDS
  local dirty=no
  [ -n "$(git status --porcelain 2>/dev/null)" ] && dirty=yes
  echo "gate:full  sha=$sha  branch=$(current_branch)"
  if [ "$dirty" = yes ]; then
    # The run is still worth doing, but the sha about to be recorded does not
    # contain the uncommitted work: `--covers` must not read it as "this commit
    # was tested" without saying so.
    echo "gate:full  WARNING worktree is dirty — recording sha=$sha, which does NOT" >&2
    echo "gate:full  WARNING contain those changes; commit first for a clean record." >&2
  fi
  echo "gate:full  uv run pytest -q   (full output: $log; expect ~13 min)"
  # Same witness as --fast [3/5]: the unset at the top of this file covers the
  # whole repo run too, and printing it here proves that rather than assuming it
  # (T1193 — --full under a hook has the same GIT_DIR in scope).
  ext_git_env_line "gate:full  " || echo "gate:full  WARNING the run inherits the variables above (T1193)" >&2
  # tee-able but exit-code preserving: pytest writes to the file, we tail it.
  if uv run pytest -q >"$log" 2>&1; then
    rc=0
  else
    rc=$?
  fi
  tail -n 12 "$log"
  local dur=$((SECONDS - start))
  if [ $rc -ne 0 ]; then
    ledger full-fail "$sha" "dur=${dur}s" "log=$log"
    echo "gate:full  FAILED in ${dur}s (log: $log)" >&2
    return 1
  fi
  local summary; summary=$(tail -n 1 "$log")
  {
    echo "sha=$sha"
    echo "ts=$(TS)"
    echo "user=$USER_NAME"
    echo "branch=$(current_branch)"
    echo "dur=${dur}s"
    echo "dirty=$dirty"
    echo "summary=$summary"
    echo "log=$log"
  } >"$LAST_FULL"
  ledger full-pass "$sha" "dur=${dur}s" "dirty=$dirty" "log=$log" "summary=$summary"
  echo "gate:full  PASS in ${dur}s  → recorded $sha in $LAST_FULL"
  return 0
}

# ---------------------------------------------------------------------------
# hook installation state — the one place that answers "is the gate installed?"
# ---------------------------------------------------------------------------
# T1160: `core.hooksPath` is local config.  It lives in <common-dir>/config, so
# it is neither committed nor cloned, but every worktree of one clone shares it
# (measured 2026-12-14: main worktree, a fresh `git worktree add`, and this
# branch all report .githooks from /Users/jerry/nini/.git/config).  A fresh
# `git clone` has `.githooks/pre-push` — it is a tracked file — and NO
# hookspath, so git runs nothing on push and nothing in the output says so.
# "No gate" must not look like "gate passed" (T1118 / T1150 / this).
#
# `git rev-parse --git-path hooks` resolves both cases for us: `.githooks` when
# installed, `.git/hooks` otherwise, with a relative value resolved against the
# worktree root.  Everything that needs the state goes through these three.
#
# T1188: `-x` was not enough to call a hook "installed".  Any executable file
# named `pre-push` in the resolved hooks dir (another tool's stub, a stale copy,
# a literal `exit 0`) satisfied `[ -x "$dir/pre-push" ]` and `--status` printed
# `installed`.  The only pre-push that is THIS gate is the one whose sha256
# equals the tracked `.githooks/pre-push`; an executable pre-push that does not
# match is reported `hooks stale — .githooks/pre-push changed since install`.
# That is a notice, not a red: exit codes stay 0/1/2 as before (T1188).
#
# T1232: "could not compute the hash" is not "the hash changed".  With neither
# `shasum` (macOS) nor `sha256sum` (Linux) on PATH, both hashes used to be empty
# and the check fell through to the stale line (`unreadable != unreadable`).
# That case is now `hooks unverifiable — no sha256 tool ...`, also a notice
# (exit 0 for --status; --fast/--full keep their 0/1/2 meanings).  Only a real
# mismatch prints `hooks stale`.
gate_hooks_dir() { git rev-parse --git-path hooks 2>/dev/null; }
sha256_tool() { # sha256_tool -> tool name, or non-zero when neither is on PATH
  if command -v shasum >/dev/null 2>&1; then
    echo shasum
  elif command -v sha256sum >/dev/null 2>&1; then
    echo sha256sum
  else
    return 1
  fi
}
sha256_file() { # sha256_file <path> -> hex digest, or non-zero when unhashable
  local tool
  tool=$(sha256_tool 2>/dev/null) || return 1
  case "$tool" in
    shasum)    shasum -a 256 "$1" 2>/dev/null | awk '{print $1}' ;;
    sha256sum) sha256sum "$1" 2>/dev/null | awk '{print $1}' ;;
  esac
}
GATE_HOOK_REF="$REPO_ROOT/.githooks/pre-push"
gate_hook_installed() { gate_hooks_state >/dev/null 2>&1; }
# One sentence, shared verbatim by --status and the --fast/--full warning so the
# two can never disagree.  Returns 1 when not installed, so callers branch
# without re-deriving anything.
gate_hooks_state() {
  local hp dir hook want got tool
  hp=$(git config --get core.hooksPath 2>/dev/null || true)
  dir=$(gate_hooks_dir 2>/dev/null || true)
  hook=""
  [ -n "$dir" ] && hook="$dir/pre-push"
  if [ -n "$hook" ] && [ -x "$hook" ]; then
    if ! tool=$(sha256_tool 2>/dev/null); then
      printf 'hooks unverifiable — no sha256 tool (shasum or sha256sum) on PATH; cannot compare %s with .githooks/pre-push\n' "$hook"
      return 1
    fi
    want=$(sha256_file "$GATE_HOOK_REF" 2>/dev/null || true)
    got=$(sha256_file "$hook" 2>/dev/null || true)
    if [ -z "$want" ] || [ -z "$got" ]; then
      printf 'hooks unverifiable — %s could not hash %s (hook %s, repo %s)\n' \
        "$tool" "$hook" "${got:-unreadable}" "${want:-unreadable}"
      return 1
    fi
    if [ "$want" = "$got" ]; then
      if [ -n "$hp" ]; then
        printf 'installed (core.hooksPath=%s)\n' "$hp"
      else
        printf 'installed (default hooks dir %s, core.hooksPath unset)\n' "$dir"
      fi
      return 0
    fi
    printf 'hooks stale — .githooks/pre-push changed since install (%s sha256 %s != repo %s)\n' \
      "$hook" "$got" "$want"
    return 1
  fi
  if [ -n "$hp" ]; then
    printf 'NOT INSTALLED — core.hooksPath=%s but no executable pre-push there\n' "$hp"
  else
    printf 'NOT INSTALLED — core.hooksPath is unset and %s has no pre-push\n' "${dir:-.git/hooks}"
  fi
  return 1
}
# Print on every ungated run.  Deliberately does not change the exit code: a
# developer running --fast by hand before installing must still get a result.
# But the warning has to appear every single time — a gate that is silently
# absent is the whole bug, and a once-per-shell notice would be skippable by
# opening a new terminal.  `--selftest` proves "every time" with two runs.
warn_if_gate_not_installed() {
  local state
  state=$(gate_hooks_state) && return 0
  if [[ "$state" == hooks\ unverifiable* ]]; then
    {
      echo "gate: WARNING — the push gate hook could not be verified in this clone: $state"
      echo "gate: WARNING — \`git push\` cannot be confirmed to run .githooks/pre-push here;"
      echo "gate: WARNING — this result cannot confirm the hook is this gate's pre-push."
      echo "gate: WARNING — fix: put shasum (macOS) or sha256sum (Linux) on PATH, then re-run scripts/gate.sh --status"
    } >&2
    return 0
  fi
  {
    echo "gate: WARNING — the push gate is NOT INSTALLED in this clone: $state"
    echo "gate: WARNING — \`git push\` runs no pre-push hook here and says nothing about it,"
    echo "gate: WARNING — so this result cannot stop anything from reaching $([ -n "${FAST_REMOTE:-}" ] && echo "$FAST_REMOTE" || echo upstream)."
    echo "gate: WARNING — fix once per clone:  scripts/gate.sh --install"
  } >&2
}

# ---------------------------------------------------------------------------
# --status
# ---------------------------------------------------------------------------
# The question this answers: "if the hook did not run, how would we know?"
# The hook cannot log its own skipping (that is what --no-verify means), so the
# witness has to be a comparison: what actually arrived upstream vs. what the
# ledger says was gated.  Ungated commits on the upstream ref are the trace, and
# this command writes them to hook-skips.log the first time it sees them.
run_status() {
  local ref=${1:-${NINI_GATE_UPSTREAM:-origin/main}}
  local head; head=$(git rev-parse HEAD 2>/dev/null || echo '?')
  local dirty="clean"
  [ -n "$(git status --porcelain 2>/dev/null)" ] && dirty="DIRTY"
  local hooks_state hooks_ok=1
  hooks_state=$(gate_hooks_state) || hooks_ok=0

  echo "repo         $REPO_ROOT"
  echo "branch       $(current_branch)  (HEAD $head $dirty)"
  echo "hooks        $hooks_state"
  if [ $hooks_ok -eq 0 ]; then
    if [[ "$hooks_state" == hooks\ unverifiable* ]]; then
      echo "             ↑ the hook exists but could not be verified: nothing below is guaranteed gated."
      echo "             fix: put shasum (macOS) or sha256sum (Linux) on PATH, then re-run --status"
    else
      echo "             ↑ this clone has no active gate hook: nothing below was gated."
      echo "             fix: scripts/gate.sh --install   (local config; worktrees share it)"
    fi
  fi
  echo "ledger       $LEDGER"
  if [ -f "$LEDGER" ]; then
    echo "             $(grep -c . "$LEDGER") event(s)"
  else
    echo "             (no runs recorded yet)"
  fi

  # last full gate
  if [ -f "$LAST_FULL" ]; then
    local fsha fts fuser fsum
    fsha=$(kv sha "$LAST_FULL"); fts=$(kv ts "$LAST_FULL")
    fuser=$(kv user "$LAST_FULL"); fsum=$(kv summary "$LAST_FULL")
    local behind; behind=$(git rev-list --count "$fsha..HEAD" 2>/dev/null || echo '?')
    echo "full gate    last green $(short "$fsha") at $fts by $fuser"
    echo "             $fsum"
    echo "             HEAD is ${behind} commit(s) past that run"
  else
    echo "full gate    NEVER RUN on this machine — 4597 tests nobody has run whole"
  fi

  # fast-pass tips, loaded once for HEAD and for the upstream coverage check
  local -a fast_shas=()
  if [ -f "$LEDGER" ]; then
    while IFS= read -r s; do [ -n "$s" ] && fast_shas+=("$s"); done < <(
      awk -F'\t' '$2=="fast-pass"{for(i=3;i<=NF;i++) if($i ~ /^sha=/){sub(/^sha=/,"",$i); print $i}}' "$LEDGER"
    )
  fi

  # last fast gate for HEAD (exact, or covered as an ancestor of a batch tip)
  local feas tip
  feas=$(last_line_for fast-pass || true)
  if tip=$(fast_pass_tip_for "$head"); then
    if [ "$tip" = "$head" ] && [ -n "$feas" ] && [[ "$feas" == *"sha=$head"* ]]; then
      echo "fast gate    HEAD was gated: $(echo "$feas" | cut -f1,6-)"
    elif [ "$tip" = "$head" ]; then
      local head_pass
      head_pass=$(awk -F'\t' -v s="sha=$head" '$2=="fast-pass" && index($0,s)' "$LEDGER" 2>/dev/null | tail -1)
      echo "fast gate    HEAD was gated: $(echo "$head_pass" | cut -f1,6-)"
    else
      echo "fast gate    HEAD was gated as an ancestor of fast-pass $(short "$tip") (the ledger records a batch push's tip)"
    fi
  else
    local head_events; head_events=$(awk -F'\t' -v s="sha=$head" 'index($0,s)' "$LEDGER" 2>/dev/null | tail -1)
    if [ -n "$head_events" ]; then
      echo "fast gate    HEAD: $(echo "$head_events" | cut -f1,2,6-)"
    else
      echo "fast gate    NO RECORD FOR HEAD → the hook did not run (--no-verify / not installed)"
    fi
  fi

  # T1198: a fast failure's full step output is saved and its path recorded in
  # the ledger; surface it here so "why was the push blocked" has an answer
  # without re-running 8 minutes of tests.
  local last_fast_fail
  last_fast_fail=$(awk -F'\t' '$2=="fast-fail"{line=$0} END{if(line!="") print line}' "$LEDGER" 2>/dev/null || true)
  if [ -n "$last_fast_fail" ]; then
    local lfsha lflog lfwhen
    lfsha=$(line_kv "$last_fast_fail" sha)
    lflog=$(line_kv "$last_fast_fail" log)
    lfwhen=$(printf '%s' "$last_fast_fail" | cut -f1)
    echo "last fast fail $(short "$lfsha") at $lfwhen"
    if [ -n "$lflog" ]; then
      echo "             full step output: $lflog"
    else
      echo "             (no log= on that ledger line — recorded before T1198)"
    fi
  fi

  # upstream vs ledger
  if ! git rev-parse --verify --quiet "$ref" >/dev/null; then
    echo "upstream     $ref does not exist locally (fetch it, then re-run)"
    return 0
  fi
  echo "upstream     $ref = $(short "$(git rev-parse "$ref")")"
  local -a fulls=()
  if [ -f "$LEDGER" ]; then
    while IFS= read -r s; do [ -n "$s" ] && fulls+=("$s"); done < <(
      awk -F'\t' '$2=="full-pass"{for(i=3;i<=NF;i++) if($i ~ /^sha=/){sub(/^sha=/,"",$i); print $i}}' "$LEDGER"
    )
  fi
  local -a uncovered=()
  local list
  if [ ${#fulls[@]} -eq 0 ]; then
    # Without at least one --full pass there is nothing to compare against:
    # every commit on the remote predates the ledger, so calling them all
    # "ungated" would be a 1200-line lie.  Say UNKNOWN and how to fix it.
    echo "coverage     UNKNOWN — no --full baseline on this machine yet."
    echo "             one \`scripts/gate.sh --full\` pass covers every commit up to its sha;"
    echo "             after that this line names the commits that arrived with no record."
    return 0
  fi
  list=$(git rev-list "$ref" --not "${fulls[@]}" 2>/dev/null)
  while IFS= read -r c; do
    [ -n "$c" ] || continue
    # T1189: exact sha OR an ancestor of a fast-pass tip (batch pushes record
    # only the tip; the check covers the whole merge-base..tip range).
    if ! fast_pass_tip_for "$c" >/dev/null; then uncovered+=("$c"); fi
  done <<<"$list"

  if [ ${#uncovered[@]} -eq 0 ]; then
    echo "coverage     every commit on $ref is covered by a full-gate run or a fast-gate record"
    return 0
  fi
  echo "coverage     ${#uncovered[@]} commit(s) on $ref have NO gate record:"
  local c n=0
  for c in "${uncovered[@]}"; do
    n=$((n + 1)); [ $n -le 5 ] && echo "             $(short "$c") $(git log -1 --format=%s "$c" 2>/dev/null)"
  done
  [ ${#uncovered[@]} -gt 5 ] && echo "             … $(( ${#uncovered[@]} - 5 )) more (git rev-list $ref --not <full-gate shas>)"
  echo "coverage     ↑ either pushed with --no-verify, or the hook is not installed"
  # write the trace, once per commit
  mkdir -p "$STATE_DIR"
  for c in "${uncovered[@]}"; do
    if ! grep -q "sha=$c" "$SKIPS" 2>/dev/null; then
      printf '%s\t%s\t%s\t%s\tdetected: reached %s with no gate record (--no-verify or hook not installed)\n' \
        "$(TS)" "$(current_branch)" "$c" "$USER_NAME" "$ref" >>"$SKIPS"
    fi
  done
  echo "             recorded in $SKIPS"
  return 0
}

# ---------------------------------------------------------------------------
# --precheck  (T1194: the cheap half; .githooks/pre-commit is the hard half)
# ---------------------------------------------------------------------------
# Prints every commit `origin/main..main` with author + subject and marks any
# commit whose author email is not in the whitelist.  The 2026-12-14 garbage
# commit (`a8fb6423 first`, author t@example.com) would have lit up here in one
# line — the fast gate and --covers never saw it because a.txt is in no member.
run_precheck() {
  local upstream=${1:-${NINI_GATE_UPSTREAM:-origin/main}}
  local whitelist=${NINI_GATE_AUTHOR_WHITELIST:-xusai@presence.email}
  # T1196: shared git config must not carry user.*.  `git config user.email x`
  # (without --global) writes <common-dir>/config, which every worktree of this
  # clone shares; a test that did that once turned later commits into
  # `T <t@example.com>`.  Identity belongs in the global config.
  local common_dir common_config shared_user
  common_dir=$(git rev-parse --git-common-dir 2>/dev/null || true)
  case "$common_dir" in
    "") ;;
    /*) ;;
    *) common_dir="$REPO_ROOT/$common_dir" ;;
  esac
  if [ -n "$common_dir" ]; then
    common_config="$common_dir/config"
    shared_user=$(git config --file "$common_config" --get-regexp '^user\.' 2>/dev/null || true)
    if [ -n "$shared_user" ]; then
      echo "precheck: FAILED — shared git config has user.* set (must be global-only):" >&2
      printf '  %s\n' "$shared_user" >&2
      echo "precheck: fix: git config --file $common_config --unset-all user.name; git config --file $common_config --unset-all user.email" >&2
      return 1
    fi
  fi
  if ! git rev-parse --verify --quiet "$upstream" >/dev/null; then
    echo "precheck: upstream ref $upstream does not exist locally (fetch it first)" >&2
    return 2
  fi
  local commits
  commits=$(git log --format='%h%x09%an%x09%ae%x09%s' "$upstream..main" 2>/dev/null) || {
    echo "precheck: could not read $upstream..main" >&2
    return 2
  }
  if [ -z "$commits" ]; then
    echo "precheck: main has no commits past $upstream — nothing to inspect"
    return 0
  fi
  echo "precheck: commits on main not on $upstream (whitelist: $whitelist)"
  local bad=0 total=0 sha an ae subject allowed
  while IFS=$'\t' read -r sha an ae subject; do
    [ -z "${sha:-}" ] && continue
    total=$((total + 1))
    allowed=0
    for email in $whitelist; do
      [ "$ae" = "$email" ] && allowed=1 && break
    done
    if [ "$allowed" = 1 ]; then
      printf '  ok   %s %s <%s> %s\n' "$sha" "$an" "$ae" "$subject"
    else
      printf '>> SUSPICIOUS (author not whitelisted): %s %s <%s> %s\n' "$sha" "$an" "$ae" "$subject"
      bad=$((bad + 1))
    fi
  done <<EOF
$commits
EOF
  if [ "$bad" -gt 0 ]; then
    echo "precheck: FAILED — $bad of $total commit(s) on main have a non-whitelisted author" >&2
    echo "precheck: inspect them before pushing:  git show <sha>" >&2
    return 1
  fi
  echo "precheck: OK — $total commit(s), all authors whitelisted"
  return 0
}

# ---------------------------------------------------------------------------
# --install / --uninstall
# ---------------------------------------------------------------------------
# core.hooksPath is local config: it cannot be committed, so a fresh clone has
# no hook until someone runs this.  `--status` prints the state for that reason.
run_install() {
  git config core.hooksPath .githooks
  chmod +x "$REPO_ROOT/.githooks/pre-push" 2>/dev/null || true
  chmod +x "$REPO_ROOT/.githooks/pre-commit" 2>/dev/null || true
  echo "hooks installed: core.hooksPath=$(git config --get core.hooksPath)"
  echo "pre-push:   $(ls -l "$REPO_ROOT/.githooks/pre-push" 2>/dev/null || echo MISSING)"
  echo "pre-commit: $(ls -l "$REPO_ROOT/.githooks/pre-commit" 2>/dev/null || echo MISSING)"
  # T1195: a fast gate can run 5 minutes; GitHub closes an idle SSH connection
  # before the push pack is sent, and then `git push` exits 141 (SIGPIPE) right
  # after the gate printed PASS.  `core.sshCommand` is repo-local config that
  # actually reaches the ssh process (which is started BEFORE pre-push runs —
  # a hook cannot fix the current connection).  Only set it when the user has
  # not configured their own; never override a custom ssh command.
  if [ -z "${GIT_SSH_COMMAND:-}" ] && ! git config --get core.sshCommand >/dev/null 2>&1; then
    git config --local core.sshCommand "ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=8"
    echo "ssh keepalive: core.sshCommand=$(git config --get core.sshCommand)"
  else
    echo "ssh keepalive: existing GIT_SSH_COMMAND / core.sshCommand left untouched"
  fi
  # core.hooksPath lives in <common-dir>/config, so this one command covers every
  # worktree of this clone (measured 2026-12-14).  Only a fresh `git clone` needs
  # to run it again — that is the case T1160 exists for.
  echo "scope:   this clone, all its worktrees (the setting is in $(git rev-parse --git-common-dir)/config)"
  echo "try it:  scripts/gate.sh --status"
}
run_uninstall() {
  git config --unset core.hooksPath || true
  echo "hooks uninstalled (core.hooksPath unset)"
}

# ---------------------------------------------------------------------------
# --selftest  (T1188 anti-regression, extended by T1232)
# ---------------------------------------------------------------------------
# Three things must stay true after every edit to the hook-state code:
#   1. the NOT-INSTALLED warning is printed on EVERY --fast run — not once per
#      shell, not once per clone (T1160; a "show it once" fix would hide the
#      gate again);
#   2. an executable pre-push that is not this repo's hook — e.g. a literal
#      `exit 0` placed in .git/hooks — is reported `hooks stale`, never
#      `installed`;
#   3. when neither shasum nor sha256sum is on PATH, an installed hook is
#      reported `hooks unverifiable — no sha256 tool`, not `hooks stale`, and
#      both --status and --fast stay exit 0 (T1232).
# All run in a throwaway git repo under mktemp -d, with a stub `uv` and its own
# NINI_GATE_STATE_DIR, so the real clone's hooks and ledger are never touched.
run_selftest() {
  local tmp repo bin state nobin rc=0 i out run_rc st pdir entry name oldifs
  tmp=$(mktemp -d) || { echo "selftest: mktemp failed" >&2; return 1; }
  repo="$tmp/repo"; bin="$tmp/bin"; state="$tmp/state"
  mkdir -p "$repo/scripts" "$repo/.githooks" "$bin" "$state" || { rm -rf "$tmp"; return 1; }
  if ! cp "$REPO_ROOT/scripts/gate.sh" "$repo/scripts/gate.sh" ||
     ! cp "$REPO_ROOT/.githooks/pre-push" "$repo/.githooks/pre-push"; then
    echo "selftest: cannot copy gate files" >&2; rm -rf "$tmp"; return 1
  fi
  chmod +x "$repo/scripts/gate.sh" "$repo/.githooks/pre-push"
  cat >"$bin/uv" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
  chmod +x "$bin/uv"
  if ! (cd "$repo" &&
    git init -q -b main &&
    git config user.email selftest@example.com &&
    git config user.name selftest &&
    git add -A &&
    git commit -qm init); then
    echo "selftest: cannot create temp repo" >&2; rm -rf "$tmp"; return 1
  fi

  # 1. fresh repo, no core.hooksPath: --fast twice, WARNING both times.
  for i in 1 2; do
    out=$(cd "$repo" && PATH="$bin:$PATH" NINI_GATE_STATE_DIR="$state" \
      bash scripts/gate.sh --fast 2>&1); run_rc=$?
    if [ $run_rc -ne 0 ] ||
       ! has "$out" 'gate: WARNING — the push gate is NOT INSTALLED'; then
      echo "selftest FAIL: --fast run $i (rc=$run_rc) did not print the NOT-INSTALLED WARNING" >&2
      printf '%s\n' "$out" | tail -20 >&2
      rc=1
    else
      echo "selftest ok: --fast run $i printed the NOT-INSTALLED WARNING"
    fi
  done

  # 2. foreign executable pre-push (`exit 0`) -> stale, and --status stays exit 0.
  printf '#!/usr/bin/env bash\nexit 0\n' >"$repo/.git/hooks/pre-push"
  chmod +x "$repo/.git/hooks/pre-push"
  out=$(cd "$repo" && PATH="$bin:$PATH" NINI_GATE_STATE_DIR="$state" \
    bash scripts/gate.sh --status 2>&1); st=$?
  if [ $st -ne 0 ]; then
    echo "selftest FAIL: --status exited $st on a stale hook (must stay 0 — it is a report)" >&2
    rc=1
  elif has "$out" 'hooks stale — .githooks/pre-push changed since install'; then
    echo "selftest ok: exit-0 pre-push reported stale, --status exit 0"
  else
    echo "selftest FAIL: exit-0 pre-push was not reported stale" >&2
    printf '%s\n' "$out" | head -20 >&2
    rc=1
  fi

  # 3. correct hook (core.hooksPath=.githooks) -> installed, sha matches, exit 0.
  (cd "$repo" && git config core.hooksPath .githooks)
  out=$(cd "$repo" && PATH="$bin:$PATH" NINI_GATE_STATE_DIR="$state" \
    bash scripts/gate.sh --status 2>&1); st=$?
  if [ $st -eq 0 ] && has "$out" 'installed (core.hooksPath=.githooks)'; then
    echo "selftest ok: installed hook matches .githooks/pre-push by sha256, --status exit 0"
  else
    echo "selftest FAIL: installed hook was not reported installed (status $st)" >&2
    printf '%s\n' "$out" | head -20 >&2
    rc=1
  fi

  # 4. installed hook, but no shasum/sha256sum on PATH -> `unverifiable`, not
  #    `stale` (T1232): an absent hash tool cannot tell whether the hook differs
  #    from .githooks/pre-push.  Neither --status nor --fast may turn red.
  nobin="$tmp/nobin"
  mkdir -p "$nobin"
  oldifs=$IFS; IFS=:
  for pdir in $PATH; do
    [ -d "$pdir" ] || continue
    for entry in "$pdir"/*; do
      [ -e "$entry" ] || continue
      [ -d "$entry" ] && continue
      name=${entry##*/}
      [ "$name" = shasum ] && continue
      [ "$name" = sha256sum ] && continue
      [ -e "$nobin/$name" ] && continue
      ln -s "$entry" "$nobin/$name" 2>/dev/null || true
    done
  done
  IFS=$oldifs
  if PATH="$bin:$nobin" command -v shasum >/dev/null 2>&1 ||
     PATH="$bin:$nobin" command -v sha256sum >/dev/null 2>&1; then
    echo "selftest FAIL: could not hide shasum/sha256sum from the restricted PATH" >&2
    rc=1
  fi
  out=$(cd "$repo" && PATH="$bin:$nobin" NINI_GATE_STATE_DIR="$state" \
    bash scripts/gate.sh --status 2>&1); st=$?
  if [ $st -ne 0 ]; then
    echo "selftest FAIL: --status exited $st without a sha256 tool (must stay 0)" >&2
    rc=1
  elif has "$out" 'hooks unverifiable — no sha256 tool' &&
       ! has "$out" 'hooks stale' &&
       ! has "$out" 'no active gate hook'; then
    echo "selftest ok: no sha256 tool reported unverifiable (not stale), --status exit 0"
  else
    echo "selftest FAIL: no sha256 tool was not reported unverifiable" >&2
    printf '%s\n' "$out" | head -20 >&2
    rc=1
  fi
  out=$(cd "$repo" && PATH="$bin:$nobin" NINI_GATE_STATE_DIR="$state" \
    bash scripts/gate.sh --fast 2>&1); run_rc=$?
  if [ $run_rc -ne 0 ]; then
    echo "selftest FAIL: --fast exited $run_rc without a sha256 tool (must stay 0)" >&2
    rc=1
  elif has "$out" 'gate: WARNING — the push gate hook could not be verified' &&
       has "$out" 'hooks unverifiable — no sha256 tool' &&
       ! has "$out" 'hooks stale' &&
       ! has "$out" 'NOT INSTALLED'; then
    echo "selftest ok: --fast without a sha256 tool stayed exit 0 and said unverifiable"
  else
    echo "selftest FAIL: --fast without a sha256 tool did not say unverifiable" >&2
    printf '%s\n' "$out" | head -20 >&2
    rc=1
  fi

  # 5. T1202: every fast ledger line carries the machine state, and a failed
  #    step's full output is saved under gate-logs/fast-<ts>-<sha>/.
  last_pass=$(awk -F'\t' '$2=="fast-pass"' "$state/push-gate.log" 2>/dev/null | tail -1)
  if has "$last_pass" 'load=' && has "$last_pass" 'ncpu=' && has "$last_pass" 'mem='; then
    echo "selftest ok: fast ledger line carries load=/ncpu=/mem="
  else
    echo "selftest FAIL: fast-pass ledger line has no load=/ncpu=/mem=" >&2
    tail -3 "$state/push-gate.log" >&2
    rc=1
  fi

  # 6. T1202 retry semantics against a throwaway untracked .mjs (repo-level
  #    `node --check`) and a stub node.  NINI_GATE_LOAD1 is the test seam so
  #    the overloaded cases do not need to load the machine:
  #      overloaded + fail-then-pass -> FLAKY, fast-flaky (never fast-pass),
  #                                     full output saved, exit 1;
  #      overloaded + always fail    -> retried once, still FAILED + fast-fail;
  #      normal load + always fail   -> NOT retried (1 call), FAILED.
  mkdir -p "$tmp/nodebin" "$repo/node_modules"
  printf 'export const x = 1;\n' >"$repo/scripts/t1202-probe.mjs"
  cat >"$tmp/nodebin/node" <<'STUB'
#!/usr/bin/env bash
count_file=${NODE_STUB_COUNT:?}
n=0
[ -f "$count_file" ] && n=$(cat "$count_file")
n=$((n + 1))
printf '%s\n' "$n" >"$count_file"
if [ "${NODE_STUB_MODE:-once}" = once ]; then
  [ "$n" -eq 1 ] && exit 1
  exit 0
fi
exit 1
STUB
  chmod +x "$tmp/nodebin/node"

  flaky_state="$tmp/state-flaky"
  flaky_out=$(cd "$repo" && NODE_STUB_COUNT="$tmp/node.count.1" NODE_STUB_MODE=once \
    PATH="$bin:$tmp/nodebin:$PATH" NINI_GATE_STATE_DIR="$flaky_state" NINI_GATE_LOAD1=999 \
    bash scripts/gate.sh --fast 2>&1); flaky_rc=$?
  calls=$(cat "$tmp/node.count.1" 2>/dev/null || echo 0)
  flaky_led=$(awk -F'\t' '$2=="fast-flaky"' "$flaky_state/push-gate.log" 2>/dev/null)
  flaky_pass=$(awk -F'\t' '$2=="fast-pass"' "$flaky_state/push-gate.log" 2>/dev/null)
  if [ "$flaky_rc" -eq 1 ] &&
     has "$flaky_out" "FLAKY (load 999): step 'node --check scripts/t1202-probe.mjs'" &&
     has "$flaky_out" 'logged as flaky, not green' &&
     has "$flaky_led" 'load=999' &&
     [ -z "$flaky_pass" ] &&
     [ "$calls" = 2 ] &&
     [ -n "$(find "$flaky_state/gate-logs" -name 'step-*.log' 2>/dev/null | head -1)" ]; then
    echo "selftest ok: overloaded fail-then-pass -> FLAKY + fast-flaky + full log, exit 1"
  else
    echo "selftest FAIL: overloaded fail-then-pass was not recorded FLAKY (rc=$flaky_rc calls=$calls)" >&2
    printf '%s\n' "$flaky_out" | tail -20 >&2
    [ -f "$flaky_state/push-gate.log" ] && tail -3 "$flaky_state/push-gate.log" >&2
    rc=1
  fi

  red_state="$tmp/state-red"
  red_out=$(cd "$repo" && NODE_STUB_COUNT="$tmp/node.count.2" NODE_STUB_MODE=always \
    PATH="$bin:$tmp/nodebin:$PATH" NINI_GATE_STATE_DIR="$red_state" NINI_GATE_LOAD1=999 \
    bash scripts/gate.sh --fast 2>&1); red_rc=$?
  calls=$(cat "$tmp/node.count.2" 2>/dev/null || echo 0)
  red_led=$(awk -F'\t' '$2=="fast-fail"' "$red_state/push-gate.log" 2>/dev/null)
  red_flaky=$(awk -F'\t' '$2=="fast-flaky"' "$red_state/push-gate.log" 2>/dev/null)
  if [ "$red_rc" -eq 1 ] &&
     has "$red_out" 'gate:fast  FAILED in' &&
     ! has "$red_out" 'FLAKY' &&
     has "$red_led" 'load=999' &&
     [ -z "$red_flaky" ] &&
     [ "$calls" = 2 ]; then
    echo "selftest ok: real red under load retried once -> still FAILED + fast-fail"
  else
    echo "selftest FAIL: real red under load was not FAILED after one retry (rc=$red_rc calls=$calls)" >&2
    printf '%s\n' "$red_out" | tail -20 >&2
    [ -f "$red_state/push-gate.log" ] && tail -3 "$red_state/push-gate.log" >&2
    rc=1
  fi

  calm_state="$tmp/state-calm"
  calm_out=$(cd "$repo" && NODE_STUB_COUNT="$tmp/node.count.3" NODE_STUB_MODE=always \
    PATH="$bin:$tmp/nodebin:$PATH" NINI_GATE_STATE_DIR="$calm_state" NINI_GATE_LOAD1=1 \
    bash scripts/gate.sh --fast 2>&1); calm_rc=$?
  calls=$(cat "$tmp/node.count.3" 2>/dev/null || echo 0)
  if [ "$calm_rc" -eq 1 ] && [ "$calls" = 1 ] &&
     ! has "$calm_out" 'retrying once'; then
    echo "selftest ok: normal load -> no retry (1 attempt), FAILED"
  else
    echo "selftest FAIL: normal load retried or did not fail (rc=$calm_rc calls=$calls)" >&2
    printf '%s\n' "$calm_out" | tail -20 >&2
    rc=1
  fi
  rm -f "$repo/scripts/t1202-probe.mjs"

  rm -rf "$tmp"
  if [ $rc -eq 0 ]; then
    echo "selftest: all passed"
  else
    echo "selftest: FAILED" >&2
  fi
  return $rc
}

# ---------------------------------------------------------------------------
# arg parsing
# ---------------------------------------------------------------------------
cmd=""; positional=()
while [ $# -gt 0 ]; do
  case "$1" in
    --fast|--full|--status|--install|--uninstall|--affected|--covers|--selftest|--precheck)
      [ -n "$cmd" ] && { echo "gate: pick one action" >&2; exit 2; }
      cmd=$1 ;;
    --sha) FAST_SHA=${2:-}; INCLUDE_WORKTREE=0; shift ;;
    --sha=*) FAST_SHA=${1#*=}; INCLUDE_WORKTREE=0 ;;
    --remote) FAST_REMOTE=${2:-}; shift ;;
    --remote=*) FAST_REMOTE=${1#*=} ;;
    --source) FAST_SOURCE=${2:-}; shift ;;
    --source=*) FAST_SOURCE=${1#*=} ;;
    # --escalate: "this push targets refs/heads/main", so the slow per-member
    # suites (tier `main` in member_checks_table) are due as well.  The hook
    # passes it for refs/heads/main, next to the --covers call that already
    # keys on the same boundary.  Without it a branch push only runs the fast
    # tier, and says so, every time.
    --escalate|--tier=main) FAST_ESCALATE=1 ;;
    --tier) [ "${2:-}" = main ] && FAST_ESCALATE=1; shift ;;
    -h|--help) cmd=--help ;;
    *) positional+=("$1") ;;
  esac
  shift
done
[ -z "$cmd" ] && cmd=--help

case "$cmd" in
  --fast) run_fast ;;
  --full) run_full ;;
  --status) run_status "${positional[0]:-}" ;;
  --covers) run_covers "${positional[0]:-HEAD}" ;;
  --install) run_install ;;
  --uninstall) run_uninstall ;;
  --selftest) run_selftest ;;
  --precheck) run_precheck "${positional[0]:-}" ;;
  --affected)
    sha=${positional[0]:-HEAD}
    echo "changed files (vs $(base_ref || echo '<no base>')):
$(changed_files "$sha")"
    echo "affected members: $(affected_members "$sha" | tr '\n' ' ')" ;;
  --help|*)
    # Every line of the header block, however long it grows.
    awk 'NR>1 { if (/^#/) { sub(/^# ?/, ""); print; next } else exit }' "$0"
    ;;
esac
