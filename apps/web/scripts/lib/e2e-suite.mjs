#!/usr/bin/env node
/**
 * The one entry point that runs the console's browser E2E scripts (T1092).
 *
 * Why this file exists
 * --------------------
 * `apps/web/scripts/` holds 43 browser E2E scripts (`e2e-*.mjs` +
 * `narrow-*.e2e.mjs`). Until T1092 **none** of them ran in CI: `.github/
 * workflows/ci.yml` only ran `scripts/e2e_three_ends.py`, and `apps/web`'s
 * `test` script is a chain of `*.test.mjs` with no browser script in it. The
 * cards that leaned on them (T762 / T1045 / T1053 / T1056 / T1078 …) were
 * therefore only ever proven by a human running them by hand, on the day they
 * were written — and they rotted exactly as expected: on 03c13fed, 15 of the 43
 * were red (`e2e-upload` itself had been red since T1056, see the table below).
 * T1099 triaged that 15: 10 were assertion drift (now `pr`), 1 was a flaky mock
 * (`flaky`), and 4 are confirmed product bugs (`red`, one card each).
 *
 * Same failure shape as T976 ("green because it never ran"), so the same fix
 * shape: a declared list, a hard failure when the list and the disk disagree,
 * and one command that CI and a human both call.
 *
 * The tiering rule (this is the answer to "why doesn't CI run X?")
 * --------------------------------------------------------------
 * A script earns the cheapest tier it can pay for. Concretely:
 *
 *   pr      green on main, no `uv`/.venv, no real daemon/relay, no vite dev
 *           server, ≤ 35 s here. Runs on every pull request. Cost is bounded by
 *           the sum of the measured times below (≈ 4 min on an M-series Mac;
 *           the job's timeout is 20 min, ~2× headroom for a slower runner).
 *   main    green on main but it starts a real `nini-service` / `nini-relay`
 *           (`uv sync` + `.venv`), a vite **dev** server, or is simply > 35 s.
 *           Runs on main pushes and `workflow_dispatch` only, so a PR does not
 *           pay for the slow half.
 *   manual  needs something a GitHub runner cannot have (a desktop shell, a
 *           real device, a second machine). Empty today: every script below
 *           drives headless Chrome against a fake or a loopback service, so
 *           "cannot run in CI" would be a lie for all 43. The tier stays
 *           declared so that the next such script has somewhere honest to go —
 *           and it must then also name its替代监控 in the note.
 *
 *           **CDP touch is NOT real touch (T1152).** `e2e-touch-targets`,
 *           `e2e-drawer` and the narrow legs of `e2e-upload` flip touch with
 *           CDP (`Emulation.setTouchEmulationEnabled` + `mobile:true`); that
 *           flips `(hover: none)` / `(pointer: coarse)` and the 44px hit-test
 *           geometry, but it is a headless desktop Chromium. It cannot cover a
 *           real finger (pointercancel / touch slop / palm rejection), haptics,
 *           the soft keyboard / visualViewport resize, real safe-area insets,
 *           iOS/Android WebView quirks, or the actual device's rendering. So
 *           the honest answer to "how much of touch behaviour is covered?" is:
 *           **CSS modality + DOM geometry only; real-device touch coverage is
 *           0** — the `manual` tier is empty, and `docs/DEV-GATE.md`
 *           (`## Real-device coverage (T1152)`) records the same statement.
 *   flaky   green most of the time, red often enough to poison a gate (measured
 *           rate + the assertion that flips are in the note). NOT in CI: a job
 *           that goes red 1 run in 9 teaches people to re-run it, and after that
 *           it is not a gate any more. Stabilising the script moves it to `pr`.
 *   red     a **confirmed product bug**, not assertion drift, measured at
 *           6c641f89 by T1099. NOT run by CI: a permanently red job is noise,
 *           and noise is how the whole suite got ignored in the first place.
 *           Each entry names its card; fixing the product (not the assertion)
 *           is what moves the line into `pr` (or `main`).
 *
 * Adding a script? `--check-coverage` (run by CI before the tests) fails while
 * any `e2e-*.mjs` / `*.e2e.mjs` in the directory is in none of these lists, so
 * "new script, never runs anywhere" cannot happen again silently.
 *
 * Deliberately not done here: no parallelism (each script starts its own Chrome
 * and a fake service on a free port; two at once on a 2-core runner is how you
 * buy flakiness), no retries (a retry hides exactly the flake we want named),
 * no per-script `NINI_E2E_ALLOW_HIGH_SWAP` or other escape hatches — CI has
 * enough memory, and that switch is a local-machine workaround.
 *
 * Mouse-only legs (T1118): a script that asserts pointer behaviour needs a
 * browser that reports `(hover: hover)`. Headless Chromium on Linux reports
 * `(hover: none)` and CDP cannot emulate it (`Emulation.setEmulatedMedia` is a
 * measured no-op for hover/pointer on 156), so `startChrome` launches with
 * `MOUSE_CAPABLE_FLAGS` — a fine, hover-capable device — and touch emulation
 * still flips the phone legs back to `(hover: none)`. Before that pin, the five
 * mouse-hover assertions in `e2e-drawer` ran **zero** times on CI while every
 * job was green. The per-script `SKIP` count printed below is the tripwire: a
 * platform that loses the pin shows `SKIP 5  e2e-drawer.mjs`, not a green PASS.
 *
 * A skip is a failure now (T1150)
 * -------------------------------
 * Printing `SKIP 5` fixed the *visibility*, not the *gate*: a lost pin still
 * exited 0, and T1118 said so — `--blink-settings` is a Blink-internal switch
 * with no compatibility promise, so a Chromium bump could silently stop granting
 * `(hover: hover)` while every job stayed green. So since T1150 a `runner.skip()`
 * fails the run unless it is *named* in `SKIP_ALLOW`: with a reason, a proof, and
 * a review date after which the entry is stale and fails until re-justified
 * (T1053's proof-per-entry rule). The allowlist is empty today on purpose — on
 * both macOS and Linux CI the launch pin works, so every skip in the tree is a
 * harness regression, not a platform gap, and it should be red.
 *
 * Boundary (important): `SKIP_ALLOW` catches a check that *called*
 * `runner.skip()`. It does **not** catch a check that was deleted or made
 * conditional — a script that prints 12 assertions instead of 13 is green.
 * T1181 closes that side: every script declares `const EXPECTED_CHECKS = N`
 * and calls `runner.expect(EXPECTED_CHECKS)`; this suite spawns scripts with
 * `NINI_E2E_EXPECT_CHECKS=1`, so `summary()` also fails when a script has no
 * declaration or the number of assertions that ran differs from N. The
 * `0 assertions skipped` line therefore means "no `runner.skip()` ran and every
 * script's declared assertion count matched" — not "nothing was skipped" in a
 * broader sense (conditional `if` around a check is caught only by the count).
 * T890 additionally turned `e2e-touch-targets.mjs`'s `hoverNone` probe from
 * log-only into an assertion (narrow true / wide false).
 *
 * Usage
 *   node apps/web/scripts/lib/e2e-suite.mjs --tier pr
 *   node apps/web/scripts/lib/e2e-suite.mjs --tier main --only e2e-upload.mjs
 *   node apps/web/scripts/lib/e2e-suite.mjs --check-coverage
 *   node apps/web/scripts/lib/e2e-suite.mjs --list
 *   node apps/web/scripts/lib/e2e-suite.mjs --tier pr --build --log-dir /tmp/e2e
 *
 * Exit code 0 only when every script in the tier passed **or** its skips are all
 * named in `SKIP_ALLOW` and none is stale (T1150), and, for
 * `--check-coverage`, when the lists and the disk agree).
 *
 * The gate for a change under `apps/web/scripts/**` is three steps, not one
 * --------------------------------------------------------------------------
 *   cd apps/web && npm test                    (tsc --noEmit + scripts/*.test.mjs)
 *   cd apps/web && npx eslint scripts          (CI spells it from the repo root:
 *                                               pnpm exec eslint apps/web packages/nini-sdk-ts)
 *   node scripts/lib/e2e-suite.mjs --tier pr   (when the run path itself changed)
 *
 * `npm test` does **not** run ESLint. That is not pedantry: T1118 wrote a
 * literal double space into a regex in this file, `npm test` was 1298 pass /
 * 0 fail, and the `web` CI job went red anyway on `no-regex-spaces` (T1164) —
 * the step the local gate never ran. A gate's steps are not implied by its
 * name: copy them from the `web` job in `.github/workflows/ci.yml`, and treat
 * `npx eslint scripts` = 0 as part of "the tests pass", not as an extra.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveSkip, skipAllowed, validateSkipAllow } from './skip-allow.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..', '..');
const REPO_ROOT = path.resolve(WEB_DIR, '..', '..');
const SCRIPTS_DIR = path.join(WEB_DIR, 'scripts');
const DIST = path.join(WEB_DIR, 'dist');

/**
 * pr — every pull request. The rule is mechanical, not curated: green on main,
 * no `uv`/`.venv`, no real daemon/relay, no vite dev server, ≤ 35 s (measured on
 * an M-series Mac, worst of 3 runs; see the report). Sum ≈ 2.4 min.
 *
 * The four scripts the 2026-12 cards lean on are here on purpose:
 * `e2e-settings-page` (T762/T1045 — the 390 settings page that must not scroll
 * sideways by one pixel), `e2e-responsive` (T1053 — the allowlist's proof),
 * `e2e-image-blob-lifecycle` (T1078 — createObjectURL/revoke counts),
 * `e2e-upload` (T1056/T1078).
 */
