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
 * are red (`e2e-upload` itself had been red since T1056, see the table below).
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
 *   flaky   green most of the time, red often enough to poison a gate (measured
 *           rate + the assertion that flips are in the note). NOT in CI: a job
 *           that goes red 1 run in 9 teaches people to re-run it, and after that
 *           it is not a gate any more. Stabilising the script moves it to `pr`.
 *   red     red on main at the commit this table was measured (03c13fed). NOT
 *           run by CI: a permanently red job is noise, and noise is how the
 *           whole suite got ignored in the first place. Each entry carries the
 *           failing assertion and the date; fixing it means moving the line
 *           into `pr` (or `main`) in the same commit.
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
 * Usage
 *   node apps/web/scripts/lib/e2e-suite.mjs --tier pr
 *   node apps/web/scripts/lib/e2e-suite.mjs --tier main --only e2e-upload.mjs
 *   node apps/web/scripts/lib/e2e-suite.mjs --check-coverage
 *   node apps/web/scripts/lib/e2e-suite.mjs --list
 *   node apps/web/scripts/lib/e2e-suite.mjs --tier pr --build --log-dir /tmp/e2e
 *
 * Exit code 0 only when every script in the tier passed (and, for
 * `--check-coverage`, when the lists and the disk agree).
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
];

/**
 * manual — nothing today (see the header). Kept declared so the next script
 * that needs a real desktop/device has a home; an entry here MUST name its
 * 替代监控 in the comment.
 */
const MANUAL = [];

/**
 * red — red at 03c13fed, excluded from CI until someone fixes the assertion.
 * `--list` prints the reason; the report
 * (`~/aitest/reports/20261214-t1092-e2e-in-ci.md`) has the full first-failure
 * text. Not a junkyard: each line is one known product/assertion drift.
 */
const FLAKY = {
  'e2e-pin.mjs':
    '1 red in 9 local runs (2 of the runs were green 5/5 in a row): ' +
    '『390 置顶失败回滚并提示（无置顶组、8 条不变）』 saw rolledBack=true but the ' +
    'toast said 已取消置顶「#3 Web 会话」 — the fake service 500 lands after the ' +
    'optimistic unpin toast, so the script races its own mock. §32 itself has ' +
    'unit coverage (session-pin.test.mjs); stabilise the mock ordering first.',
};

const RED = {
  'e2e-composer-commands.mjs':
    'command menu lists 13 (/consolelog added), script pins 12; /model no longer opens .model-pop',
  'e2e-composer-safe-area.mjs':
    '390/430 composer gap 68px (script wants 12–24px) and drawer padding-bottom 0px',
  'e2e-context-bar.mjs': 'project chip / model chip left the top bar; selector finds nothing',
  'e2e-direct-web.mjs':
    'top bar model trigger + .model-pop groups gone (same drift as context-bar)',
  'e2e-drawer.mjs': '1 of 54: 390 footer/list-bottom geometry (candidate flake, see report)',
  'e2e-federated-open.mjs': 'T731 (b): opening B’s row does not show B’s body',
  'e2e-lang.mjs': 'language control not found in the top bar',
  'e2e-provider-setup.mjs': '`.model-trigger-name` never gets text (real service, echo demo)',
  'e2e-real-service.mjs': 'real chain red — see log; first failure in the direct-mode leg',
  'e2e-relay-web.mjs': 'relay mode red — see log; pairing/frame leg',
  'e2e-request-hygiene.mjs': 'request counts drift from the pinned 1×/0× numbers',
  'e2e-scroll.mjs': 'real-service leg (665 messages) red — open time / page numbers',
  'e2e-skills-menu.mjs': '`@` panel Skills group assertions drifted',
  'e2e-stream-stability.mjs': 'soak run red (500-delta burst / backlog resync)',
  'e2e-theme.mjs': 'theme button/labels drifted; reload persistence assertion',
};

const TIERS = { pr: PR, main: MAIN, manual: MANUAL };
const ALL = [...new Set([...PR, ...MAIN, ...MANUAL, ...Object.keys(FLAKY), ...Object.keys(RED)])];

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
  if (bad === 0) {
    process.stdout.write(
      `✓ coverage: ${disk.length} scripts on disk, all classified ` +
        `(${PR.length} pr / ${MAIN.length} main / ${MANUAL.length} manual / ` +
        `${Object.keys(FLAKY).length} flaky / ${Object.keys(RED).length} red)\n`,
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
  results.push({ name, ok, ms, code });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${(ms / 1000).toFixed(1)}s\n`);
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
process.stdout.write(
  `\ne2e ${opt.tier}: ${results.length - failed.length} passed, ` +
    `${failed.length} failed, ${results.length} total — ${totalS}s\n`,
);
if (failed.length) {
  process.stdout.write(`  FAILED: ${failed.map((item) => item.name).join(', ')}\n`);
  process.exit(1);
}
process.exit(0);
