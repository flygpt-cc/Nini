# The push gate

Why: we push directly to `main`, so a `required` status check never protects it —
CI runs *after* the commit is already history. Every "main went red again" in
2026 has the same shape: a check that exists, ran nowhere, and was trusted.

Two incidents set the shape of this gate:

* **T1109** — a `packages/nini-protocol` model edit left generated `*_data.json`
  schemas stale; the sync test in `packages/nini-protocol/tests` went red and
  reached `main`, because the card's test list did not include the package and
  nothing else looked. It was caught only because someone happened to run the
  whole suite by hand.
* **T1134** wrote the lesson into a config file: "run the whole-repo pytest
  merged, before you push". That is the same kind of rule as the one it
  replaced — it works only while someone remembers. It did hold once (T1145's
  merge went `1 failed, 4597 passed` and the push stopped), which is exactly the
  point: it held because a person chose to run it.

So the rule is now a command with state on disk.

## What is measured, on this machine (2026-12-14)

MacBook, 8 cores / 24 GB, worktree `/Users/jerry/nini-t1140`, `main = a9316ff5`,
run under `load average 7–17` (two orphaned `yes` processes at ~96 % CPU each were
already running; they belong to another session and were left alone — so these
numbers are an *upper bound*, and the 10-minute figure on the T1134 card was taken
on a quieter machine).

| run | command | wall clock | result |
| --- | --- | --- | --- |
| cold | `uv run pytest -q` (fresh `.venv`, no `__pycache__`, no `.pytest_cache`) | **13:25** (pytest 805.7 s) | `1 failed, 4597 passed, 1 skipped` — the failure is a load-sensitive sleep, see below |
| hot | `uv run pytest -q` (immediately again) | **13:45** (pytest 825.2 s) | `4598 passed, 1 skipped` — green |
| via the gate, clean tree | `scripts/gate.sh --full` | **12:00** (pytest 715.7 s) | `4598 passed, 1 skipped` — recorded in `last-full-green` (`dirty=no`) |
| via the gate, dirty tree | `scripts/gate.sh --full` | 12:57 (pytest 772.7 s) | green, recorded with `dirty=yes` and a warning |
| fast gate, no package touched | `scripts/gate.sh --fast` | **3 s** | schema + ruff only |
| fast gate, `packages/nini-core` touched | `scripts/gate.sh --fast` | **1:36** (pytest 93.7 s, 1039 tests) | pass |
| one package alone | `uv run pytest -q apps/nini-service` | **4:29** (1380 tests) | pass |

Non-Python members, measured 2026-12-14 on `/Users/jerry/nini-t1166`
(`main = 1622b713`, same machine, `pnpm install` warm) — these are the numbers
the T1166 fix is built on:

| run | command | wall clock | notes |
| --- | --- | --- | --- |
| web tests | `node scripts/test-all.mjs --filter apps/web` | **232 s** (1306 cases / 131 files) | the same command CI's `web` job runs as `pnpm test` |
| mobile typecheck | `pnpm -C apps/mobile exec tsc --noEmit` | **4 s** | the first half of `apps/mobile`'s `test` script |
| mobile tests | `node scripts/test-all.mjs --filter apps/mobile` | **68 s** (1163 cases / 107 files) | main tier |
| client-data typecheck | `pnpm -C packages/nini-client-data exec tsc --noEmit` | **1 s** | first half of its `test` script |
| client-data tests | `node scripts/test-all.mjs --filter packages/nini-client-data` | **74 s** (521 cases / 45 files) | main tier |
| sdk tests | `node scripts/test-all.mjs --filter packages/nini-sdk-ts` | **15 s** (96 cases / 2 files) | fast tier: cheap enough for every push |
| creative tests | `node scripts/test-all.mjs --filter packages/nini-creative` | **4 s** (60 cases / 7 files) | fast tier |
| game-runtime tests | `node scripts/test-all.mjs --filter packages/nini-game-runtime` | **4 s** (123 cases / 6 files) | fast tier |
| client-db tests | `cargo test --locked --manifest-path packages/nini-client-db-rs/Cargo.toml` | **1:41** cold / seconds warm | the only check that crate has |
| web lint | `pnpm exec eslint apps/web packages/nini-sdk-ts` | **24 s** cold / **10 s** warm | the exact ci.yml ESLint step; `apps/web`'s own `npm test` has no ESLint in it |
| web build | `pnpm -C apps/web build` (`tsc --noEmit` + vite) | **12 s** | ci.yml "Build web console" |
| sdk build | `pnpm -C packages/nini-sdk-ts build` | **2 s** | ci.yml "Build SDK" |
| e2e coverage | `cd apps/web && node scripts/lib/e2e-suite.mjs --check-coverage` | **0.05 s** | fails when an `e2e-*.mjs` on disk is in no tier |
| desktop check | `cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml` | **2:24** cold / seconds warm | ci.yml `desktop` job |
| gate, web path touched (branch tier) | `scripts/gate.sh --fast` | **19 s** | coverage + build + ESLint |
| gate, web path touched (main tier) | `scripts/gate.sh --fast --escalate` | **4:16** (256 s) / **4:48** (288 s, second run under load) | the above **+** the 232 s suite |

Two things fall out of the numbers:

