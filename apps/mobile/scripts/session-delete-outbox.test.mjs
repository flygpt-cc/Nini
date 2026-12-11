#!/usr/bin/env node
/**
 * T666 — deleting a session goes through the outbox, like rename and pin.
 *
 *   node apps/mobile/scripts/session-delete-outbox.test.mjs
 *
 * The five claims this pins, in the order a phone meets them:
 *
 *   1. **Offline is an outcome, not a failure.** The delete is journalled
 *      (`kind: 'delete'`, key `delete:<session id>`) and the row leaves the list
 *      immediately; nothing is sent, and nothing is lost.
 *   2. **The reconnect replays it.** One `DELETE` with the *same*
 *      `client_request_id`; the ack settles the tombstone and drains the body
 *      (`messages` + `parts` = 0).
 *   3. **A request that fails rolls back.** The stored row returns (titles,
 *      envelope) and the list shows it again — the same rule rename/pin use.
 *   4. **A second tap cannot duplicate the intent.** One outbox row, one key.
 *   5. **A frame cannot resurrect it.** `session.updated` / `message.created`
 *      for a deleted id are reverted by the guard the store runs for those ids.
 *
 * What is real: `MemoryStorage` (the reference `HostStorage`), the phone's real
 * write seam (`local/seam.ts`), the real delete/replay modules and the real
 * event projection (the frames are applied by the shipped `EventApplier`).
 * What is faked: the transport (`send` / `rebuild` callbacks) and the clock —
 * both are injected seams in the product code.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-delete-outbox-'));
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
  path.join(appRoot, 'src', 'local', 'delete.ts'),
  path.join(appRoot, 'src', 'local', 'replay.ts'),
  path.join(appRoot, 'src', 'local', 'view.ts'),
  path.join(appRoot, 'src', 'sync', 'projection.ts'),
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
const deleteModule = loadApp('local/delete.js');
const replayModule = loadApp('local/replay.js');
const viewModule = loadApp('local/view.js');
const { LocalProjection } = loadApp('sync/projection.js');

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
    account_id: ACCOUNT,
    rev: 3,
    server_seq: 9,
    deleted: 0,
    ...overrides,
  };
}

function messageRow(id, sessionId, at = '2026-01-01T00:00:01Z') {
  return {
    id,
    session: sessionId,
    session_id: sessionId,
    role: 'assistant',
    created_at: at,
    account_id: ACCOUNT,
    rev: 1,
    server_seq: 9,
    deleted: 0,
  };
}

function partRow(id, messageId, sessionId, text) {
  return {
    id,
    message_id: messageId,
    session_id: sessionId,
    type: 'text',
    text,
    account_id: ACCOUNT,
    rev: 1,
    server_seq: 9,
    deleted: 0,
  };
}

async function openStore() {
  const storage = new MemoryStorage();
  await storage.open(SCOPE);
  const seam = createMobileLocalSeam(storage);
  return { storage, seam, host: storage.for(HOST0) };
}

/** One session with two messages and two parts — a body worth deleting. */
async function seed(seam) {
  await seam.writeSession({
    session: sessionRow(),
    messages: [
      messageRow('m1', 's1'),
      messageRow('m2', 's1', '2026-01-01T00:00:02Z'),
    ],
    parts: [partRow('p1', 'm1', 's1', 'hello'), partRow('p2', 'm2', 's1', 'world')],
  });
  return (await seam.readSession('s1')).session;
}

function frame(seq, type, data, sessionId = 's1') {
  return { v: 1, seq, type, session: sessionId, data };
}

async function counts(host) {
  return {
    sessions: await host.count('sessions'),
    messages: await host.count('messages'),
    parts: await host.count('parts'),
    outbox: await host.count('outbox'),
  };
}

/* ------------------------------------------------- 1. offline → pending */

