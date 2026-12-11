#!/usr/bin/env node
/**
 * T701 — a rename / pin / delete made **offline** takes effect locally, is
 * journalled before the request, and is replayed in order on reconnect.
 *
 *   node apps/mobile/scripts/session-intent-outbox.test.mjs
 *
 * The seven claims (the card's acceptance list), in the order a phone meets
 * them:
 *
 *   1. **offline is an outcome.** A rename/pin/delete with no link writes the
 *      optimistic row *and* the outbox entry, so the list already shows the
 *      change and nothing rolls back.
 *   2. **reconnect replays in order.** rename → pin → delete are sent in the
 *      order they were expressed (the seam's `local_seq`), each exactly once,
 *      and each leaves the queue once settled.
 *   3. **a transient failure stays queued.** One attempt is recorded with the
 *      package's backoff; an immediate second replay sends nothing (no busy
 *      loop, no duplicate application), and once the stamp is due it lands. When
 *      a whole connection's budget is spent the intent is **parked**, never
 *      rolled back — a phone offline for an hour must not lose the change — and
 *      the next connection re-arms it (attempts back to 0).
 *   4. **404 is success.** The row is gone (or never was): settle, tombstone,
 *      dequeue — no retry.
 *   5. **409 = the service wins.** The name it reports becomes the local one,
 *      the intent is dequeued, and a later replay sends nothing.
 *   6. **a restart still has the queue.** A new seam over the same storage (the
 *      stand-in for a new process over the same database) replays it.
 *   7. **no local layer is a no-op.** Every helper returns its "nothing" value.
 *
 * Plus the one rule that keeps "local first" from becoming two truths: a settle
 * writes the **server's** row and re-applies only the intents still queued
 * (`settleSessionIntent` + `pendingOverlay`).
 *
 * What is real: `MemoryStorage`, the phone's write seam (`local/seam.ts`), the
 * intent policy (`local/intent.ts`), the replay loop (`local/replay.ts`) and the
 * delete path (`local/delete.ts`). What is faked: the transport (`send`) and the
 * clock — both are injected seams in the product code.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
/**
 * Same escape hatch as the other local tests: another task may have unfinished
 * edits in `packages/nini-client-data/src`. Point this at a clean snapshot to
 * run the identical test against the committed package.
 */
const packageRoot = process.env.NINI_CLIENT_DATA_SRC
  ? path.resolve(process.env.NINI_CLIENT_DATA_SRC)
  : path.join(repoRoot, 'packages', 'nini-client-data');
const packageSrc = path.join(packageRoot, 'src');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ------------------------------------------------------------------ build */

function commonRoot(a, b) {
  const left = path.resolve(a).split(path.sep);
  const right = path.resolve(b).split(path.sep);
  const shared = [];
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    if (left[i] !== right[i]) break;
    shared.push(left[i]);
  }
  return shared.join(path.sep) || path.sep;
}

const buildRootDir = commonRoot(packageRoot, appRoot);
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-intent-outbox-'));
process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

const files = [
  path.join(packageSrc, 'index.ts'),
  path.join(appRoot, 'src', 'local', 'seam.ts'),
  path.join(appRoot, 'src', 'local', 'writes.ts'),
  path.join(appRoot, 'src', 'local', 'intent.ts'),
  path.join(appRoot, 'src', 'local', 'delete.ts'),
  path.join(appRoot, 'src', 'local', 'replay.ts'),
  path.join(appRoot, 'src', 'local', 'view.ts'),
];

writeFileSync(
  path.join(outDir, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      outDir: path.join(outDir, 'build'),
      rootDir: buildRootDir,
      module: 'commonjs',
      moduleResolution: 'node10',
      target: 'es2022',
      lib: ['es2022', 'dom'],
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      ignoreDeprecations: '6.0',
      baseUrl: packageRoot,
      paths: {
        '@nini/client-data': ['src/index.ts'],
        '@nini/sdk-ts': [path.join(repoRoot, 'packages', 'nini-sdk-ts', 'src', 'index.ts')],
      },
    },
    files,
  }),
);

console.log(`[build] tsc -> ${outDir}`);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

