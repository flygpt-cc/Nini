#!/usr/bin/env node
/**
 * Promote on a vanished queue item, on the phone (contract §28).
 *
 *   node apps/mobile/scripts/queue-promote-404.test.mjs
 *
 * The service keeps the prompt FIFO in **memory** (`runtime._prompt_queues`), so
 * a daemon restart empties it while the app still paints the rows it holds. The
 * `×` was taught about that last round (`queue-reconcile.test.mjs`); the `↑` was
 * not, and the same 404 surfaced as `mobile.queue.failed` ("队列操作失败").
 *
 * `src/queue/state.ts` has no imports (node type stripping runs it directly) and
 * `src/api/prompt-queue.ts` is compiled with the workspace `tsc` — so the
 * classifier runs for real. The provider is a React component, so the wiring is
 * asserted on the installed source segment it owns (`promoteQueued`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const srcDir = path.join(appRoot, 'src');

const { normalizeQueueItems } = await import(
  pathToFileURL(path.join(srcDir, 'queue', 'state.ts')).href
);

/* `api/prompt-queue.ts` pulls `session-busy.ts` + `queue/state.ts`; tsc emits all
   three so this runs the real classifier, not a copy of it. */
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-queue-promote-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));
execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(srcDir, 'api/prompt-queue.ts'),
    path.join(srcDir, 'api/session-busy.ts'),
    path.join(srcDir, 'queue/state.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    srcDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);
const { isQueueItemGone } = await import(
  pathToFileURL(path.join(outDir, 'api', 'prompt-queue.js')).href
);

const PROVIDER = readFileSync(path.join(srcDir, 'store', 'StoreProvider.tsx'), 'utf8');

/**
 * Pin the copy layer instead of inheriting the runner's locale.
 *
 * `getLang()` prefers `NINI_LANG` / `NINI_UI_LANG` from the environment and
 * otherwise the device locale, so a CI job that sets either would flip every
 * `t()`. Clear both and pin `zh`; wording is then verified in **both** languages.
 */
delete process.env.NINI_LANG;
delete process.env.NINI_UI_LANG;
const { setLang, t } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);
setLang('zh');

/** The expected copy in one explicit language (never the runner's). */
function copyIn(lang, key, params) {
  setLang(lang);
  try {
    return t(key, params);
  } finally {
    setLang('zh');
  }
}

/** The slice of `StoreProvider.tsx` between two markers (both must exist). */
function segment(source, start, end, label) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing \`${start}\` (${label})`);
  const to = source.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `missing \`${end}\` after \`${start}\` (${label})`);
  return source.slice(from, to + end.length);
}

/** An SDK-shaped failure: `status` + `code` + message, like `NiniApiError`. */
function apiError(status, code, extra = {}) {
  return Object.assign(new Error(extra.message ?? code ?? 'boom'), { status, code, ...extra });
}

const promoteBranch = () =>
  segment(PROVIDER, 'const promoteQueued = useCallback(', '[refreshQueue],\n  );', 'promoteQueued');

/* -------------------------------------------------------------------------- */
/* 1: the classifier — only a real 404 counts as "gone"                       */
/* -------------------------------------------------------------------------- */

test('isQueueItemGone treats a 404 promote as "gone", never a 500 or a socket', () => {
  assert.equal(
    isQueueItemGone(apiError(404, 'queue_item_not_found', { message: 'unknown queue item q_1' })),
    true,
  );
  // §28 also answers a bare `not_found` on the queue verb.
  assert.equal(isQueueItemGone(apiError(404, 'not_found')), true);
  // The dogfood service words it as `unknown queue item q_…` — the status alone
  // still decides, so a body without `code` must not become an error.
  assert.equal(
    isQueueItemGone(apiError(404, undefined, { message: 'unknown queue item q_1' })),
    true,
  );
  // A real failure keeps the row (the service may still own it).
  assert.equal(isQueueItemGone(apiError(500, 'internal')), false);
  assert.equal(isQueueItemGone(apiError(409, 'session_busy')), false);
  // A transport failure has no status: the row may still exist.
  assert.equal(isQueueItemGone(apiError(0, 'network_error')), false);
  assert.equal(isQueueItemGone(new Error('unknown queue item q_1')), false);
  assert.equal(isQueueItemGone(null), false);
});