test('offline delete: the intent is durable, the row is gone, the body is kept', async () => {
  const { seam, host } = await openStore();
  const base = await seed(seam);
  assert.deepEqual(await counts(host), { sessions: 1, messages: 2, parts: 2, outbox: 0 });

  const intent = await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);
  assert.ok(intent, 'a delete with a local layer is always durable');
  assert.equal(intent.client_request_id, 'delete:s1', 'the key is derived from the target');
  assert.equal(intent.deduped, false);

  // The row leaves the list in the same step as the intent becomes durable.
  assert.equal((await seam.readSessions()).length, 0, 'no ghost row in the list');
  assert.equal((await host.get('sessions', 's1')).deleted, 1, 'the optimistic row is a tombstone');
  // The outbox holds the intent; nothing was sent (no transport here at all).
  assert.deepEqual(await seam.pendingDeletes(), ['s1']);
  assert.equal((await seam.pendingWrites()).length, 1);
  assert.equal((await seam.pendingWrites())[0].kind, 'delete');
  // The body is *kept* while pending: a rollback must be able to restore it.
  assert.equal(await host.count('messages'), 2);
  assert.equal(await host.count('parts'), 2);
  // A pending intent is not a settled deletion yet.
  assert.deepEqual(await seam.deletedSessions(), []);

  await seam.rejectWrite('delete:s1', 'test cleanup');
});

/* -------------------------------------- 2. reconnect → ack → cascade */

test('reconnect: one replay sends the key it was journalled under, ack drains the body', async () => {
  const { seam, host } = await openStore();
  const base = await seed(seam);
  await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);

  const sent = [];
  const report = await replayModule.replayPendingDeletes({
    layer: seam,
    warn,
    send: async (request) => {
      sent.push(request);
      // The real `DELETE` would land here; a 404 counts as success upstream.
    },
    settle: (sessionId) => deleteModule.settleSessionDelete(seam, sessionId, warn),
  });

  assert.deepEqual(report, { attempted: 1, confirmed: 1, failed: 0, skipped: 0 });
  assert.equal(sent.length, 1, 'exactly one DELETE');
  assert.equal(sent[0].client_request_id, 'delete:s1');
  assert.equal(sent[0].session_id, 's1');

  // The intent is settled: no pending work, a durable tombstone, an empty body.
  assert.deepEqual(await seam.pendingDeletes(), []);
  assert.equal((await seam.pendingWrites()).length, 0);
  assert.deepEqual(await seam.deletedSessions(), ['s1']);
  assert.equal((await host.get('sessions', 's1')).deleted, 1, 'the tombstone row is kept');
  assert.equal((await seam.readSessions()).length, 0);
  assert.equal((await host.loadSession('s1')).messages.length, 0, 'the transcript is gone');
  assert.equal(await host.count('messages'), 0);
  assert.equal(await host.count('parts'), 0);

  // And a second replay has nothing to do — the key cannot produce a second send.
  const again = await replayModule.replayPendingDeletes({
    layer: seam,
    warn,
    send: async () => assert.fail('a settled delete must never be re-sent'),
    settle: () => assert.fail('nothing to settle'),
  });
  assert.deepEqual(again, { attempted: 0, confirmed: 0, failed: 0, skipped: 0 });
});

test('reconnect: a replay that cannot land leaves the intent pending (no rollback)', async () => {
  const { seam, host } = await openStore();
  const base = await seed(seam);
  await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);

  const report = await replayModule.replayPendingDeletes({
    layer: seam,
    warn,
    send: async () => {
      throw new Error('network_error');
    },
    settle: () => assert.fail('a failed send must not settle'),
  });
  assert.deepEqual(report, { attempted: 1, confirmed: 0, failed: 1, skipped: 0 });
  // Still pending for the next hello; the row stays hidden, the body stays put.
  assert.deepEqual(await seam.pendingDeletes(), ['s1']);
  assert.equal((await seam.readSessions()).length, 0);
  assert.equal(await host.count('messages'), 2);
  await seam.rejectWrite('delete:s1', 'test cleanup');
});

/* ------------------------------------------ 3. failure → rollback, visible */