const PR = [
  'e2e-upload.mjs', // same-origin fake /api/uploads; 3.8s
  'e2e-image-blob-lifecycle.mjs', // blob: create/revoke counters; 2.9s
  'e2e-image-error.mjs', // text-only model → actionable banner; 2.0s
  'e2e-permission-scope.mjs', // §23 approval scopes, fake service; 1.8s
  'e2e-policy-summary.mjs', // policy rows fold per (turn, tool); 1.6s
  'e2e-session-busy.mjs', // 409 session_busy + stale-409 recovery; 1.7s
  'e2e-queue.mjs', // §28 prompt queue, fake service; 6.6s
  'e2e-federated-registry.mjs', // R-2 registry, four loopback stubs + CORS; 3.2s
  'e2e-federated-search.mjs', // multi-host search, same-origin stubs; 5.8s
  // T1047 — was FLAKY (T1099): the same session id on two hosts needs the
  // target host's updated_at newer than the cached local row; the stub now
  // advances `daemonB.rev` before switching (3/3 green after the fix).
  'e2e-federated-open.mjs', // T686 + T731 federated open/switch; ~12s
  'e2e-insights.mjs', // context-cache dashboard incl. 500/empty/capability; 4.7s
  'e2e-reasoning-pane.mjs', // reasoning block height/scroll geometry; 5.4s
  'e2e-rename.mjs', // §35 rename incl. 422/500 rollback; 5.9s
  'e2e-remote-entry.mjs', // desktop host/client entry, injected shell; 3.4s
  'e2e-composer.mjs', // composer states + reduced motion; 5.7s
  'e2e-first-frame.mjs', // 0 skeleton frames, real IndexedDB; 9.3s
  'e2e-git-fab-narrow.mjs', // git probe → floating button, narrow shell; 6.9s
  'e2e-sqlite-wasm.mjs', // OPFS + SQLite WASM smoke (own vite build); 3.2s
  'e2e-touch-targets.mjs', // 44×44 hit areas do not overlap (T832); 12.1s
  'e2e-responsive.mjs', // T1053 breakpoints + allowlist proof; 13.3s
  'e2e-settings-page.mjs', // T762/T1045 settings IA + 390 no sideways scroll; 7.3s
  'e2e-restart.mjs', // 202/409/`last_error` restart card, fake daemon; 6.2s
  'e2e-running-motion.mjs', // computed breathing animation; 2.7s
  'narrow-session-footer.e2e.mjs', // T708 footer hidden ≤900px; 6.0s
  'narrow-shell.e2e.mjs', // T661 two-screen narrow shell; 6.3s
  // T1099 triage — these ten were red on 03c13fed and are now green on main
  // (both macOS and the Ubuntu Node 22 runner). See
  // `~/aitest/reports/20261214-t1099-e2e-red-triage.md`.
  'e2e-context-bar.mjs', // T818 context chips (project/agent/model); 4s
  'e2e-drawer.mjs', // sidebar drawer geometry incl. footer; 8s (5 mouse-hover assertions included — see MOUSE_CAPABLE_FLAGS)
  'e2e-composer-commands.mjs', // slash menu now 13 (/consolelog); 5s
  'e2e-composer-safe-area.mjs', // gapAboveDock / dock==tabs / 34px inset; 4s
  'e2e-lang.mjs', // language switch lives in 设置 → 外观; 6s
  'e2e-direct-web.mjs', // direct + mock handshake, context-bar model switch; 4s
  // T1277 (T1114 / T1115) — were `red`, fixed in the product:
  'e2e-skills-menu.mjs', // @ panel incl. IME commit re-evaluates the trigger; 6s
  'e2e-theme.mjs', // theme menu UI entry + 390 menu stays in the viewport; 6s
  // T1345 — `/` is the landing page and the console is mounted at `/console`
  // (BrowserRouter basename); direct deep links + in-app nav stay under /console.
  'e2e-console-base.mjs', // landing + /console basename routing; 4s
  // T1269 (T1116) — was `red`: foreground resume now refreshes exactly 2 panels
  // (the resume handshake no longer triggers a second pair of reads); 6s.
  'e2e-request-hygiene.mjs',
];

