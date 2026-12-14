#!/usr/bin/env bash
# The push gate.  See docs/DEV-GATE.md for why it is shaped this way.
#
# One command with five jobs, because a rule that lives in someone's memory is not
# a gate (T1134 wrote "run the whole-repo pytest before you push" into the global
# agent config; the next incident arrived before the sentence was a week old):
#
#   --fast    what `.githooks/pre-push` runs.  Package-level: only the packages
#             touched by this push, plus the protocol schema --check (the exact
#             check whose absence let T1109's stale schema reach main), plus ruff.
#             Measured here: 3 s when no package is touched, 1:36 for nini-core,
#             4:29 for nini-service — slow enough to be noticed, cheap enough to
#             sit in the push path (the whole repo is 13:45).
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
#   --install / --uninstall   set core.hooksPath=.githooks (local config only)
#
# State (all outside the repo, so a dirty worktree cannot fake it):
#   ${NINI_GATE_STATE_DIR:-~/.local/share/nini}/push-gate.log    every run, pass or fail
#   ${NINI_GATE_STATE_DIR:-~/.local/share/nini}/hook-skips.log   attempted/suspected skips
#   ${NINI_GATE_STATE_DIR:-~/.local/share/nini}/last-full-green  the last --full pass
#   ${NINI_GATE_STATE_DIR:-~/.local/share/nini}/gate-logs/       full output of each --full
#
# Exit codes: 0 = gate passed, 1 = gate failed, 2 = could not run the gate
# (missing tool / unknown base / no hooks).  Exit 2 is deliberately distinct:
# "I could not check" must never look like "I checked and it is fine".
set -uo pipefail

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
# package discovery: a workspace member is any apps/* or packages/* directory
# that carries its own pyproject.toml.  Read from disk, not from a hand-kept
# list, so a new package is gated the day it appears.
# ---------------------------------------------------------------------------
all_members() {
  local d
  for d in apps/* packages/*; do
    [ -f "$d/pyproject.toml" ] && echo "$d"
  done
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
FAST_SHA=""; FAST_REMOTE=""; FAST_SOURCE=${NINI_GATE_SOURCE:-cli}
run_fast() {
  local sha=${FAST_SHA:-HEAD}
  sha=$(git rev-parse --verify "$sha" 2>/dev/null) || {
    echo "gate: no such commit: ${FAST_SHA}" >&2
    exit 2
  }
  local start=$SECONDS rc=0 failed=()
  local -a affected=()
  affected=($(affected_members "$sha"))
  local changed; changed=$(changed_files "$sha")

  command -v uv >/dev/null || { echo "gate:fast  uv not on PATH — cannot check" >&2; exit 2; }

  echo "gate:fast  sha=$sha  branch=$(current_branch)"
  echo "gate:fast  changed files: $(echo "$changed" | grep -c . || true)"
  if [ ${#affected[@]} -eq 0 ]; then
    echo "gate:fast  affected packages: none (no Python package file touched)"
  else
    echo "gate:fast  affected packages: ${affected[*]}"
  fi

  # 1. schema freshness.  Always, not only for protocol changes: a stale
  #    *_data.json is produced by editing a model, but the file that goes stale
  #    can sit in a package the author never opened (T1109).
  echo "gate:fast  [1/3] export_schema --check"
  if ! out=$(uv run python packages/nini-protocol/scripts/export_schema.py --check 2>&1); then
    echo "$out" | tail -20
    failed+=("schema")
    rc=1
  else
    echo "gate:fast  [1/3] schema ok"
  fi

  # 2. ruff.  Both halves: `check` for lint, `format --check` for the
  #    formatting nit that kept main red four times in a row (ci.yml header).
  echo "gate:fast  [2/3] ruff check + ruff format --check"
  if ! out=$(uv run ruff check . 2>&1); then
    echo "$out" | tail -20; failed+=("ruff-check"); rc=1
  fi
  if ! out=$(uv run ruff format --check . 2>&1); then
    echo "$out" | tail -20; failed+=("ruff-format"); rc=1
  fi
  [ $rc -eq 0 ] && echo "gate:fast  [2/3] ruff ok"

  # 3. the touched packages' own suites.  Package level, NOT whole repo: the
  #    full suite is ~10 min and does not belong between a developer and
  #    `git push` (docs/DEV-GATE.md, "why not the full suite here").
  echo "gate:fast  [3/3] pytest on affected packages"
  if [ ${#affected[@]} -eq 0 ]; then
    echo "gate:fast  [3/3] skipped (no affected package)"
  else
    if ! out=$(uv run pytest -q "${affected[@]}" 2>&1); then
      echo "$out" | tail -30; failed+=("pytest:${affected[*]}"); rc=1
    else
      echo "$out" | tail -3
    fi
  fi

  local dur=$((SECONDS - start))
  if [ $rc -eq 0 ]; then
    ledger fast-pass "$sha" "dur=${dur}s" "affected=${affected[*]:-none}" \
      "source=$FAST_SOURCE" "remote=${FAST_REMOTE:--}"
  else
    ledger fast-fail "$sha" "dur=${dur}s" "failed=${failed[*]}" \
      "source=$FAST_SOURCE" "remote=${FAST_REMOTE:--}"
    echo "gate:fast  FAILED in ${dur}s: ${failed[*]:-unknown}" >&2
    echo "gate:fast  nothing was pushed.  Fix, or (deliberately) run scripts/gate.sh --full." >&2
    return 1
  fi
  echo "gate:fast  PASS in ${dur}s"
  full_gate_note
  return 0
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

# ---------------------------------------------------------------------------
# --full
# ---------------------------------------------------------------------------
run_full() {
  mkdir -p "$LOG_DIR"
  local sha; sha=$(git rev-parse HEAD)
  local log="$LOG_DIR/$(date -u +%Y%m%dT%H%M%SZ)-$(short "$sha").log"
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
  local hooks_path; hooks_path=$(git config --get core.hooksPath 2>/dev/null || true)
  local hooks_state="NOT INSTALLED — .githooks/pre-push will never run"
  if [ -n "$hooks_path" ]; then
    if [ -x "$REPO_ROOT/$hooks_path/pre-push" ] || [ -x "$hooks_path/pre-push" ]; then
      hooks_state="installed (core.hooksPath=$hooks_path)"
    else
      hooks_state="core.hooksPath=$hooks_path but no executable pre-push there"
    fi
  fi

  echo "repo         $REPO_ROOT"
  echo "branch       $(current_branch)  (HEAD $head $dirty)"
  echo "hooks        $hooks_state"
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

  # last fast gate for HEAD
  local feas; feas=$(last_line_for fast-pass || true)
  if [ -n "$feas" ] && [[ "$feas" == *"sha=$head"* ]]; then
    echo "fast gate    HEAD was gated: $(echo "$feas" | cut -f1,6-)"
  else
    local head_events; head_events=$(awk -F'\t' -v s="sha=$head" 'index($0,s)' "$LEDGER" 2>/dev/null | tail -1)
    if [ -n "$head_events" ]; then
      echo "fast gate    HEAD: $(echo "$head_events" | cut -f1,2,6-)"
    else
      echo "fast gate    NO RECORD FOR HEAD → the hook did not run (--no-verify / not installed)"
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
  local -a fast_shas=()
  if [ -f "$LEDGER" ]; then
    while IFS= read -r s; do [ -n "$s" ] && fast_shas+=("$s"); done < <(
      awk -F'\t' '$2=="fast-pass"{for(i=3;i<=NF;i++) if($i ~ /^sha=/){sub(/^sha=/,"",$i); print $i}}' "$LEDGER"
    )
  fi
  while IFS= read -r c; do
    [ -n "$c" ] || continue
    local gated=""
    local f
    for f in ${fast_shas[@]+"${fast_shas[@]}"}; do [ "$f" = "$c" ] && gated=1 && break; done
    [ -z "$gated" ] && uncovered+=("$c")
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
# --install / --uninstall
# ---------------------------------------------------------------------------
# core.hooksPath is local config: it cannot be committed, so a fresh clone has
# no hook until someone runs this.  `--status` prints the state for that reason.
run_install() {
  git config core.hooksPath .githooks
  chmod +x "$REPO_ROOT/.githooks/pre-push" 2>/dev/null || true
  echo "hooks installed: core.hooksPath=$(git config --get core.hooksPath)"
  echo "pre-push: $(ls -l "$REPO_ROOT/.githooks/pre-push" 2>/dev/null || echo MISSING)"
  echo "try it:  scripts/gate.sh --status"
}
run_uninstall() {
  git config --unset core.hooksPath || true
  echo "hooks uninstalled (core.hooksPath unset)"
}

# ---------------------------------------------------------------------------
# arg parsing
# ---------------------------------------------------------------------------
cmd=""; positional=()
while [ $# -gt 0 ]; do
  case "$1" in
    --fast|--full|--status|--install|--uninstall|--affected|--covers)
      [ -n "$cmd" ] && { echo "gate: pick one action" >&2; exit 2; }
      cmd=$1 ;;
    --sha) FAST_SHA=${2:-}; INCLUDE_WORKTREE=0; shift ;;
    --sha=*) FAST_SHA=${1#*=}; INCLUDE_WORKTREE=0 ;;
    --remote) FAST_REMOTE=${2:-}; shift ;;
    --remote=*) FAST_REMOTE=${1#*=} ;;
    --source) FAST_SOURCE=${2:-}; shift ;;
    --source=*) FAST_SOURCE=${1#*=} ;;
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
  --affected)
    sha=${positional[0]:-HEAD}
    echo "changed files (vs $(base_ref || echo '<no base>')):
$(changed_files "$sha")"
    echo "affected: $(affected_members "$sha" | tr '\n' ' ')" ;;
  --help|*)
    sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
    ;;
esac