* **Warm caching buys nothing.** 13:45 hot vs 13:25 cold — the second run is
  *slower*, i.e. the difference is noise. `user 315 s` of `825 s` wall: **62 % of
  the suite is sleeping** (HTTP, subprocesses, `asyncio.sleep`), so no amount of
  `.pytest_cache` helps; only running tests in parallel would, and `pytest-xdist`
  is not a dev dependency (see "what this does not fix").
* **"Fast" is not uniformly fast.** 3 s when the push touches only docs/scripts,
  1:36 for `packages/nini-core`, 4:29 for `apps/nini-service` alone. That is the
  honest cost of a package-level gate, and it is the reason the full suite is
  still not in this path: for `nini-service` the package suite is already a
  third of the whole run.

The cold run's one failure is worth recording because it is the shape that
poisons gates: `apps/nini-service/tests/test_media_api.py::test_at_most_two_generators_run_at_once`
submits 3 jobs, sleeps 100 ms, and asserts exactly 2 are `running`. Under the
load above, only 1 had started. The same test passed in the hot run, and
`apps/nini-service` alone was green later (4:29). A load-sensitive test inside a
gate turns the gate into "just run it again" — see "what this does not fix".

## Why the whole suite is not in the push path

It was considered and rejected, on three grounds that are all about behaviour,
not about minutes:

1. **A 13-minute wait per push gets bypassed, and a bypassed gate is worse than
   none.** It manufactures confidence ("the hook is installed") while producing
   no check. `--no-verify` is one keystroke; a hook people learn to skip teaches
   people to skip hooks.
2. **Frequency.** `main` took 58 commits on 2026-12-14 alone (≈7/hour; `git log
   origin/main --since="2026-12-14 00:00" --oneline | wc -l`). 13:45 × every
   push is three hours a day of nothing but waiting, on the machine that is also
   running the other tasks. A gate that costs three hours a day is a gate that
   gets turned off.
3. **It sits in the wrong place.** The real risk is not "this commit is red" —
   CI answers that within minutes — it is "a red commit becomes `main` before
   anyone looks". That risk is at exactly one boundary: **push to `main`**.

So the split is:

* `pre-push` → `scripts/gate.sh --fast` — **affected members only** (from
  `git diff --name-only origin/main...HEAD`), plus `export_schema.py --check`,
  plus ruff check/format. Tens of seconds.
  Note that "ruff format" here covers ```python code blocks inside `docs/*.md`
  too: `docs/WALLCLOCK.md` reached `main` with one over-long line inside such a
  block (T1173) and turned the fast gate and CI's `style` job red while every
  `.py` file was formatted (T1187) — so editing a Markdown code block means
  running `uv run ruff format --check .`, not just the Python files you touched.
* push to `refs/heads/main` → additionally `scripts/gate.sh --covers <sha>`:
  the ~10 min whole-repo run must have passed on this commit **or an ancestor**,
  recorded in `~/.local/share/nini/last-full-green`. The wait happens *before*
  the push, never inside it, and it happens once per merge to `main` rather than
  once per commit.
* feature-branch pushes get the fast gate only. Forcing a full run on every WIP
  branch is how the hook dies.

## Members, two tiers, and paths nothing covers (T1166)

Until 2026-12-14 the fast gate's idea of a "package" was **`pyproject.toml`**:

```bash
for d in apps/* packages/*; do [ -f "$d/pyproject.toml" ] && echo "$d"; done
```

`apps/web` has no `pyproject.toml`, so it was not a member. A push that changed
`apps/web/scripts/lib/e2e-suite.mjs` — the tier classifier all 43 browser E2E
scripts share — printed:

```
gate:fast  changed files: 5
gate:fast  affected packages: none (no Python package file touched)
gate:fast  PASS in 1s
```

Eight members were invisible: `apps/web`, `apps/mobile`, `apps/desktop`,
`packages/nini-sdk-ts`, `packages/nini-client-data`, `packages/nini-creative`,
`packages/nini-game-runtime`, `packages/nini-client-db-rs`. Two of them had
already been the whole story of a red `main`: **T1118** and **T1164** changed
only `apps/web/scripts/**` and each turned CI's `web` job red (`no-regex-spaces`
— and `apps/web`'s `npm test` is `tsc` + node assertions, with no ESLint in it,
so the test signal was green while the lint signal was red). This gate said
`affected packages: none`, twice. "PASS in 1s" was not fast, it was nothing —
the same shape as `SKIP 5` reading like `PASS`.

What replaced it, in `scripts/gate.sh`:

1. **Discovery by three kinds, from disk.** `py` (`pyproject.toml`), `js`
   (`package.json`), `cargo` (`Cargo.toml`) — inside `apps/*` and `packages/*`.
   A new member is gated the day it appears.
2. **A step table per member and tier** (`member_checks_table`), each command
   copied from the `ci.yml` job that covers that member — never from memory.
   Two tiers, because the expensive half belongs at the same boundary
   `--covers` already uses:
   * `fast` — every push. For `apps/web`: browser-e2e `--check-coverage`
     (when `apps/web/scripts/**` changed), `pnpm -C apps/web build`, and the
     `pnpm exec eslint apps/web packages/nini-sdk-ts` scope. For `apps/mobile`
     and `packages/nini-client-data`: `tsc --noEmit`. For `packages/nini-sdk-ts`:
     build + its own suite (15 s). For `packages/nini-creative` and
     `packages/nini-game-runtime`: their suites (4 s each) — a suite under ~15 s
     is cheap enough to run on every push. For `apps/desktop` /
     `packages/nini-client-db-rs`: `cargo check` / `cargo test`.
   * `main` — `--escalate`, passed by the hook only for `refs/heads/main`. That
     adds the suites over ~60 s: `apps/web` 232 s, `nini-client-data` 74 s,
     `apps/mobile` 68 s, i.e. exactly ci.yml's `pnpm test` per member.
     `apps/desktop` declares `-` here on purpose: it has no `test` script, so
     `test-all --filter apps/desktop` would fail red for no reason.
   The `fast` tier is 17–22 s for an `apps/web` change; the `main` tier was
   **256–288 s (4:16–4:48)** measured end to end on this machine, of which
   232–263 s is the suite itself.
   A branch push prints the main-tier step it did **not** run, every time:
   `gate:fast  main-tier (NOT run for a branch push): apps/web: node scripts/test-all.mjs --filter apps/web`.
3. **Paths outside every member are classified, and "no rule" is exit 2.**
   Each changed path is `gated` (a real command: `node --check`, `bash -n`,
   a YAML/TOML parse, `uv lock --check`, or the JS/TS tooling consumers),
   `exempt` (declared with a printed reason — prose, `examples/`, `fixtures/`,
   `deploy/`, `packaging/`), or **ungated**, which prints the paths and exits 2:

   ```
   gate:fast  UNGATED: 1 changed path(s) have no check at all:
   gate:fast    weird-dir/blob.bin
   gate:fast  'nothing checked it' is not 'it passed' (T1166).
   ```

   That is the whole point: the old `affected: none → PASS` branch is gone, so
   a new top-level directory cannot arrive ungated and silent. It is escapable
   in the usual logged way (`NINI_GATE_SKIP=1`) — never by printing green.

### What the fast gate deliberately does not cover

Affected = the members whose files changed. It does **not** expand to reverse
dependencies, and that is not an oversight: `packages/nini-protocol` is a
dependency of every other package, so reverse-dep expansion *is* the whole repo
(10+ min), and reverse-dep testing is then a re-implementation of `--full` with
a worse name. The gap is real and it is named in the output of every fast run:

```
gate:fast  ── full gate: last green 3f9a1c2 at 2026-12-14T02:41:07Z by jerry (7 commit(s) behind HEAD)
gate:fast  ── the ~10 min whole-repo suite has NOT run for this push.
```

### The suite runs with git's own environment removed (T1193)

`git push` runs `pre-push` with the *pushing* repository exported in the
environment — measured 2026-12-14: `GIT_DIR=/Users/jerry/nini/.git/worktrees/nini-t761`,
`GIT_PREFIX=` (empty), plus `GIT_CONFIG_PARAMETERS` carrying the hook path.
Inherited by pytest, a test that builds its own repository under `tmp_path` (`git
init`, `git clone`, `git diff`) resolves against the pushing repository instead
of its own: five git tests in `apps/nini-service` failed ("this is not a git
repository" for a directory just created, `git clone … exit status 128`) and six
more errored — while the same `scripts/gate.sh --fast` from a terminal was
green. Every push touching that member was blocked for ~8 minutes.

So `scripts/gate.sh` unsets `GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_PREFIX GIT_CONFIG_PARAMETERS` **once, at
the top**, before any step runs; every subprocess inherits the clean environment
and the gate's own `git rev-parse` / `git diff` / `git merge-base` still find the
repository by discovery from the worktree root (verified for linked worktrees and
plain clones). The pytest step prints `inherited git env: 0`, and refuses to run
the suite if that number is ever non-zero — a red produced by the environment is
not a result. The tests were never skipped for this: the environment was wrong,
not the tests.

## Was the box busy, or is the code broken? (T1202)

On 2026-12-14 the push of `4bb4ed21` was blocked by the identical gate on the
identical commit three times: PASS at load ~40 (741 s), **FAILED** at load
111.76 on 8 cores (998 s, `node scripts/test-all.mjs --filter apps/web`), PASS
after the orphaned headless-Chrome processes were killed (386 s, load 14.35).
Nothing in the output or the ledger mentioned load, the failed step's output
was discarded, and the natural next step was `NINI_GATE_SKIP=1` — a machine
problem dressed up as a red commit.

So `--fast` now:

* writes **machine state** (`load=`, `ncpu=`, `mem=` swap %) into every
  `fast-pass` / `fast-flaky` / `fast-fail` ledger line;
* saves a failed step's **full** output to
  `~/.local/share/nini/gate-logs/fast-<ts>-<sha>/step-*.log` before anything
  else (the terminal still shows the last 30 lines);
* retries a failed step **at most once**, and **only** when the 1-minute load
  average is above `2 x ncpu` (16 on this 8-core machine; the incident was 111,
  a normal box is 7–14). A normal-load failure is never retried;
* never turns a retry pass into a green. First attempt red + retry green prints

  ```
  gate:fast  FLAKY (load 111.8): step 'node scripts/test-all.mjs --filter apps/web'
  gate:fast  failed in 998s, passed on retry in 163s — logged as flaky, not green
  ```

  ledgers `fast-flaky` (never `fast-pass`, so `--status` does not read it as
  gated) and **exits 1**. Two failures are `FAILED` / `fast-fail` as before, so
  a real red is never washed green by the retry. `scripts/gate.sh --selftest`
  pins all three paths with a stub `node` and `NINI_GATE_LOAD1` as the test
  seam.

**30-second triage when the gate goes red:** read `uptime` (or the `load=` field
on the latest ledger line for that sha) — if `load > 2 x ncpu`, the box is
busy: check `gate-logs/fast-<ts>-<sha>/`, kill the hogs, re-run for a clean
`fast-pass`; if `load <= 2 x ncpu`, it is a code red: read the saved log. A
`fast-flaky` line means exactly that: it failed once under load and passed on
retry, so it is not green — re-run on a quiet machine and do not force-push it
through.

## How do we know when it was skipped?

The hook cannot log its own skipping: `--no-verify` means git never runs it, and
a log line written by a process that did not run is exactly the fiction this gate
exists to prevent. So the witness is a comparison, kept outside the repo (a dirty
worktree must not be able to fake it):

| file | written by | content |
| --- | --- | --- |
| `~/.local/share/nini/push-gate.log` | every `--fast` / `--full` | ts, event (`fast-pass`/`fast-flaky`/`fast-fail`/`fast-ungated`/`full-pass`/`full-fail`/`gate-block`/`skip`), sha, branch, user, plus for `--fast`: `load=` (1-min load average), `ncpu=`, `mem=` (swap used %), `checks=` (total), `python_checks=3` (T1222), `tests=` (pytest passed count or `none`), `log=` on `fast-fail` (T1198) |
| `~/.local/share/nini/last-full-green` | `--full` on success | sha, ts, user, duration, pytest summary line, log path |
| `~/.local/share/nini/hook-skips.log` | `NINI_GATE_SKIP=1` (voluntary), `--status` (detected) | ts, branch, sha, user, reason |
| `~/.local/share/nini/gate-logs/*.log` | `--full` | full pytest output of every full run |
| `~/.local/share/nini/gate-logs/fast-<ts>-<sha>/step-*.log` | `--fast` on a failed step (T1202) | FULL output of the failed step, its single retry, and the retry pass/fail — not just the last 30 lines |

One command:

```bash
scripts/gate.sh --status            # origin/main
scripts/gate.sh --status <ref>      # any ref, e.g. a demo remote
```

It answers, in this order: are hooks installed at all; when did the whole suite
last pass and how many commits ago; was *this* HEAD gated; and **which commits on
the upstream ref have no gate record**. The last line is the skip detector: a
commit that reached `main` without a `fast-pass` record and outside any
`full-pass` ancestry was pushed around the gate. The first time `--status` sees
such a commit it appends a `detected:` line to `hook-skips.log`, so the trace
survives even if nobody reads the terminal.

Since T1189 a `fast-pass` record covers that commit **and its ancestors up to the
previously recorded tip**: the ledger records only the pushed tip, so a batch
push of 3 commits used to show the 2 intermediate commits as "NO gate record"
(a false alarm). Coverage is now `git merge-base --is-ancestor <recorded-sha>
<commit>` — exact or descendant. Old ledger lines (tip only, no new fields) are
handled by the same rule; `--no-verify` pushes are still reported (the selftest
keeps a real alarm case).

When the latest `fast-fail` recorded a `log=` path, `--status` prints it
(`last fast fail … full step output: <dir>`), so the full failed-step output is
reachable from the status report without hunting under `gate-logs/` (T1198).
A passing run never creates `gate-logs/`.

A fresh clone has no baseline: `--status` says `UNKNOWN — no --full baseline on
this machine yet` rather than calling 1200 historical commits "ungated".

### CI runs on `main` are not cancelled (T968)

A `cancelled` run is not a pass: in Dec 2026 six consecutive merges to `main`
each cancelled the previous commit's `ci.yml`, so no verdict existed for any of
them. `ci.yml` now sets `cancel-in-progress: ${{ github.event_name == 'pull_request' }}`
and gives non-PR runs their own concurrency group (GitHub replaces a *pending*
run in the same group even when `cancel-in-progress` is false), so main pushes
queue and run to completion while PR pushes still supersede each other.

Assert the latest completed `main` run is not `cancelled`:

```bash
scripts/check-ci-last-run.sh   # exit 1 if cancelled, 0 otherwise, 2 if unknown
```

### Refusing to lie

* `--fast` exits **2** when it could not run (no `uv` / `node` / `pnpm` /
  `cargo` while a step needs it), when a changed path has **no rule at all**
  (T1166), and when the tree is not a repo — distinct from **1** ("ran,
  failed"). "I could not check" never prints as "checked, fine".
* The hook fails closed: any non-zero gate status blocks the push.
* It never exits 0 to move the push along, and the full run is never backgrounded
  behind the push (that would be a gate that reports on code that already left).

## Install

```bash
scripts/gate.sh --install     # git config core.hooksPath .githooks
scripts/gate.sh --status      # confirms: hooks installed (core.hooksPath=.githooks)
```

**No install means no gate.** `core.hooksPath` is local config: it is not
committed and it is not cloned. A fresh `git clone` therefore has
`.githooks/pre-push` on disk (it is a tracked file) and **no hook**, so
`git push` runs nothing and nothing in the output says so. That is not a corner
case — it is what every new contributor and every CI checkout gets by default.

Since T1160 the state is stated out loud instead of inferred:

| where | when it is not installed |
| --- | --- |
| `scripts/gate.sh --status` | `hooks  NOT INSTALLED — …` plus a `fix:` line |
| `scripts/gate.sh --fast` | a four-line `gate: WARNING — the push gate is NOT INSTALLED` block on stderr, **every run** |
| `scripts/gate.sh --full` | the same block |

The warning deliberately does **not** change the exit code: running `--fast` by
hand before installing must still return a result. What it must not do is look
like a gate, which is the same failure as `SKIP` printing like `PASS`
(T1118/T1150).

Since T1188 "installed" also means **the hook is this gate**, not just "some
executable file named `pre-push` exists": `--status` / `--fast` / `--full`
compare the sha256 of `<hooks dir>/pre-push` with the tracked
`.githooks/pre-push`. A foreign or outdated executable hook (for example a
literal `exit 0` dropped into `.git/hooks/pre-push` by another tool) is now
reported as:

```
hooks stale — .githooks/pre-push changed since install
```

That is a notice, not a red: `--status` still exits 0 and `--fast` keeps its
0/1/2 meanings; a stale hook also keeps printing the NOT-INSTALLED WARNING on
every run, the same as no hook. `scripts/gate.sh --install` re-points
`core.hooksPath` at `.githooks` and repairs it. The every-run warning is itself
pinned by `scripts/gate.sh --selftest`, which runs `--fast` twice in a throwaway
clone and requires the WARNING in both runs (and checks that an `exit 0`
`pre-push` is reported stale rather than installed).

Since T1232 "we could not hash" is reported separately from "the hash
differs". With neither `shasum` (macOS) nor `sha256sum` (Linux) on `PATH`, the
hook is reported as:

```
hooks unverifiable — no sha256 tool (shasum or sha256sum) on PATH; cannot compare <hooks dir>/pre-push with .githooks/pre-push
```

It is still a notice (`--status` exits 0; `--fast` keeps its 0/1/2 meanings)
and `--fast` / `--full` print "the push gate hook could not be verified"
instead of "NOT INSTALLED". `--selftest` covers this with a restricted `PATH`
that hides both hash tools and asserts `unverifiable` (not `stale`) plus exit
0 for `--status` and `--fast`.

Scope: one `--install` per clone. `core.hooksPath` lives in `<common-dir>/config`,
and `git worktree` shares the repo config (and a relative `core.hooksPath`
resolves against the worktree root), so **every worktree of that clone is gated
by the same command** — measured 2026-12-14 in `/Users/jerry/nini` (main
worktree, a fresh `git worktree add`, and a feature worktree: all report
`.githooks`). A separate `git clone` needs its own `--install`.

### Long fast gates and the push connection (T1195)

A slow `--fast` (several minutes, e.g. a web member on `main`) sits *inside*
`git push`'s pre-push hook, while the SSH connection to the remote is already
open. If the server's idle timeout fires first, the push dies with SIGPIPE /
exit 141 *after* the gate passed — looking like "the gate broke the push".

`scripts/gate.sh --install` therefore sets a repo-local `core.sshCommand` with
`ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=8` (existing custom
`core.sshCommand` / `GIT_SSH_COMMAND` is left alone), and `.githooks/pre-push`
repairs it on every push if it is missing and exports `GIT_SSH_COMMAND` for the
push. The hook also checks, on a passing gate, whether the ssh child process is
still connected; only when it is gone does it print:

```
gate passed; the push connection is gone (SIGPIPE — git push will exit 141)
```

The message explicitly says this is **not a gate failure** — the gate passed and
the transport dropped. With a healthy connection nothing extra is printed.
`scripts/gate-selftest.sh` covers keepalive install, custom-value preservation,
and the hint vs no-hint paths.

### Shared git identity is refused (T1196)

`user.email` belongs in your global git config. A test or script that runs
`git config user.email …` writes `<common-dir>/config`, shared by every worktree
(and the 2026-12-14 incident that put a stranger's author on `main` was exactly
this). Two guards now exist:

* `.githooks/pre-commit` refuses a commit whose author email is not in the
  whitelist (default `xusai@presence.email`, override with
  `NINI_GATE_AUTHOR_WHITELIST`); it also refuses direct commits on `main` in the
  main worktree (T1194).
* `scripts/gate.sh --precheck` reports a non-whitelisted commit author and
  **returns 1** when `<common-dir>/config` contains any `user.*` entry (email or
  name). `scripts/gate-selftest.sh` pins both paths.

## The gate is itself gated (T1170/T1222)

`bash -n` only checks syntax. A gate change that flips an `exit 1` to `exit 0`
or drops a member still passes `bash -n`, so `--fast` used to be able to report
PASS on a broken gate. Two layers now exist:

* **Semantic self-test** — `scripts/gate-selftest.sh` (pure bash, no new
  dependency) runs `gate.sh --fast` in throwaway repos and asserts the key
  decisions: clean tree exit 0 with the 3 Python checks counted, web change
  affects `apps/web` (build + ESLint actually ran), Python member runs its
  pytest, unknown path exits 2 with `UNGATED`, T1198 failure log path, T1189
  batch/old-ledger/real-alarm cases, T1196 author + shared-config guards, and
  T1195 keepalive/SIGPIPE hint. `scripts/gate.sh --selftest` remains the
  in-script fixture test (T1160/T1188/T1202/T1232). When a gate/hook file
  changes, `--fast` runs `bash -n` and `bash scripts/gate-selftest.sh` as
  repo-level steps; once installed, editing `gate.sh` also runs
  `bash scripts/gate.sh --selftest`.
* **Static check** — CI's `style` job installs `shellcheck` and runs it on
  `scripts/gate.sh`, `scripts/gate-selftest.sh`, `.githooks/pre-push`,
  `.githooks/pre-commit` and `scripts/check-primary-checkout.sh`, plus
  `bash scripts/gate-selftest.sh`. The prior warnings in `gate.sh` were fixed
  in code (no suppressions added); baseline is exit 0.

`--fast`'s plan line now states the composition, and the ledger records the
numbers (T1222):

```
plan: 6 check(s) — 3 member step(s) + 0 repo step(s) + 3 python check(s)
```

The `3 python check(s)` are the repo-wide schema/ruff steps that always run;
`checks=` is the total, `python_checks=3` is recorded separately, and
`tests=` is the pytest passed count for a Python member (or `none`). Earlier
ledgers that lack these fields still parse.

## Conflict markers fail closed (T1068)

CI's Conflict markers step now runs `scripts/check_conflict_markers.py`
(`--selftest` then `.`). It matches git's column-0 markers (`<<<<<<< <ref>`,
`||||||| <base>`, `>>>>>>> <ref>`) and deliberately does **not** match a bare
`=======` (valid Markdown setext underline). The old `grep -v
conflict-marker-example` was a social constraint — anyone could append the
sentinel to a real conflict line. Now `conflict-marker-example` only exempts a
line that is under `docs/` **and** sits inside a **closed** ```diff fence; the
script prints exempted lines and its selftest proves fence-in green /
outside-fence red / unclosed-fence red / non-diff fence red / non-docs red /
bare `=======` green. Binary files (NUL) and cache dirs are skipped.

## Primary checkout self-check (T926)

`scripts/check-primary-checkout.sh` now defaults `BASELINE_REF` to **`main`**
(local `main` is the "latest" definition; `origin/main` gives a false green when
local `main` is ahead / unpushed; `BASELINE_REF` and `PRIMARY_CHECKOUT`
overrides remain). It is wired into the normal self-check entry point:

```bash
make check-primary-checkout   # runs the script
make audit                    # depends on check-primary-checkout, then token-in-URL audit
```

It is **not** a git hook (`.git/hooks` is shared by all worktrees — T868).
Validated in a throwaway repo: detached `HEAD~2` → `make check-primary-checkout`
exits non-zero with `[FAIL] 主 checkout detached 且落后 main 2 个提交`; back on
`main` → exit 0 `OK`. In this environment the real primary checkout
(`/Users/jerry/nini`) is currently detached and 200 commits behind `main`, so the
check fails there until that checkout is restored — that is the finding, not a
regression.

## Prettier: CI scope vs whole repo (T898)

CI has no whole-repo prettier gate: the `web` job runs `pnpm exec prettier --check
apps/web/scripts` only (scoped by T1119). The root `package.json` `lint` script
still runs `prettier --check .`, and `make lint` calls it. Measured on this
worktree (2026-12-15):

* `pnpm exec prettier --check apps/web/scripts` → **exit 0** (all matched files
  formatted; `first-paint.test.mjs` was formatted in this card);
* `pnpm exec prettier --check .` → **exit 2, 471 files** reported (mostly
  `apps/web/src`, `apps/mobile`, docs). Fixing them is a separate, pure-format
  change (per T880/T1119) and was **not** done here because it would touch
  product sources and pollute the gate/CI diff. Until that lands, local
  `make lint` stops at prettier while CI stays green.

## First-paint performance criterion (T1213)

`apps/web/scripts/first-paint.test.mjs` no longer uses the machine-calibrated
absolute p50 budget (`BASELINE_P50_MS 4.5 × 4 = 18ms`). It measures a small
(8×100) and a large (40×100) dataset in the same run and asserts
`large p50 / small p50 < 2.0`; the product cap `p50 < 50ms` and tail cap
`p95 < 300ms` stay. Evidence: normal ratio ≈ 0.72–1.03 under load 150–300;
`NINI_FIRST_PAINT_PUSHDOWN=0` (real regression) gives ratio 4.58 and p50
123ms; with `NINI_FIRST_PAINT_DATASET_DIVISOR=8` the absolute p50 falls to
11.8ms (old 18ms budget would be green) but the ratio is still 2.34 and fails.
The tail cap was not lowered to 100ms: 5 runs at load 200–300 gave p95
19–36ms, not enough margin for a noisy CI runner.

## What this does not fix

* **A fresh clone has no gate by default.** `core.hooksPath` is local config:
  it is neither committed nor cloned, so a `git clone` starts with
  `.githooks/pre-push` on disk (tracked, executable) and **no hook installed** —
  `git push` runs nothing and prints nothing. Only an explicit
  `scripts/gate.sh --install` (or `CONTRIBUTING.md`'s one-time setup) turns the
  gate on. Until then, the warning on `--fast` / `--full` and
  `hooks NOT INSTALLED` in `--status` are the only signals, and only if someone
  runs them (T1160/T1188).
* **`--status` always exits 0.** It is a report, not a gate: installed / not
  installed / stale / unverifiable / unknown upstream all return 0
  (T1188/T1232), so nothing in CI or a script can use its exit code as a hard
  constraint. `hooks stale` and `hooks unverifiable` are likewise printed
  notices, not failures. The only hard constraints remain the pre-push hook
  (once installed) and human reading of `CONTRIBUTING.md`.
* **`hooks stale` only says the resolved hook differs from `.githooks/pre-push`.**
  With `core.hooksPath=.githooks` the hook *is* the tracked file, so its sha256
  always equals the repo reference: editing `.githooks/pre-push` in a worktree
  or committing a change to it still reports `installed`, not `stale`. `stale`
  fires only when `<hooks dir>/pre-push` is a different file — a foreign
  executable dropped into `.git/hooks` (e.g. `exit 0`), an outdated or foreign
  copy behind an absolute `core.hooksPath`, or any copy whose sha256 differs
  from the repo's `.githooks/pre-push`. A non-executable `pre-push` is reported
  `NOT INSTALLED`, and a missing hash tool is `hooks unverifiable` (T1232);
  neither is `stale`.
* **Nothing installs the hook for you.** CI does not run `--install` (it does not
  need to: the `python` job runs the whole pytest suite and the `style` job runs
  ruff, so a pushed branch is checked *after* it left). What CI cannot do is stop
  a **direct push to `main`** — no `required` status check applies to one — so on
  a clone where nobody ran `--install`, `main` has no gate in front of it at all.
  A `pre-commit` hook would have the same per-clone install requirement, so it
  would not close this gap either. That is why `--install` is in
  `CONTRIBUTING.md`'s one-time setup and why `--status` / `--fast` / `--full`
  name the state out loud (T1160).
* **`export_schema.py --check` is still not a CI step.** `CONTRIBUTING.md` calls it
  "CI 模式", but `.github/workflows/ci.yml` never runs it (`grep export_schema
  .github/workflows/ci.yml` → nothing). The *equivalent assertion* does run there:
  `packages/nini-protocol/tests/test_models.py::test_committed_schema_files_are_in_sync`
  re-renders every schema and diffs it against `schema/` inside the `python`
  job's `uv run pytest -q` (checked 2026-12-14, T1160), so a stale schema still
  goes red in CI. What CI cannot do is fail *before* the push; for that the hook
  has to be installed on the machine doing the pushing.
* **12–14 minutes is the floor until the suite runs in parallel.** `pytest-xdist` is not
  in the `dev` dependency group, so the full run is serial; 62 % of it is sleeping,
  so `-n auto` is the one change with a large payoff (see T1134's card for the
  10-minute claim; this run was 13:45 under load).
* **Load-sensitive tests make the gate noisy.** The cold run above failed on a
  test that sleeps 100 ms and counts `running` jobs; it passed in the next two
  runs. A gate that goes red one run in N becomes "just push it again" — the same
  argument `ci.yml` makes for its `flaky` tier.
* **It is per-machine.** `core.hooksPath` cannot be committed, and the ledger
  lives in `$HOME`. Two worktrees on one machine share it (which is what you
  want); another machine starts at `UNKNOWN` until its first `--full`.
* **A `--full` pass on branch A covers ancestors of A only.** If `main` advances
  under you, `--covers` says NO and the run has to happen again on the merge
  result. That is the intended behaviour, and it is the one place where the gate
  costs real time.
* **`--covers` still only speaks for Python.** `--full` is `uv run pytest -q`;
  the JS/Rust members have no whole-repo equivalent, so "covers YES" says the
  pytest suite passed, not that the web suite did. The main tier of `--fast`
  (above) is what covers the JS side on a push to `main`; a `--covers` that
  claimed more than pytest would be a lie of exactly the kind this file is about.
* **A red browser E2E script is not in the push path at all.** `--check-coverage`
  (0.05 s) proves every `e2e-*.mjs` is *classified*; running tier `pr` is 2.3 min
  of headless Chrome and stays in CI. Root `eslint .` is also not run: it has 4
  pre-existing errors on HEAD (T1167), and the gate mirrors ci.yml's scope
  (`apps/web packages/nini-sdk-ts`) instead.
* **Root python/JS dependency files are only half-covered.** `uv.lock` /
  `pyproject.toml` get `uv lock --check` (fast tier); a dependency change can
  still break any package's suite, and the fast gate will not re-run them. On a
  push to `main` the `--covers` precondition still requires the whole pytest run
  on an ancestor — but nothing equivalent exists for the JS members outside the
  `main` tier of `--fast`.

## Commit messages and the arch audit log (T1179)

* **Multi-line commit messages always use `git commit -F <file>`, never `-m`.**
  In zsh a backtick inside a double-quoted `-m` is command substitution: T1173's
  first commit (`14ac8ac9`) had its message truncated and also created a stray
  file named `=`. The same message was then amended to `ed6c6a95` (which removed
  `=` and appended the audit row, so the tree also changed).
* **An amend leaves the old hash in `docs/arch-log/changes.jsonl`.** The row
  written by `version.sh` is a snapshot of the commit at the time; if the commit
  is later amended, fix **that one row** (hash → the real commit, summary → the
  real `git show -s --format=%B`) and never batch-rewrite history entries.
  T1276 corrected the T1173 row from `14ac8ac9` to `ed6c6a95`. A hash check by
  `git cat-file -e` alone is not enough: an amended commit can remain as a
  dangling object; reachability from a ref (`git branch -a --contains`, or
  `git merge-base --is-ancestor <hash> HEAD`) is the real test.

## Real-device coverage (T1152)

The browser E2E suite runs a **headless desktop Chromium**, driven over CDP.
It does not run a real phone, and **CDP touch is not real touch**:

| what CDP emulation gives | what it does **not** give (real-device coverage = 0) |
| --- | --- |
| `Emulation.setTouchEmulationEnabled{enabled:true}` flips `(hover: none)` / `(pointer: coarse)` so `@media (hover: none)` branches and the 44px hit-test geometry can be asserted (`e2e-touch-targets`, `e2e-drawer`) | A real finger: touch slop, `pointercancel`, palm rejection, multitouch/scroll chaining, gesture latency |
| `Emulation.setDeviceMetricsOverride{width:390,mobile:true}` gives a 390×844 viewport for the overflow checks (`e2e-settings-page`, `e2e-responsive`, `e2e-upload`) | The actual safe-area insets (T832's 34px notch is simulated), the soft keyboard / `visualViewport` resize, dynamic viewport units on a real browser UI |
| The mouse-hover legs use the `MOUSE_CAPABLE_FLAGS` launch pin (`(hover: hover)`) | Haptics, native long-press / context menu, iOS/Android WebView quirks, a real device's font/renderer stack |

So the suite covers **CSS modality queries and DOM geometry**; it does **not**
cover touch behaviour on a device. The `manual` tier in
`apps/web/scripts/lib/e2e-suite.mjs` is therefore **empty on purpose** — the
honest count is **0 real-device touch scripts**, and nothing in this repo runs
a real-device touch pass today. A future `manual` entry must name how often it
runs, who runs it and where the result is recorded (T1092's rule).

## E2E skip allowlist and assertion counts (T1150 / T1181 / T1182)

Two different green-looking holes, closed by two different mechanisms:

* **`SKIP_ALLOW` — a check that called `runner.skip()` (T1150).** A skip is a
  failure unless an entry names it, with reason + proof + unexpired review date.
  Since T1182 an entry is `{ script, assertion, reason, proof, review }`:
  `script` is an exact filename, `assertion` is the exact skip name (the part
  before `  — `), or a trailing `*` prefix of at least 12 characters. The old
  `match` substring field is rejected by `--check-coverage`; every matching
  entry is printed in the suite summary (visible is the constraint). Measured
  on `e2e-drawer.mjs`'s five skip names: `match: '390'` would have released 4
  assertions, `match: 'hover'` 4 (including the 1024 one), and `match: '0'`
  **all 5** (both `390` and `1024` contain `0`) — so yes, before T1182 one
  wide match could silently turn the allowlist into a blank check for that
  script. Now a single entry releases at most its exact assertion (or a long
  prefix), and every match is listed. The rule lives next to the list in `apps/web/scripts/lib/e2e-suite.mjs`:
  「白名单要当代码审。加一条前先问：这个 `match` 会不会放行不止一条？」
* **Assertion counts — a check that was deleted or made conditional (T1181).**
  Every `e2e-*.mjs` / `*.e2e.mjs` declares `const EXPECTED_CHECKS = N` and calls
  `runner.expect(EXPECTED_CHECKS)`; `runner.summary()` fails when the number of
  assertions that ran differs from N, and the suite spawns scripts with
  `NINI_E2E_EXPECT_CHECKS=1` so a missing declaration is a failure too. So
  `0 assertions skipped` in the suite summary only means "no `runner.skip()` ran
  and every script's declared count matched" — not "every check printed what it
  used to": a conditional `if` that still prints the expected number is a
  narrower gap, named in the suite header.

### Linux empirical check of the mouse-capability pin (T1182 concern ②)

macOS cannot reproduce Linux's default `(hover: none)`; the pin is
`MOUSE_CAPABLE_FLAGS` (`--blink-settings=primaryHoverType=2,...`). This was
measured for real in a Debian container (`nod-local-browser`: `/usr/bin/chromium`,
Node 24), repo mounted read-only, `/tmp/work` copy, CHROME_BIN wrapper adding
`--no-sandbox`:

* With the pin: `node apps/web/scripts/e2e-drawer.mjs` → `55 passed, 0 failed,
  0 skipped, 55 total`, exit 0.
* With `...MOUSE_CAPABLE_FLAGS,` removed from the copy and
  `e2e-suite.mjs --tier pr`: **exit 1** — `e2e-drawer.mjs` prints `SKIP 5`
  (390 hover/hover-only/focus + 1024 row action) and the suite reports
  `5 NOT allowlisted (T1150: a skip must fail)` / `SKIP NOT ALLOWLISTED`. The
  same run's 3 other failures (`e2e-first-frame` localStorage SecurityError,
  `e2e-sqlite-wasm` native binding, `e2e-touch-targets` wide hover:none) are
  container-environment artefacts, not part of the pin proof; the drawer leg is
  55/0/0 in the same image with the pin.

## Escape hatches

| how | logged where | who sees it |
| --- | --- | --- |
| `NINI_GATE_SKIP=1 git push` | `hook-skips.log` + `push-gate.log` (`skip`) | anyone running `--status` / reading the file |
| `git push --no-verify` | nowhere at push time; `--status` writes the `detected:` line | the next `--status`, or the coverage section of any full run on that ref |

## Token-in-URL audit (T1075)

`make audit` runs `scripts/scan_token_url.py`: `--selftest` (literal / urlencode /
template fixtures must all be caught) then `--strict` (contract §5: "zero" means
0 hits in the **生产** group, not `grep -rn "token="` being empty). Every hit is
classified 生产 / 测试 / 注释 / 非 URL; only production hits count, and known
deliberate/tracked ones are pinned in `KNOWN_PRODUCTION_HITS` with a reason so
any *new* production URL carrying the bearer fails the run.

It is **not wired into `scripts/gate.sh` or `.github/workflows/ci.yml`** yet:
T1075's boundary forbade touching `gate.sh` (T1202 was editing it in another
worktree). `make audit` is a manual command; wiring it into the `style` job is a
follow-up.
