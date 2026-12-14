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

* `pre-push` → `scripts/gate.sh --fast` — **affected packages only** (from
  `git diff --name-only origin/main...HEAD`), plus `export_schema.py --check`,
  plus ruff check/format. Tens of seconds.
* push to `refs/heads/main` → additionally `scripts/gate.sh --covers <sha>`:
  the ~10 min whole-repo run must have passed on this commit **or an ancestor**,
  recorded in `~/.local/share/nini/last-full-green`. The wait happens *before*
  the push, never inside it, and it happens once per merge to `main` rather than
  once per commit.
* feature-branch pushes get the fast gate only. Forcing a full run on every WIP
  branch is how the hook dies.

### What the fast gate deliberately does not cover

Affected = the packages whose files changed. It does **not** expand to reverse
dependencies, and that is not an oversight: `packages/nini-protocol` is a
dependency of every other package, so reverse-dep expansion *is* the whole repo
(10+ min), and reverse-dep testing is then a re-implementation of `--full` with
a worse name. The gap is real and it is named in the output of every fast run:

```
gate:fast  ── full gate: last green 3f9a1c2 at 2026-12-14T02:41:07Z by jerry (7 commit(s) behind HEAD)
gate:fast  ── the ~10 min whole-repo suite has NOT run for this push.
```

## How do we know when it was skipped?

The hook cannot log its own skipping: `--no-verify` means git never runs it, and
a log line written by a process that did not run is exactly the fiction this gate
exists to prevent. So the witness is a comparison, kept outside the repo (a dirty
worktree must not be able to fake it):

| file | written by | content |
| --- | --- | --- |
| `~/.local/share/nini/push-gate.log` | every `--fast` / `--full` | ts, event (`fast-pass`/`fast-fail`/`full-pass`/`full-fail`/`gate-block`/`skip`), sha, branch, user |
| `~/.local/share/nini/last-full-green` | `--full` on success | sha, ts, user, duration, pytest summary line, log path |
| `~/.local/share/nini/hook-skips.log` | `NINI_GATE_SKIP=1` (voluntary), `--status` (detected) | ts, branch, sha, user, reason |
| `~/.local/share/nini/gate-logs/*.log` | `--full` | full pytest output of every full run |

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

A fresh clone has no baseline: `--status` says `UNKNOWN — no --full baseline on
this machine yet` rather than calling 1200 historical commits "ungated".

### Refusing to lie

* `--fast` exits **2** when it could not run (no `uv`, no `scripts/gate.sh`) —
  distinct from **1** ("ran, failed"). "I could not check" never prints as
  "checked, fine".
* The hook fails closed: any non-zero gate status blocks the push.
* It never exits 0 to move the push along, and the full run is never backgrounded
  behind the push (that would be a gate that reports on code that already left).

## Install

```bash
scripts/gate.sh --install     # git config core.hooksPath .githooks
scripts/gate.sh --status      # confirms: hooks installed (core.hooksPath=.githooks)
```

`core.hooksPath` is local config and cannot be committed, so a fresh clone has
no hook until this runs; `--status` prints `NOT INSTALLED` loudly for that reason.
`git worktree` shares the repo config, and a relative `core.hooksPath` resolves
against the worktree root, so every worktree uses its own `.githooks/`.

## What this does not fix

* **`export_schema.py --check` is still not a CI step.** `CONTRIBUTING.md` calls it
  "CI 模式", but `.github/workflows/ci.yml` never runs it (`grep export_schema
  .github/workflows/ci.yml` → nothing). Until it lands there, this hook is the only
  automated enforcement of T1109's lesson, and a hook is only installed on a
  machine where someone ran `--install`.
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

## Escape hatches

| how | logged where | who sees it |
| --- | --- | --- |
| `NINI_GATE_SKIP=1 git push` | `hook-skips.log` + `push-gate.log` (`skip`) | anyone running `--status` / reading the file |
| `git push --no-verify` | nowhere at push time; `--status` writes the `detected:` line | the next `--status`, or the coverage section of any full run on that ref |