test('failure: the stored row is restored and the list shows it again', async () => {
  const { seam, host } = await openStore();
  const base = await seed(seam);
  await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);
  assert.equal((await seam.readSessions()).length, 0);

  const restored = await deleteModule.rollbackSessionDelete(seam, 's1', new Error('500'), warn);
  assert.equal(restored, true, 'the seam put its rollback target back');

  const rows = await seam.readSessions();
  assert.equal(rows.length, 1, 'the row is visible again');
  const row = await host.get('sessions', 's1');
  assert.equal(row.deleted, 0, 'not a tombstone');
  assert.equal(row.title, '旧名字', 'byte-exact title');
  assert.equal(row.rev, 3, 'the envelope survived');
  assert.deepEqual(await seam.pendingDeletes(), [], 'a failed intent is not pending');
  assert.equal(await host.count('messages'), 2, 'the body never left the phone');

  // The failed entry keeps the same key, so a retry is the same intent.
  const retry = await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);
  assert.equal(retry.client_request_id, 'delete:s1');
  assert.deepEqual(await seam.pendingDeletes(), ['s1']);
  assert.equal(await host.count('outbox'), 1, 'one row, not two');
  await seam.rejectWrite('delete:s1', 'test cleanup');
});

/* ------------------------------------------------- 4. repeat delete = one */

test('repeat delete: one outbox row and one unchanged client_request_id', async () => {
  const { seam, host } = await openStore();
  const base = await seed(seam);

  const first = await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);
  const second = await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);
  const third = await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);

  assert.equal(second.deduped, true);
  assert.equal(third.deduped, true);
  assert.equal(first.client_request_id, second.client_request_id);
  assert.equal(first.client_request_id, third.client_request_id);
  assert.equal(await host.count('outbox'), 1, 'no second intent');
  assert.deepEqual(await seam.pendingDeletes(), ['s1']);
  assert.equal((await seam.readSessions()).length, 0);
  await seam.rejectWrite('delete:s1', 'test cleanup');
});

/* ------------------------------- 5. a late frame cannot resurrect the body */

test('feed: a replayed session.updated / message.created cannot revive a deleted session', async () => {
  const { storage, seam, host } = await openStore();
  const base = await seed(seam);
  await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);
  await deleteModule.settleSessionDelete(seam, 's1', warn);
  assert.equal(await host.count('messages'), 0);

  // The real projection applies the frames — no fake write path.
  const projection = new LocalProjection({
    storage: host,
    accountId: ACCOUNT,
    rebuild: async () => ({ sessions: [], complete: false }),
    now: () => '2026-01-01T00:00:05.000Z',
    log: () => undefined,
  });
  await projection.start();

  assert.equal(
    await projection.feed(frame(1, 'session.updated', { session: sessionRow({ title: '复活' }) })),
    'applied',
  );
  assert.equal(
    await projection.feed(
      frame(2, 'message.created', { message: messageRow('m9', 's1', '2026-01-01T00:00:03Z') }),
    ),
    'applied',
  );
  // Proof the frame really landed in the cache (this is the defect being pinned)…
  assert.equal((await host.get('sessions', 's1')).deleted, 0, 'the frame un-tombstoned the row');
  assert.ok(await host.count('messages') > 0, 'the frame wrote text back');

  // …and this is what `StoreProvider.handleEvent` runs for such an id. The guard
  // does not ask the row (that is what the frame overwrote): the caller holds
  // the deletion, so the tombstone and the cascade are re-asserted.
  const state = await deleteModule.reassertDeletedSession(seam, 's1', {}, warn);
  assert.equal(state, 'deleted');
  assert.equal((await host.get('sessions', 's1')).deleted, 1);
  assert.equal(await host.count('messages'), 0);
  assert.equal(await host.count('parts'), 0);
  assert.equal((await seam.readSessions()).length, 0, 'no ghost row is openable');

  // A *pending* delete re-asserts the tombstone without draining the body (a
  // rollback must still be able to restore the conversation, and a purge cannot
  // be undone) — the same frame, the other half of the rule.
  const second = await openStore();
  const secondBase = await seed(second.seam);
  await deleteModule.enqueueSessionDelete(second.seam, 's1', secondBase, warn);
  const secondProjection = new LocalProjection({
    storage: second.host,
    accountId: ACCOUNT,
    rebuild: async () => ({ sessions: [], complete: false }),
    now: () => '2026-01-01T00:00:06.000Z',
    log: () => undefined,
  });
  await secondProjection.start();
  assert.equal(
    await secondProjection.feed(frame(1, 'session.updated', { session: sessionRow() })),
    'applied',
  );
  assert.equal((await second.host.get('sessions', 's1')).deleted, 0, 'the frame un-hid it');
  assert.equal(
    await deleteModule.reassertDeletedSession(second.seam, 's1', { pending: true }, warn),
    'pending',
  );
  assert.equal((await second.host.get('sessions', 's1')).deleted, 1);
  assert.equal(await second.host.count('messages'), 2, 'the body is kept while pending');
  // …and the rollback that follows still restores the row it promised.
  assert.equal(
    await deleteModule.rollbackSessionDelete(second.seam, 's1', new Error('500'), warn),
    true,
  );
  assert.equal((await second.seam.readSessions()).length, 1);

  await storage.close();
});