/**
 * main — green, but it pays a bill a PR should not: `uv sync`/`.venv` (real
 * `nini-service`), or a vite **dev** server (`window.__nini` / `window.__nini.
 * store` only exist under `import.meta.env.DEV`, so `dist` cannot serve them).
 */
const MAIN = [
  'e2e-permission-scope-real.mjs', // real nini_service + real bash tool (venv); 2.3s
  'e2e-head-turn-status.mjs', // vite dev (window.__nini.store); 3.8s
  'e2e-local-state.mjs', // vite dev + fake local-read provider; 5.9s
  // T1099 — green, but the bill a PR should not pay: `.venv`/`uv` or > 35 s.
  'e2e-real-service.mjs', // real nini_service (uv + .venv); ~40s
  'e2e-scroll.mjs', // real nini_service, 665 messages (uv + .venv); ~30s
  'e2e-relay-web.mjs', // spawns `uv run nini-relay` (relay leg); ~35s
  'e2e-stream-stability.mjs', // fake service, but a 54 s soak; 54s
  // T1269 (T1113) — was `red`: the echo demo keeps ModelPicker (the only
  // ProviderDialog entry), so provider setup is reachable; real nini_service.
  'e2e-provider-setup.mjs',
];

/**
 * manual — nothing today (see the header), and that is a coverage statement:
 * the touch legs run through CDP emulation, so **real-device touch coverage is
 * 0** (T1152 — CDP 触控 ≠ 真机触控; `docs/DEV-GATE.md` records the full list).
 * Kept declared so the next script that needs a real desktop/device has a home;
 * an entry here MUST name its 替代监控 in the comment.
 */