const shim = path.join(outDir, 'node_modules', '@nini', 'client-data');
mkdirSync(shim, { recursive: true });
const buildRoot = path.join(outDir, 'build', path.relative(buildRootDir, packageSrc));
writeFileSync(
  path.join(shim, 'package.json'),
  JSON.stringify({ name: '@nini/client-data', version: '0.0.0-test', main: 'index.js' }),
);
writeFileSync(
  path.join(shim, 'index.js'),
  `module.exports = require(${JSON.stringify(path.join(buildRoot, 'index.js'))});\n`,
);

const require = createRequire(import.meta.url);
const buildApp = path.join(outDir, 'build', path.relative(buildRootDir, path.join(appRoot, 'src')));
const loadApp = (relative) => require(path.join(buildApp, relative));

const { HOST0, MemoryStorage } = require(path.join(buildRoot, 'index.js'));
const { createMobileLocalSeam } = loadApp('local/seam.js');
const intent = loadApp('local/intent.js');
const deleteModule = loadApp('local/delete.js');
const replayModule = loadApp('local/replay.js');

const SCOPE = { server_id: 'srv-test', user_id: 'mobile', account_key: 'aaaaaaaaaaaaaaaa' };
const ACCOUNT = 'acct';

/* --------------------------------------------------------------- fixtures */

const warn = () => undefined;

function sessionRow(overrides = {}) {
  return {
    id: 's1',
    title: '旧名字',
    cwd: '/tmp',
    model: 'test/model',
    status: 'idle',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    pinned_at: null,
    account_id: ACCOUNT,
    rev: 3,
    server_seq: 9,
    deleted: 0,
    ...overrides,
  };
}

async function openStore(storage = new MemoryStorage()) {
  await storage.open(SCOPE);
  const seam = createMobileLocalSeam(storage);
  return { storage, seam, host: storage.for(HOST0) };
}

async function seed(seam) {
  await seam.writeSession({ session: sessionRow(), messages: [], parts: [] });
  return (await seam.readSession('s1')).session;
}

/** An SDK-shaped failure (the transport's `{status, code, message, body}`). */
function apiError(status, code, body) {
  return Object.assign(new Error(`${status} ${code}`), { status, code, body });
}

/**
 * The store's settle callback, restated: the loop only does transport, so the
 * test drives the same local consequences the provider does.
 */
function settlement(layer) {
  return async (sessionId, outcome) => {
    if (outcome.kind === 'delete') {
      if (outcome.result === 'confirmed' || outcome.result === 'absent') {
        return deleteModule.settleSessionDelete(layer, sessionId, warn);
      }
      return deleteModule.rollbackSessionDelete(layer, sessionId, outcome.error, warn);
    }
    if (outcome.result === 'confirmed' || outcome.result === 'conflict') {
      return intent.settleSessionIntent(
        layer,
        { sessionId, localId: outcome.local_id, serverRow: outcome.row ?? null },
        warn,
      );
    }
    if (outcome.result === 'absent') {
      // 404: a delete's goal (tombstone), a rename/pin's dead end (undo the row,
      // keep the session — the event/list decides whether it is really gone).
      if (outcome.kind === 'delete') return deleteModule.settleSessionDelete(layer, sessionId, warn);
      return intent.rollbackSessionIntent(layer, outcome.local_id, outcome.error, warn);
    }
    return intent.rollbackSessionIntent(layer, outcome.local_id, outcome.error, warn);
  };
}

function replay(layer, send, extra = {}) {
  return replayModule.replayPendingWrites({
    layer,
    warn,
    send,
    settle: settlement(layer),
    ...extra,
  });
}

/* ------------------------------------------------- 1. offline = an outcome */

