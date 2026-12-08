#!/usr/bin/env node
/**
 * Queue reconciliation on the phone (contract §28) — ghost rows after a restart.
 *
 *   node apps/mobile/scripts/queue-reconcile.test.mjs
 *
 * The service keeps the prompt FIFO in **memory** (`runtime._prompt_queues`), so
 * a daemon restart empties it while the app still paints the rows it optimistically
 * added. Two halves, same as the web console:
 *
 *   1. `DELETE …/queue/{id}` answering `404 queue_item_not_found` is **success**
 *      (`isQueueItemGone`) — the row goes, no `mobile.queue.failed` notice; every
 *      other failure still shows it;
 *   2. the app re-reads the open conversation's queue on the two triggers a
 *      replayed stream cannot cover — `resume()` (foreground) and a **reconnect**
 *      (`server.hello` after the first one) — gated by `queueNeedsReconcile`, so an
 *      idle app adds no request to the resume.
 *
 * `src/queue/state.ts` has no imports (node type stripping runs it directly) and
 * `src/api/prompt-queue.ts` is compiled with the workspace `tsc`; the provider is
 * a React component (`react-native` `AppState`), so 2 / 3 assert the wiring it
 * installs on the pure pieces those tests already cover
 * (`appstate-lifecycle.test.mjs` drives `refreshTail`).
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

const { queueNeedsReconcile } = await import(
  pathToFileURL(path.join(srcDir, 'queue', 'state.ts')).href
);

/* `api/prompt-queue.ts` pulls `session-busy.ts` + `queue/state.ts`; tsc emits all
   three so this runs the real classifier, not a copy of it. */
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-queue-reconcile-'));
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
const LIFECYCLE = readFileSync(path.join(srcDir, 'store', 'lifecycle.ts'), 'utf8');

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

/* -------------------------------------------------------------------------- */
/* 1: a 404 removal is success; every other failure still notices             */
/* -------------------------------------------------------------------------- */

test('404 queue_item_not_found removes the row and stays silent', () => {
  // The daemon forgot the row (restart): the service says so, and that is the
  // state the user asked for.
  assert.equal(
    isQueueItemGone(apiError(404, 'queue_item_not_found', { message: 'unknown queue item q_1' })),
    true,
  );
  // §28 also answers a bare `not_found` on the queue verb.
  assert.equal(isQueueItemGone(apiError(404, 'not_found')), true);
  // A real failure is not "gone".
  assert.equal(isQueueItemGone(apiError(500, 'internal')), false);
  assert.equal(isQueueItemGone(apiError(409, 'session_busy')), false);
  // A transport failure has no status: the row may still exist.
  assert.equal(isQueueItemGone(apiError(0, 'network_error')), false);
  assert.equal(isQueueItemGone(new Error('unknown queue item q_1')), false);
  assert.equal(isQueueItemGone(null), false);

  // The provider's `×` branch returns success *before* the failure notice, so a
  // 404 never paints `mobile.queue.failed`.
  const block = segment(PROVIDER, 'const removeQueued = useCallback(', '[refreshQueue],\n  );', 'removeQueued');
  assert.match(block, /catch \(error\) \{/);
  const gone = block.indexOf('if (isQueueItemGone(error)) return true;');
  const notice = block.indexOf("text: t('mobile.queue.failed')");
  assert.notEqual(gone, -1, 'the 404 branch returns success');
  assert.notEqual(notice, -1, 'the failure notice is still there for real errors');
  assert.ok(gone < notice, 'the 404 is handled before the notice');
  // The optimistic removal happens before the request (drop-then-ask), so the
  // gone branch has nothing left to delete locally.
  assert.ok(
    block.indexOf("dispatch({\n        type: 'queue'") < block.indexOf('await removeQueueItem('),
    'the row is removed optimistically, then the request decides',
  );
});

/* -------------------------------------------------------------------------- */
/* 2: resume() re-reads the open conversation's queue                         */
/* -------------------------------------------------------------------------- */

test('resume() refreshes the open conversation queue', () => {
  // The gate: ghost rows here, or a `queue_len` the session row reports.
  assert.equal(queueNeedsReconcile(1, 0), true, 'ghost rows alone are enough');
  assert.equal(queueNeedsReconcile(0, 2), true, 'a service-side queue is enough');
  assert.equal(queueNeedsReconcile(0, 0), false, 'nothing claimed a queue');

  // The lifecycle bridge calls `refreshTail()` on background → active…
  assert.match(LIFECYCLE, /if \(next === 'active' && BACKGROUND\.has\(previous\)\) \{[\s\S]*?void deps\.refreshTail\(\);/);
  // …and the provider's `refreshTail` reconciles the queue before the snapshot,
  // so the transport merges it with the read `openSession` issues.
  const block = segment(PROVIDER, 'refreshTail: async () => {', 'await openSession(open, { fresh: true });', 'refreshTail');
  assert.match(block, /await refreshSessions\(\{ fresh: true \}\);/);
  const reconcile = block.indexOf('reconcileQueue(open);');
  const open = block.indexOf('await openSession(open, { fresh: true });');
  assert.notEqual(reconcile, -1, 'refreshTail reconciles the queue');
  assert.ok(reconcile < open, 'the queue read is issued before the snapshot');

  // And `reconcileQueue` is the gate + the existing `refreshQueue` (no new request
  // path): it reads the painted rows and the session's `queue_len`.
  const reconcileDef = segment(PROVIDER, 'const reconcileQueue = useCallback(', '[refreshQueue],\n  );', 'reconcileQueue');
  assert.match(reconcileDef, /queueNeedsReconcile\(rows\.length, reported\)/);
  assert.match(reconcileDef, /void refreshQueue\(sessionId\);/);
});

/* -------------------------------------------------------------------------- */
/* 3: a reconnect (second `server.hello`) re-reads too                        */
/* -------------------------------------------------------------------------- */

test('a reconnect refreshes the open conversation queue', () => {
  const block = segment(PROVIDER, 'const startEvents = useCallback(', '[handleEvent, handlePhase, reportError],', 'startEvents');
  // Every connection gets a hello; only the later one is a reconnect.
  assert.match(block, /onHello: \(\) => \{/);
  assert.match(block, /if \(!helloSeenRef\.current\) \{\n\s+helloSeenRef\.current = true;\n\s+return;/);
  assert.match(block, /reconcileQueueRef\.current\(openSessionRef\.current\);/);
  // A new connection resets the latch, so its first hello is not a reconnect.
  assert.match(PROVIDER, /helloSeenRef\.current = false;/);
  // The reconciler is the same one the foreground uses (one request path).
  assert.match(PROVIDER, /reconcileQueueRef\.current = reconcileQueue;/);
});