const MANUAL = [];

/**
 * red — confirmed product bugs at 6c641f89 (T1099 triage), excluded from CI
 * until the **product** is fixed. `--list` prints the reason; the report
 * (`~/aitest/reports/20261214-t1099-e2e-red-triage.md`) has the reproduction and
 * the card id. Not a junkyard: each line is a real defect, not a drifted
 * assertion — do not "fix" one by loosening it.
 */
const FLAKY = {
  'e2e-pin.mjs':
    '1 red in 9 local runs (2 of the runs were green 5/5 in a row): ' +
    '『390 置顶失败回滚并提示（无置顶组、8 条不变）』 saw rolledBack=true but the ' +
    'toast said 已取消置顶「#3 Web 会话」 — the fake service 500 lands after the ' +
    'optimistic unpin toast, so the script races its own mock. §32 itself has ' +
    'unit coverage (session-pin.test.mjs); stabilise the mock ordering first.',
};

// Empty since T1269 fixed the last two confirmed product bugs (`e2e-provider-setup`
// → T1113, `e2e-request-hygiene` → T1116); both now run in a tier.
const RED = {};

/**
 * skip — the only skipped assertions allowed to stay green (T1150 / T1182).
 *
 * A `runner.skip()` is a check that did not run (lib/e2e-harness.mjs). T1118
 * made the count *visible*; this list makes it a *failure*. A skip not matched
 * here — or matched only by stale entries — exits non-zero.
 *
 * **白名单要当代码审。加一条前先问：这个 `match` 会不会放行不止一条？**
 * T1150's `match` was a substring (`name.includes(match)`), so `'390'` would
 * release a whole batch. T1182 removed it: every entry names an exact `script`
 * and an exact `assertion` (trailing `*` = prefix, ≥12 chars), and every
 * matching entry is printed in the summary (visible is the constraint).
 *
 * Each entry MUST carry:
 *   script     exact script filename (e.g. 'e2e-drawer.mjs')
 *   assertion  exact SKIP name (the part before `  —`); trailing `*` = prefix
 *   reason     why this assertion genuinely cannot run on the CI platform
 *   proof      the measurement that shows it (a report path, a probe, a Chromium
 *              bug id) — not "it's flaky"
 *   review     YYYY-MM-DD; once passed the entry is stale and fails the run until
 *              someone re-justifies it (T1053: every allowlist item carries proof)
 *
 * Empty today, on purpose. On macOS and on the Linux CI runner the launch pin
 * (`MOUSE_CAPABLE_FLAGS`) makes `(hover: hover)` true, so `e2e-drawer` skips
 * **0**. A `SKIP 5` there is the pin breaking, not the platform, and must be red
 * (that is this card's whole point). Add an entry only when a skip is a real,
 * unavoidable platform gap — and give it a review date you will actually honour.
 *
 * Shape:
 *   [
 *     {
 *       script: 'e2e-example.mjs',
 *       assertion: 'some assertion name',
 *       reason: '…',
 *       proof: '…',
 *       review: '2027-03-01',
 *     },
 *   ]
 */