test('offline: rename / pin / delete each land locally and are queued', async () => {
  const { seam, host } = await openStore();
  await seed(seam);

  // --- rename
  const rename = await intent.enqueueSessionIntent(
    seam,
    { kind: 'rename', sessionId: 's1', title: '新名字' },
    warn,
  );
  assert.ok(rename, 'a rename with a local layer is always durable');
  assert.equal(rename.patch.title, '新名字');
  assert.equal((await seam.readSession('s1')).session.title, '新名字', 'the row shows it at once');
  const afterRename = await seam.pendingWrites();
  assert.equal(afterRename.length, 1);
  assert.equal(afterRename[0].kind, 'rename');
  assert.deepEqual(afterRename[0].payload, { title: '新名字' });
  assert.equal(afterRename[0].session_id, 's1');

  // --- pin (the instant is the tap's, not the replay's)
  const pinnedAt = '2026-02-02T10:00:00.000Z';
  const pin = await intent.enqueueSessionIntent(
    seam,
    { kind: 'pin', sessionId: 's1', pinned: true, pinnedAt },
    warn,
  );
  assert.ok(pin);
  const pinnedRow = (await seam.readSession('s1')).session;
  assert.equal(pinnedRow.pinned_at, pinnedAt);
  assert.equal(pinnedRow.title, '新名字', 'the rename is still there');
  const afterPin = await seam.pendingWrites();
  assert.deepEqual(
    afterPin.map((write) => write.kind),
    ['rename', 'pin'],
    'queue order is the order they were expressed',
  );
  // Nothing was sent: no transport exists in this test at all.
  assert.equal(await host.count('outbox'), 2);

  // --- delete (T666's path, unchanged: derived key, tombstone row)
  const base = (await seam.readSession('s1')).session;
  const del = await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);
  assert.equal(del.client_request_id, 'delete:s1');
  assert.equal((await seam.readSession('s1')).session.deleted, 1, 'the tombstone hides it');
  assert.equal((await seam.readSessions()).length, 0, 'no ghost row in the list');
  assert.deepEqual(
    (await seam.pendingWrites()).map((write) => write.kind),
    ['rename', 'pin', 'delete'],
  );
});

/* -------------------------------- 2. reconnect replays in order, once each */

test('reconnect: rename, then pin, then delete — in that order, once each', async () => {
  const { seam, host } = await openStore();
  await seed(seam);
  await intent.enqueueSessionIntent(seam, { kind: 'rename', sessionId: 's1', title: '新名字' }, warn);
  await intent.enqueueSessionIntent(
    seam,
    { kind: 'pin', sessionId: 's1', pinned: true, pinnedAt: '2026-02-02T10:00:00.000Z' },
    warn,
  );
  const base = (await seam.readSession('s1')).session;
  await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);

  const sent = [];
  const report = await replay(seam, async (request) => {
    sent.push(request);
    if (request.kind === 'rename') {
      return { row: { ...sessionRow(), title: request.payload.title, rev: 4 } };
    }
    if (request.kind === 'pin') {
      return { row: { ...sessionRow(), title: '新名字', pinned_at: request.payload.pinned_at, rev: 5 } };
    }
    return { row: null };
  });

  assert.deepEqual(
    sent.map((request) => request.kind),
    ['rename', 'pin', 'delete'],
    'queue order reaches the service unchanged',
  );
  assert.equal(report.attempted, 3);
  assert.equal(report.confirmed, 3);
  assert.equal(report.failed, 0);
  assert.equal(report.outcomes.map((outcome) => outcome.result).join(','), 'confirmed,confirmed,confirmed');

  // Every intent leaves the queue only after it settled.
  assert.equal((await seam.pendingWrites()).length, 0);
  assert.deepEqual(await seam.deletedSessions(), ['s1']);
  assert.equal((await seam.readSessions()).length, 0);
  assert.equal(await host.count('outbox'), 0);

  // And a second replay has nothing to do (no duplicate application).
  const again = await replay(seam, async () => assert.fail('nothing may be re-sent'));
  assert.equal(again.attempted, 0);
  assert.equal(again.outcomes.length, 0);
});

/* --------------------------- 3. transient failure: queued + backoff, no spin */

test('transient failure: stays queued, one attempt recorded, no duplicate send', async () => {
  const { seam } = await openStore();
  await seed(seam);
  await intent.enqueueSessionIntent(seam, { kind: 'rename', sessionId: 's1', title: '新名字' }, warn);

  let calls = 0;
  const failing = async () => {
    calls += 1;
    throw apiError(0, 'network_error');
  };
  const first = await replay(seam, failing);
  assert.equal(calls, 1);
  assert.equal(first.failed, 1);
  assert.equal(first.deferred, 1);
  assert.equal(first.confirmed, 0);

  const [pending] = await seam.pendingWrites();
  assert.equal(pending.status, 'pending', 'a failed replay does not settle or roll back');
  assert.equal(pending.attempts, 1, 'one attempt was recorded');
  assert.ok(pending.next_retry_at, 'with a backoff stamp');
  // The row is still the user's: no rollback on a flaky link.
  assert.equal((await seam.readSession('s1')).session.title, '新名字');

  // Immediately again: the stamp is in the future, so nothing is sent.
  const second = await replay(seam, failing);
  assert.equal(calls, 1, 'the backoff is respected (no busy loop)');
  assert.equal(second.deferred, 1);
  assert.equal(second.outcomes.length, 0);

  // Once the stamp is due it lands, and the queue empties.
  const third = await replay(
    seam,
    async (request) => ({ row: { ...sessionRow(), title: request.payload.title, rev: 6 } }),
    { now: () => Date.now() + 60_000 },
  );
  assert.equal(third.confirmed, 1);
  assert.equal((await seam.pendingWrites()).length, 0);
  assert.equal((await seam.readSession('s1')).session.title, '新名字');
});