/* ------------------------------------------------------------ 6. the list */

test('list: a pending delete is hidden from readSessions and from a list back-fill', async () => {
  const { seam, host } = await openStore();
  const base = await seed(seam);
  await seam.writeSummaries([
    sessionRow({ id: 's2', title: '另一个' }),
  ]);
  assert.equal((await seam.readSessions()).length, 2);

  await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);
  // A reconnect re-reads the server's list (which still has the row, because the
  // delete has not landed): the back-fill must not un-hide it.
  const written = await seam.writeSummaries([
    sessionRow({ title: '服务端标题', updated_at: '2026-01-01T01:00:00Z' }),
  ]);
  assert.equal(written, 0, 'a pending delete is not overwritten by a page');
  const rows = await seam.readSessions();
  assert.deepEqual(rows.map((row) => row.id), ['s2']);

  await seam.rejectWrite('delete:s1', 'test cleanup');
  // After the rollback the row is readable again (nothing hides a live session).
  const back = await seam.readSessions();
  assert.deepEqual(back.map((row) => row.id).sort(), ['s1', 's2']);
  assert.equal(await host.count('sessions'), 2);
});

/* --------------------------------------------- 7. ids the store must hide */

test('deletedSessionState: pending and settled deletions, never a live row', async () => {
  const { seam } = await openStore();
  const base = await seed(seam);
  await seam.writeSession({ session: sessionRow({ id: 's2' }), messages: [], parts: [] });

  assert.deepEqual(await deleteModule.deletedSessionState(seam), {
    pending: [],
    settled: [],
    hidden: [],
  });
  await deleteModule.enqueueSessionDelete(seam, 's1', base, warn);
  assert.deepEqual(await deleteModule.deletedSessionState(seam), {
    pending: ['s1'],
    settled: [],
    hidden: ['s1'],
  });
  await deleteModule.settleSessionDelete(seam, 's1', warn);
  assert.deepEqual(await deleteModule.deletedSessionState(seam), {
    pending: [],
    settled: ['s1'],
    hidden: ['s1'],
  });
  const visible = viewModule.sessionsFromLocalRows(await seam.readSessions());
  assert.deepEqual(visible.map((row) => row.id), ['s2']);
});

/* ------------------------------------------------ 8. no layer is a no-op */

test('no local layer: every delete call is a no-op, never a throw', async () => {
  assert.equal(await deleteModule.enqueueSessionDelete(null, 's1', null, warn), null);
  assert.deepEqual(await deleteModule.settleSessionDelete(null, 's1', warn), {
    acknowledged: false,
    purged: { messages: 0, parts: 0 },
  });
  assert.equal(await deleteModule.rollbackSessionDelete(null, 's1', 'x', warn), false);
  assert.equal(await deleteModule.reassertDeletedSession(null, 's1', {}, warn), 'noop');
  assert.deepEqual(await deleteModule.deletedSessionState(null), {
    pending: [],
    settled: [],
    hidden: [],
  });
  assert.deepEqual(await replayModule.replayPendingDeletes({ layer: null, send: async () => 1, settle: async () => 1 }), {
    attempted: 0,
    confirmed: 0,
    failed: 0,
    skipped: 0,
  });
});