const SKIP_ALLOW = [];

const TIERS = { pr: PR, main: MAIN, manual: MANUAL };
const ALL = [...new Set([...PR, ...MAIN, ...MANUAL, ...Object.keys(FLAKY), ...Object.keys(RED)])];

/** The assertion name inside a `SKIP  <name>  — <reason>` line. */
function skipName(line) {
  // `{2}`, not two literal spaces: `no-regex-spaces` fails the ESLint step of
  // the `web` CI job on a literal double space (T1164), and that step is not in
  // `npm test` — a two-space regex here is green locally, red in CI.
  const body = line.replace(/^SKIP {2}/, '');
  const sep = body.indexOf('  — ');
  return sep === -1 ? body : body.slice(0, sep);
}

/** Local YYYY-MM-DD, so `review` dates compare as plain strings. */
function todayISO() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Resolve a skipped assertion to **all** matching allowlist entries (T1182:
 * exact script + exact/prefix assertion; every match is listed in the summary).
 */
function skipMatches(script, name) {
  return resolveSkip(SKIP_ALLOW, script, name);
}

function usage(code = 0) {
  const text = [
    'e2e-suite — run the console’s browser E2E scripts',
    '',
    '  --tier pr|main|manual   run one tier (default: pr)',
    '  --only <name>           run a single script (repeatable; ignores tiers)',
    '  --check-coverage        fail if a script on disk is in no list',
    '  --list                  print the tiers and the red list',
    '  --build                 run `pnpm -C apps/web build` before the scripts',
    '  --log-dir <dir>         write one log per script (CI uploads this)',
    '  --timeout-ms <n>        per-script timeout (default 180000)',
  ].join('\n');
  process.stdout.write(`${text}\n`);
  process.exit(code);
}