test('retry is bounded: the budget parks the intent, it never rolls the change back', async () => {
  const { seam } = await openStore();
  await seed(seam);
  await intent.enqueueSessionIntent(seam, { kind: 'pin', sessionId: 's1', pinned: true }, warn);

  const failing = async () => {
    throw apiError(0, 'network_error');
  };
  const first = await replay(seam, failing, { maxAttempts: 1 });
  assert.equal(first.parked, 1, 'the budget was spent (parked, not settled)');
  assert.equal(first.failed, 1);
  // Parked = out of the automatic queue but **kept**: the row still shows the
  // user's pin, and nothing rolls it back (a long offline window must not).
  assert.equal((await seam.pendingWrites()).length, 0);
  const row = (await seam.readSession('s1')).session;
  assert.equal(pinnedAtOf(row), true, 'the optimistic pin is still there');
  const again = await replay(seam, failing, { maxAttempts: 1 });
  assert.equal(again.attempted, 0, 'a parked intent is not retried on this connection');

  // A new connection re-arms it (fresh budget) and then it lands.
  assert.equal(await seam.rearmWrites(['rename', 'pin', 'delete']), 1);
  const [pending] = await seam.pendingWrites();
  assert.equal(pending.attempts, 0);
  const third = await replay(
    seam,
    async (request) => ({ row: { ...sessionRow(), pinned_at: request.payload.pinned_at, rev: 10 } }),
  );
  assert.equal(third.confirmed, 1);
  assert.equal((await seam.pendingWrites()).length, 0);
});

function pinnedAtOf(row) {
  return typeof row.pinned_at === 'string' && row.pinned_at.length > 0;
}

/* --------------------------------------------------- 4. 404 = already done */

test('404 on a rename: dequeued, no retry, no banner and no tombstone', async () => {
  const { seam, host } = await openStore();
  await seed(seam);
  await intent.enqueueSessionIntent(seam, { kind: 'rename', sessionId: 's1', title: '新名字' }, warn);

  const report = await replay(seam, async () => {
    throw apiError(404, 'not_found');
  });
  assert.equal(report.absent, 1);
  assert.equal(report.failed, 0, 'a 404 is not a failure to retry');
  assert.equal(report.outcomes[0].result, 'absent');
  assert.equal((await seam.pendingWrites()).length, 0, 'the intent left the queue');
  // The session itself is not tombstoned by a rename's 404: one spurious 404
  // must not hide a live conversation for ever. The row is the pre-intent one.
  const row = await host.get('sessions', 's1');
  assert.equal(row.deleted, 0, 'not a tombstone');
  assert.equal(row.title, '旧名字', 'the optimistic title was undone');
  assert.deepEqual(await seam.deletedSessions(), []);
  assert.equal((await seam.readSessions()).length, 1, 'still listed (the server list decides)');
});

test('404 on a delete: that IS the goal — tombstone, dequeue, no retry', async () => {
  const { seam } = await openStore();
  await seed(seam);
  const base = (await seam.readSession('s1')).session;
  await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);

  const report = await replay(seam, async () => {
    throw apiError(404, 'not_found');
  });
  assert.equal(report.absent, 1);
  assert.equal((await seam.pendingWrites()).length, 0);
  assert.deepEqual(await seam.deletedSessions(), ['s1']);
  assert.equal((await seam.readSessions()).length, 0);
});

/* ------------------------------------------- 5. 409: the service's name wins */