/* -------------------------------------------------------------------------- */
/* 2–3: the provider wiring — drop, reconcile, one neutral notice, no failure  */
/* -------------------------------------------------------------------------- */

test('promote 404 drops the row, re-reads the queue and shows a neutral notice', () => {
  const branch = promoteBranch();

  // The promote call is still the one path; its failure branch is now split.
  assert.match(branch, /await promoteQueueItem\(http, sessionId, queueId\);/);

  // The ghost branch comes FIRST and returns success — the failure notice below
  // must be unreachable for a 404.
  const goneAt = branch.indexOf('if (isQueueItemGone(error)) {');
  const failedAt = branch.indexOf("reason: 'queue_failed'");
  assert.notEqual(goneAt, -1, 'the ghost branch exists');
  assert.ok(goneAt < failedAt, 'the 404 branch is decided before the failure notice');

  const gone = branch.slice(goneAt, failedAt);
  // It removes the optimistic row this tap just painted…
  assert.match(gone, /type: 'queue'/);
  assert.match(gone, /stateRef\.current\.queues\[sessionId\] \?\? \[\]/);
  assert.match(gone, /filter\(\s*\(item\) => item\.queue_id !== queueId,?\s*\)/);
  // …re-reads the service list (the reconcile the fix promises)…
  assert.match(gone, /void refreshQueue\(sessionId\);/);
  // …reports the state change, not a failure…
  assert.match(gone, /text: t\('mobile\.queue\.promoteGone'\)/);
  // …and answers `true`: the end state the user asked for is already there.
  assert.match(gone, /return true;/);

  // A 500 / socket failure keeps the old copy and `false`.
  assert.match(branch, /text: t\('mobile\.queue\.failed'\)/);
  assert.match(branch, /reason: 'queue_failed'/);
  const failed = branch.slice(failedAt);
  assert.match(failed, /void refreshQueue\(sessionId\);/);
  // A real failure must not remove the row locally.
  assert.equal(/queue_id !== queueId/.test(failed), false, 'no local drop on a real failure');
});

test('the ghost notice copy is the product line in both locales', () => {
  assert.equal(t('mobile.queue.promoteGone'), '这条已不在队列中');
  assert.match(copyIn('zh', 'mobile.queue.promoteGone'), /这条已不在队列中/);
  assert.match(copyIn('en', 'mobile.queue.promoteGone'), /no longer in the queue/i);
  // The failure line is untouched (no accidental copy swap).
  assert.match(copyIn('zh', 'mobile.queue.failed'), /队列操作失败/);
});

/* -------------------------------------------------------------------------- */
/* 4: the reducer's local drop keeps the other rows numbered 1..n              */
/* -------------------------------------------------------------------------- */

test('dropping the ghost keeps the remaining rows at positions 1..n', () => {
  const rows = normalizeQueueItems({
    items: [
      { queue_id: 'q_a', position: 1, text: '第一条' },
      { queue_id: 'q_ghost', position: 2, text: '幽灵' },
      { queue_id: 'q_c', position: 3, text: '第三条' },
    ],
  });
  // What the `dispatch({type:'queue'})` in the ghost branch hands the reducer.
  const after = normalizeQueueItems(rows.filter((item) => item.queue_id !== 'q_ghost'));
  assert.deepEqual(
    after.map((item) => item.queue_id),
    ['q_a', 'q_c'],
  );
  assert.deepEqual(
    after.map((item) => item.position),
    [1, 2],
    'the reducer renumbers, so `#1` is still the head label',
  );
  // An empty result is the honest state after a restart emptied the FIFO.
  assert.deepEqual(normalizeQueueItems([]), []);
});