const argv = process.argv.slice(2);
const opt = {
  tier: 'pr',
  only: [],
  check: false,
  list: false,
  build: false,
  logDir: '',
  // Longest script in any tier is ~60 s (e2e-stream-stability, which is
  // excluded); 3× is enough headroom. A script that throws *after* it started
  // listening keeps its event loop alive and would otherwise hang forever —
  // `e2e-upload.mjs` does exactly that when the memory guard refuses to launch
  // Chrome, so the timeout is the thing that turns that into a red.
  timeout: 180000,
};
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--tier') opt.tier = argv[++i];
  else if (arg === '--only') opt.only.push(argv[++i]);
  else if (arg === '--check-coverage') opt.check = true;
  else if (arg === '--list') opt.list = true;
  else if (arg === '--build') opt.build = true;
  else if (arg === '--log-dir') opt.logDir = argv[++i];
  else if (arg === '--timeout-ms') opt.timeout = Number(argv[++i]);
  else if (arg === '--help' || arg === '-h') usage(0);
  else usage(2);
}

/** Every browser E2E script the directory holds. */
function onDisk() {
  return readdirSync(SCRIPTS_DIR)
    .filter((name) => /^e2e-.*\.mjs$/.test(name) || /\.e2e\.mjs$/.test(name))
    .sort();
}

function checkCoverage() {
  const disk = onDisk();
  const unclassified = disk.filter((name) => !ALL.includes(name));
  const missing = ALL.filter((name) => !disk.includes(name));
  const dupes = ALL.filter((name, index) => ALL.indexOf(name) !== index);
  let bad = 0;
  if (unclassified.length) {
    bad += 1;
    process.stdout.write(
      `✖ ${unclassified.length} script(s) in no tier — classify them in\n` +
        `  apps/web/scripts/lib/e2e-suite.mjs (pr / main / manual / red):\n` +
        unclassified.map((name) => `    ${name}`).join('\n') +
        '\n',
    );
  }
  if (missing.length) {
    bad += 1;
    process.stdout.write(
      `✖ ${missing.length} classified script(s) are not on disk (renamed? deleted?):\n` +
        missing.map((name) => `    ${name}`).join('\n') +
        '\n',
    );
  }
  if (dupes.length) {
    bad += 1;
    process.stdout.write(`✖ listed twice: ${dupes.join(', ')}\n`);
  }
  // T1150 — every skip exception must be a known script, and must carry a
  // reason, a proof and an unexpired review date. An exception you can add
  // without justification is not an exception, it is a way to turn the gate off.
  const today = todayISO();
  const allowProblems = validateSkipAllow(SKIP_ALLOW, ALL, today);
  if (allowProblems.length) {
    bad += 1;
    process.stdout.write(
      `✖ ${allowProblems.length} SKIP_ALLOW problem(s) — every exception needs a\n` +
        `  reason, a proof, and an unexpired review date (T1150/T1182):\n` +
        allowProblems.map((line) => `    ${line}`).join('\n') +
        '\n',
    );
  }
  if (bad === 0) {
    const allowCount = SKIP_ALLOW.length;
    process.stdout.write(
      `✓ coverage: ${disk.length} scripts on disk, all classified ` +
        `(${PR.length} pr / ${MAIN.length} main / ${MANUAL.length} manual / ` +
        `${Object.keys(FLAKY).length} flaky / ${Object.keys(RED).length} red), ` +
        `${allowCount} skip exception(s), all justified\n`,
    );
  }
  return bad === 0 ? 0 : 1;
}