test('409 rename conflict: the server row is adopted, dequeued, not retried', async () => {
  const { seam } = await openStore();
  await seed(seam);
  await intent.enqueueSessionIntent(seam, { kind: 'rename', sessionId: 's1', title: '我的名字' }, warn);

  const report = await replay(seam, async () => {
    throw apiError(409, 'conflict', { session: { ...sessionRow(), title: '服务端的名字', rev: 7 } });
  });
  assert.equal(report.conflict, 1);
  assert.equal(report.outcomes[0].result, 'conflict');
  assert.equal(report.outcomes[0].row.title, '服务端的名字');
  assert.equal((await seam.pendingWrites()).length, 0);
  const row = (await seam.readSession('s1')).session;
  assert.equal(row.title, '服务端的名字', 'one authority: the service');
  assert.equal(row.rev, 7, "the service's envelope came with it");

  const again = await replay(seam, async () => assert.fail('a conflict must not retry'));
  assert.equal(again.attempted, 0);
});

/* ---------------------------------------------- 6. the queue outlives a kill */

test('restart: a new seam over the same database still has the queue', async () => {
  const first = await openStore();
  await seed(first.seam);
  await intent.enqueueSessionIntent(
    first.seam,
    { kind: 'pin', sessionId: 's1', pinned: true, pinnedAt: '2026-03-03T00:00:00.000Z' },
    warn,
  );
  // A "restart": a fresh seam (and a fresh `Outbox`) over the same storage —
  // nothing lives in the module's memory.
  const second = createMobileLocalSeam(first.storage);
  const [pending] = await second.pendingWrites();
  assert.equal(pending.kind, 'pin');
  assert.equal(pending.payload.pinned_at, '2026-03-03T00:00:00.000Z');
  assert.equal((await second.readSession('s1')).session.pinned_at, '2026-03-03T00:00:00.000Z');

  const sent = [];
  const report = await replay(second, async (request) => {
    sent.push(request);
    return { row: { ...sessionRow(), pinned_at: request.payload.pinned_at, rev: 8 } };
  });
  assert.equal(report.confirmed, 1);
  assert.equal(sent[0].kind, 'pin');
  assert.equal((await second.pendingWrites()).length, 0);
});

/* ------------------------------------- single authority + outstanding overlay */

test('settle: the service row wins, and intents still queued stay on top', async () => {
  const { seam } = await openStore();
  await seed(seam);
  // Rename first, then pin: the rename acks while the pin is still queued.
  const rename = await intent.enqueueSessionIntent(
    seam,
    { kind: 'rename', sessionId: 's1', title: '改名' },
    warn,
  );
  await intent.enqueueSessionIntent(
    seam,
    { kind: 'pin', sessionId: 's1', pinned: true, pinnedAt: '2026-04-04T00:00:00.000Z' },
    warn,
  );

  const row = await intent.settleSessionIntent(
    seam,
    {
      sessionId: 's1',
      localId: rename.local_id,
      // The server's row is a snapshot from *before* the pin was expressed: it
      // still says "unpinned". The local pin must survive it.
      serverRow: { ...sessionRow(), title: '改名', pinned_at: null, rev: 9 },
    },
    warn,
  );
  assert.equal(row.rev, 9, "the service's row is the base");
  assert.equal(row.title, '改名');
  assert.equal(
    row.pinned_at,
    '2026-04-04T00:00:00.000Z',
    'the still-queued pin is re-applied on top (one row, no second truth)',
  );
  const stored = (await seam.readSession('s1')).session;
  assert.equal(stored.pinned_at, '2026-04-04T00:00:00.000Z');
  assert.deepEqual((await seam.pendingWrites()).map((write) => write.kind), ['pin']);
});

test('a parked delete still hides its row (the deletion is not forgotten)', async () => {
  const { seam } = await openStore();
  await seed(seam);
  const base = (await seam.readSession('s1')).session;
  await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);
  assert.equal((await seam.readSessions()).length, 0);

  // Offline for long enough to spend the budget: `abandoned` is not `pending`,
  // yet the row must stay hidden — and it must stay in `deletedSessionState` so
  // a restart re-seeds the guard.
  await seam.parkWrite('delete:s1', new Error('network_error'));
  assert.equal((await seam.pendingWrites()).length, 0);
  assert.deepEqual(await seam.pendingDeletes(), ['s1'], 'a parked deletion is still a deletion');
  assert.equal((await seam.readSessions()).length, 0, 'no ghost row');
  assert.deepEqual((await seam.deletedSessions()), [], 'pending, so not a settled tombstone yet');

  // The next connection re-arms and it lands.
  assert.equal(await seam.rearmWrites(['delete']), 1);
  const report = await replay(seam, async () => ({ row: null }));
  assert.equal(report.confirmed, 1);
  assert.deepEqual(await seam.deletedSessions(), ['s1']);
  assert.equal((await seam.pendingWrites()).length, 0);
});

