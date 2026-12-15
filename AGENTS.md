# AGENTS.md

Instructions for coding agents working in this repository. Human contributors:
the same rules are in `CONTRIBUTING.md`; the push gate is explained in
`docs/DEV-GATE.md`.

## Before you push

The push gate is one command, and it is the only thing standing between a red
tree and `main` (we push directly to `main`; a `required` status check does not
apply to a direct push, so CI cannot be the gate).

```bash
scripts/gate.sh --install     # once per clone: core.hooksPath=.githooks
git push                      # pre-push runs scripts/gate.sh --fast (3 s - 4:30, member-dependent)
scripts/gate.sh --full        # the ~13:45 whole-repo suite — run before pushing to main
scripts/gate.sh --status      # what has actually been gated, and what has not
```

* **`--install` is the only thing that installs the gate, and it is per clone.**
  `core.hooksPath` is local config — a fresh clone has `.githooks/pre-push` on
  disk and no hook, so `git push` runs nothing and says nothing. `--fast`,
  `--full` and `--status` now print `NOT INSTALLED` in that case (T1160). If you
  see that line you are **not** gated, whatever a green run looks like. One
  `--install` covers every worktree of that clone (shared `.git/config`); a
  separate clone needs its own.
* **Never** `git push --no-verify` to skip the fast gate as a convenience. If you
  must skip, use `NINI_GATE_SKIP=1 git push` — it is recorded in
  `~/.local/share/nini/hook-skips.log` like `--no-verify` will be by `--status`.
* The fast gate is member-level, and a member is any `apps/*` / `packages/*` with
  a `pyproject.toml`, `package.json` or `Cargo.toml` — Python, TS and Rust alike
  (T1166: it used to be Python-only, so every `apps/web/**` push printed
  `affected packages: none` and passed in 1 s). A push to `refs/heads/main` also
  runs each affected member's own suite (`--escalate`); a branch push prints the
  suite it did not run.
* **A changed path the gate has no rule for is exit 2, not PASS.** If you add a
  top-level directory or file that no member owns, either give it a real check or
  record an exemption with a reason in `scripts/gate.sh`. "Nothing checked it"
  must not look like "it passed".
* The fast gate is member-level. `packages/nini-protocol` changes are depended
  on by nearly every other package, so the fast gate runs the protocol suite and
  `export_schema.py --check`, **not** the dependents' suites. The whole-repo run
  is what covers those; that is why `--full` exists and why it is not optional
  before merging to main.
* If `scripts/gate.sh --status` prints commits with no gate record, someone
  pushed past the gate. Say so; do not quietly re-run the gate to make the line
  disappear.
* **The fast gate does not expand to reverse dependencies (T1163).** Affected =
  members whose own files changed. `packages/nini-protocol` is depended on by
  every package, so reverse-dep expansion is the whole repo; that is what
  `--full` is for. A `--fast` pass that only touched `packages/nini-core` says
  nothing about `apps/nini-service` — run the dependents' suites (or `--full`)
  before merging to main. The exact gap is spelled out in `docs/DEV-GATE.md`
  under "What the fast gate deliberately does not cover".
* **Package right is not step right.** A package's gate is a *set* of steps
  (test / lint / typecheck / schema), and the set is defined by the job in
  `.github/workflows/ci.yml` — copy it from there, never from memory. For
  `apps/web` that is `pnpm test` **+** `pnpm exec eslint apps/web
  packages/nini-sdk-ts` **+** `pnpm -C apps/web build`, plus
  `e2e-suite.mjs --tier pr` when `apps/web/scripts/**` changes. `apps/web`'s
  `npm test` contains no ESLint at all, so "npm test is green" is not a lint
  result: T1118 landed a `no-regex-spaces` error on `main` that way, `npm test`
  was 1298 pass / 0 fail, and the `web` job went red (T1164). Those per-member
  steps now live in `member_checks_table` in `scripts/gate.sh` — add a line
  there rather than running them by hand.
* **`docs/*.md` code blocks are in `ruff format`'s scope.** ruff 0.17 formats
  fenced `python` blocks inside Markdown, so editing one means
  `uv run ruff format --check .` — not just the `.py` files you touched. T1173
  landed exactly that red on `main` (`docs/WALLCLOCK.md`, T1187) and only the
  push gate / CI `style` caught it.

## main is merge-only (T1194)

A direct `git commit` on `main` **in the main worktree** is refused by
`.githooks/pre-commit` (installed by `scripts/gate.sh --install` alongside
`pre-push`). Merge commits are allowed, and every linked worktree / `fix/*`
branch commits normally — executors commit there, never in the main worktree.
The 2026-12-14 incident was a test commit (`first`, `a.txt`, author
`t@example.com`) that looked like a normal commit and would have been pushed:
nothing checked it, because `a.txt` belongs to no member and `--covers` only
looks at ancestors. Test git hooks/commits in `mktemp -d`, never this repo.

Executable commands — nothing may sit on a branch that is not merged, and no
stranger author may sit on `main`:

```bash
git branch -vv && git worktree list
git rev-list --count main..<branch>              # 0 = merged, >0 = still outside main
git log --format='%an <%ae> %s' origin/main..main  # every commit about to be pushed
scripts/gate.sh --precheck                       # same list, non-whitelisted authors highlighted (exit 1)
```

## Schema changes

Changing a model in `packages/nini-protocol` usually changes **more than one**
generated file (`*_data.json` files are downstream envelopes) and the sync test
reports only the first stale one. Always run:

```bash
uv run python packages/nini-protocol/scripts/export_schema.py
git diff --name-only   # look at every generated file, not just the reported one
```

## Tests

```bash
uv run pytest -q                                  # whole repo, ~10 min (measured)
uv run pytest packages/nini-core                  # one package
pnpm -r --if-present run test                     # web / mobile / TS SDK
```

* **`apps/nini-service` full pytest is serial-only (T1186).** Two concurrent
  service suites can hang each other for ~52 minutes at 0 % CPU (T895);
  `apps/nini-service/tests/conftest.py` now enforces a machine-wide non-blocking
  `flock` (`~/.local/share/nini/service-pytest.lock`) and a second run exits 3
  immediately with the holder's pid/command. Do not work around the lock.
* **Duration baseline (T1162).** Service suite measured ~186–210 s (`1517`
  tests at T1261) and whole-repo ~10 min; the slowest service tests are watch /
  PTY / approval-timeout waits, not compute. Use
  `uv run pytest -q <path> --durations=30` when investigating a slow member;
  xdist is not installed (serial is intentional, see above). Minimise fixed
  `sleep`-then-assert windows (see `docs/WALLCLOCK.md`).

### Window-class defect proof (`< 10 ms` windows, T1159)

Some races only exist for a few milliseconds (for example the turn-closing tail
in `409 session_busy`: `is_running` is true while `running_info()["turn_id"]` is
already `None`). For such a defect a **"delete the gate and it must turn red on
this box"** counter-proof is not required and must not be claimed if the box
cannot hit the window:

* acceptable evidence = **≥ 1/N stable reproduction + a 0/N control group**
  (same script/path with the fix or with the pre-wait `free()` gate), **plus**
  both the mechanism (which millisecond window, which two signals in which
  order) and a measured timing comparison (CI `running_ms` vs local window);
* the reproduction script and control-group command must be recorded in the
  report; "0/1800 vs 6/1800" is the documented shape;
* ordinary (non-window) defects still require the normal red → green proof.