function printList() {
  for (const [tier, names] of Object.entries(TIERS)) {
    process.stdout.write(`${tier} (${names.length})\n`);
    for (const name of names) process.stdout.write(`  ${name}\n`);
  }
  process.stdout.write(`flaky (${Object.keys(FLAKY).length}) — excluded from CI\n`);
  for (const [name, why] of Object.entries(FLAKY)) process.stdout.write(`  ${name}: ${why}\n`);
  process.stdout.write(`red (${Object.keys(RED).length}) — excluded from CI\n`);
  for (const [name, why] of Object.entries(RED)) process.stdout.write(`  ${name}: ${why}\n`);
}

if (opt.list) {
  printList();
  process.exit(0);
}
if (opt.check) process.exit(checkCoverage());

if (opt.build) {
  process.stdout.write('· pnpm -C apps/web build\n');
  const built = spawn('pnpm', ['-C', WEB_DIR, 'build'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const code = await new Promise((resolve) => built.on('close', resolve));
  if (code !== 0) {
    process.stdout.write(`✖ build failed (exit ${code}) — the browser scripts need dist/\n`);
    process.exit(code ?? 1);
  }
}

if (!existsSync(path.join(DIST, 'index.html'))) {
  process.stdout.write(
    '✖ apps/web/dist/index.html is missing — build first:\n' +
      '    pnpm -C apps/web build      (or pass --build)\n',
  );
  process.exit(2);
}

const selected = opt.only.length ? opt.only : TIERS[opt.tier];
if (!selected) usage(2);
if (!selected.length) {
  process.stdout.write(`· tier ${opt.tier} is empty — nothing to run\n`);
  process.exit(0);
}
if (opt.logDir) mkdirSync(opt.logDir, { recursive: true });

const results = [];
for (const name of selected) {
  if (!existsSync(path.join(SCRIPTS_DIR, name))) {
    process.stdout.write(`✖ ${name} is listed but not on disk\n`);
    results.push({ name, ok: false, ms: 0 });
    continue;
  }
  const started = Date.now();
  let output = '';
  const child = spawn(process.execPath, [path.join(SCRIPTS_DIR, name)], {
    cwd: REPO_ROOT,
    // The harness would otherwise rebuild `dist` inside every script — that is
    // 10 s × 43 we already paid for once, at the top of the job.
    env: {
      ...process.env,
      E2E_SKIP_BUILD: '1',
      // T1181 — every tier script must declare EXPECTED_CHECKS; a missing
      // declaration is a failure (runner.summary()).
      NINI_E2E_EXPECT_CHECKS: '1',
      // A fake service and a headless Chrome per script: keep them off the
      // developer's port range assumptions.
      CHROME_BIN: process.env.CHROME_BIN || '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const timer = setTimeout(() => {
    output += `\n· timeout after ${opt.timeout} ms — SIGKILL\n`;
    child.kill('SIGKILL');
  }, opt.timeout);
  const collect = (chunk) => {
    output += chunk.toString();
    if (process.env.E2E_SUITE_VERBOSE === '1') process.stdout.write(chunk);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const code = await new Promise((resolve) => child.on('close', resolve));
  clearTimeout(timer);
  const ms = Date.now() - started;
  if (opt.logDir) writeFileSync(path.join(opt.logDir, `${name.replace(/\.mjs$/, '')}.log`), output);
  const ok = code === 0;
  // A `SKIP` is not a pass (see `runner.skip` in lib/e2e-harness.mjs) and the
  // pass/fail totals above cannot see it: a green script that skipped its
  // assertions reads exactly like a green script that ran them. T1118 is the
  // cost of that — 5 mouse-hover assertions ran zero times on Linux CI while
  // every job was green. So surface the count here, on the one command CI runs.
  const skipped = output.split('\n').filter((line) => line.startsWith('SKIP  '));
  // T1150 — a skip is a failure unless `SKIP_ALLOW` names it. Resolve every
  // skipped assertion to its allowance so the per-line and the summary both can
  // say *which* skips are legit and which are the coverage we just lost.
  const today = todayISO();
  const skipLines = skipped.map((line) => {
    const label = skipName(line);
    const matches = skipMatches(name, label);
    // blocked = nothing allows it, or every matching entry is stale. Either way
    // it is a real coverage loss, and either way it must turn the run red.
    const blocked = !skipAllowed(matches, today);
    return { label, matches, blocked };
  });
  const blockedSkips = skipLines.filter((item) => item.blocked).length;
  const allowedSkips = skipLines.length - blockedSkips;
  results.push({ name, ok, ms, code, skipped: skipped.length, blockedSkips, allowedSkips });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${(ms / 1000).toFixed(1)}s\n`);
  if (skipped.length) {
    process.stdout.write(`SKIP  ${skipped.length}  ${name} — these assertions did NOT run:\n`);
    for (const { label, matches, blocked } of skipLines) {
      if (matches.length === 0) {
        process.stdout.write(`      ✖ ${label}   [NOT in SKIP_ALLOW → FAIL (T1150/T1182)]\n`);
        continue;
      }
      // T1182 — print **every** matching entry, not just the first.
      for (const entry of matches) {
        const stale = entry.review < today;
        const tag = stale
          ? `allowlist entry STALE (review passed ${entry.review}) → FAIL`
          : `allowlisted until ${entry.review} (${entry.script} / ${entry.assertion})`;
        process.stdout.write(`      ${blocked ? '✖' : '✓'} ${label}   [${tag}]\n`);
      }
    }
  }
  if (!ok) {
    // The last summary line is what a human reads first; keep it in the job log
    // so a red run does not need the artifact to be understood.
    const lines = output.trim().split('\n').filter(Boolean);
    const summary = lines.filter((line) => /passed,|FAILED:/.test(line)).slice(-8);
    // No summary line at all = the script died before its first check (a crashed
    // launch, a guard, a thrown import). Its own last words are the only clue,
    // and they are what a red CI run needs to be actionable.
    for (const line of summary.length ? summary : lines.slice(-3)) {
      process.stdout.write(`      ${line}\n`);
    }
  }
}

const failed = results.filter((item) => !item.ok);
const totalS = (results.reduce((sum, item) => sum + item.ms, 0) / 1000).toFixed(1);
const totalSkipped = results.reduce((sum, item) => sum + (item.skipped || 0), 0);
const skippedScripts = results.filter((item) => item.skipped);
const totalBlockedSkips = results.reduce((sum, item) => sum + (item.blockedSkips || 0), 0);
const totalAllowedSkips = results.reduce((sum, item) => sum + (item.allowedSkips || 0), 0);
process.stdout.write(
  `\ne2e ${opt.tier}: ${results.length - failed.length} passed, ` +
    `${failed.length} failed, ${results.length} total — ${totalS}s` +
    // 0 is the honest number to print when the suite covered everything; a
    // non-zero one means the run is greener than the coverage (T1118).
    `${totalSkipped ? `, ${totalSkipped} assertions skipped in ${skippedScripts.length} script(s)` : ', 0 assertions skipped'}` +
    // T1150 — the skip count alone was still green; this is the gate.
    `${totalBlockedSkips ? ` — ${totalBlockedSkips} NOT allowlisted (T1150: a skip must fail)` : ''}` +
    `${totalAllowedSkips ? ` (${totalAllowedSkips} allowlisted)` : ''}\n`,
);
if (failed.length) {
  process.stdout.write(`  FAILED: ${failed.map((item) => item.name).join(', ')}\n`);
}
if (totalBlockedSkips) {
  const bad = results.filter((item) => item.blockedSkips);
  process.stdout.write(
    `  SKIP NOT ALLOWLISTED: ${bad
      .map((item) => `${item.name} (${item.blockedSkips})`)
      .join(', ')}\n` +
      `  a skipped assertion did not run — add {script,assertion,reason,proof,review} to SKIP_ALLOW\n` +
      `  in apps/web/scripts/lib/e2e-suite.mjs, or fix the capability (T1150/T1182)\n`,
  );
}
if (failed.length || totalBlockedSkips) {
  process.exit(1);
}
process.exit(0);