/* --------------------------------------------- 7. no local layer: no throws */

test('no local layer: every call is a no-op, never a throw', async () => {
  assert.equal(
    await intent.enqueueSessionIntent(null, { kind: 'rename', sessionId: 's1', title: 'x' }, warn),
    null,
  );
  assert.equal(
    await intent.enqueueSessionIntent(null, { kind: 'pin', sessionId: 's1', pinned: true }, warn),
    null,
  );
  assert.equal(await intent.settleSessionIntent(null, { sessionId: 's1', localId: 'x' }, warn), null);
  assert.equal(await intent.rollbackSessionIntent(null, 'x', new Error('offline'), warn), false);
  assert.equal(await intent.applyPendingOverlay(null, 's1', warn), null);
  assert.equal(await intent.sessionIntentBase(null, 's1'), null);
  assert.equal(intent.pendingOverlay([], 's1'), null);

  const report = await replayModule.replayPendingWrites({
    layer: null,
    warn,
    send: async () => assert.fail('nothing to send'),
    settle: async () => assert.fail('nothing to settle'),
  });
  assert.equal(report.attempted, 0);
  assert.equal(report.outcomes.length, 0);
});

/* ------------------------------------------------------ failure verdicts */

test('verdicts: what rolls back and what waits', () => {
  const verdict = (error) => intent.classifyWriteFailure(error);
  assert.equal(verdict(apiError(404, 'not_found')), 'gone');
  assert.equal(verdict(Object.assign(new Error('x'), { code: 'not_found' })), 'gone');
  assert.equal(verdict(apiError(409, 'conflict')), 'conflict');
  assert.equal(verdict(apiError(409, 'http_409')), 'conflict');
  assert.equal(verdict(apiError(0, 'network_error')), 'retry');
  assert.equal(verdict(apiError(503, 'unavailable')), 'retry');
  assert.equal(verdict(apiError(429, 'rate_limited')), 'retry');
  assert.equal(verdict(new Error('ConnectException')), 'retry', 'a bare transport error waits');
  assert.equal(verdict(Object.assign(new Error('x'), { code: 'aborted' })), 'pause');
  assert.equal(verdict(Object.assign(new Error('x'), { code: 'not_connected' })), 'pause');
  assert.equal(verdict(apiError(422, 'invalid_title')), 'permanent');
  assert.equal(verdict(apiError(501, 'rename_unsupported')), 'permanent');
  assert.equal(verdict(apiError(403, 'forbidden')), 'permanent');
  // The SDK's own getter wins for a status the table cannot classify.
  assert.equal(
    verdict(Object.assign(new Error('x'), { status: 418, retryable: true, code: 'teapot' })),
    'retry',
  );
  // A 409 body's row is read from any of the shapes the service/SDK produce.
  assert.equal(
    intent.authoritativeRowFrom(apiError(409, 'conflict', { session: { id: 's1' } })).id,
    's1',
  );
  assert.equal(
    intent.authoritativeRowFrom(apiError(409, 'conflict', { details: { session: { id: 's2' } } }))
      .id,
    's2',
  );
  assert.equal(intent.authoritativeRowFrom(apiError(409, 'conflict', {})), null);
});

test('a paused link costs no attempt (a sleeping phone must not exhaust itself)', async () => {
  const { seam } = await openStore();
  await seed(seam);
  await intent.enqueueSessionIntent(seam, { kind: 'rename', sessionId: 's1', title: '新名字' }, warn);

  const report = await replay(seam, async () => {
    throw Object.assign(new Error('paused'), { code: 'aborted' });
  });
  assert.equal(report.deferred, 1);
  assert.equal(report.failed, 0);
  const [pending] = await seam.pendingWrites();
  assert.equal(pending.attempts, 0, 'no attempt was spent');
  assert.equal(pending.next_retry_at, null);
});
