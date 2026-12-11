#!/usr/bin/env node
/**
 * The phone's local event projection (T664) — acceptance test.
 *
 *   node apps/mobile/scripts/local-projection.test.mjs
 *
 * The three failures this pins, in the order they happen on a real phone:
 *
 *   1. **A gap must not freeze the cache.** The local cursor is at X, the
 *      server's replay window only starts at X+W. The first frame therefore
 *      arrives at X+W+1 — a gap. Before this slice the applier buffered it (and
 *      every frame after it) and the cache never moved again. The test drives
 *      that exact sequence and asserts the snapshot rebuild happens, the rows
 *      land, and the *next* live frame still applies.
 *   2. **Two gaps in a row must not rebuild for ever.** A snapshot that does
 *      not take the cursor past the gap is counted, and the projection stalls
 *      after the cap instead of hammering the service.
 *   3. **A rebuild must not overwrite an unconfirmed local write.** A pending
 *      outbox rename keeps the user's row; the server's snapshot title does not
 *      replace it until the write is acknowledged.
 *
 * What is real: `MemoryStorage` (the reference `HostStorage` implementation —
 * the same `commitEvents` + cursor contract as SQLite), the package's
 * `EventApplier`, and the phone's real write seam (`local/seam.ts`). What is
 * faked: the transport (`rebuild` callback) and the clock. Both are injected
 * seams in the product code — this process has no socket and no clock control.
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
 * Same escape hatch as `local-data.test.mjs`: another task may have unfinished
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-projection-'));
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
      paths: { '@nini/client-data': ['src/index.ts'] },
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

const clientData = require(path.join(buildRoot, 'index.js'));
const seamModule = loadApp('local/seam.js');
const projectionModule = loadApp('sync/projection.js');

const { HOST0, MemoryStorage } = clientData;
const { createMobileLocalSeam } = seamModule;
const { LocalProjection } = projectionModule;

const SCOPE = { server_id: 'srv-test', user_id: 'mobile', account_key: 'aaaaaaaaaaaaaaaa' };
const ACCOUNT = 'acct';

/* ------------------------------------------------------------------ helpers */

async function openStore() {
  const storage = new MemoryStorage();
  await storage.open(SCOPE);
  return storage;
}

function sessionRow(overrides = {}) {
  return {
    id: 's1',
    title: '服务端标题',
    cwd: '/tmp',
    model: 'test/model',
    status: 'idle',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    account_id: ACCOUNT,
    ...overrides,
  };
}

function messageRow(id, sessionId, at = '2026-01-01T00:00:01Z') {
  return {
    id,
    session: sessionId,
    role: 'assistant',
    created_at: at,
    account_id: ACCOUNT,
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
  };
}

function snapshot(source) {
  return {
    session_id: 's1',
    last_seq: 211,
    session: sessionRow({ title: source }),
    messages: [
      { ...messageRow('m1', 's1'), parts: [partRow('p1', 'm1', 's1', 'hello')] },
      { ...messageRow('m2', 's1', '2026-01-01T00:00:02Z'), parts: [partRow('p2', 'm2', 's1', 'world')] },
    ],
    parts: [],
  };
}

function rebuildResult(source, lastSeq = 211) {
  return {
    sessions: [sessionRow({ title: source })],
    snapshot: { ...snapshot(source), last_seq: lastSeq },
  };
}

function frame(seq, type, data, sessionId = 's1') {
  return { v: 1, seq, type, session: sessionId, data };
}

async function openProjection(storage, rebuild, options = {}) {
  const projection = new LocalProjection({
    storage: storage.for(HOST0),
    accountId: ACCOUNT,
    rebuild,
    now: () => '2026-01-01T00:00:00.000Z',
    log: options.log ?? (() => {}),
    ...options,
  });
  await projection.start();
  return projection;
}

async function count(storage, store) {
  return storage.for(HOST0).count(store);
}

/* ----------------------------------------------------- 1. gap → rebuild → live */

test('gap: a frame past the server window rebuilds, then live frames keep applying', async () => {
  const storage = await openStore();
  const host = storage.for(HOST0);
  // The local cursor is 10; the server only retains events after 210.
  await host.setCursor({ applied_seq: 10, persisted_seq: 10 });

  const calls = [];
  const logs = [];
  const projection = await openProjection(
    storage,
    async (request) => {
      calls.push(request);
      return rebuildResult('gap 后快照标题');
    },
    { log: (event) => logs.push(event) },
  );

  assert.equal(projection.appliedSeq, 10);

  // The first frame at 211 is a gap (11..210 are gone) — the freeze point.
  assert.equal(
    await projection.feed(frame(211, 'session.updated', { session: sessionRow({ title: '事件标题' }) })),
    'rebuilt',
  );

  assert.equal(calls.length, 1, 'exactly one rebuild');
  assert.deepEqual(calls[0].gap, { from: 11, to: 210 });
  assert.equal(calls[0].session_id, 's1');
  assert.equal(projection.appliedSeq, 211, 'the snapshot re-anchors the cursor');

  // Rows match the server: 1 session, 2 messages, 2 parts. No duplicates.
  assert.equal(await count(storage, 'sessions'), 1);
  assert.equal(await count(storage, 'messages'), 2);
  assert.equal(await count(storage, 'parts'), 2);
  assert.equal((await host.get('sessions', 's1')).title, 'gap 后快照标题');

  // The structured line carries old seq / new seq / row count.
  const rebuildLog = logs.find((entry) => entry.event === 'projection.rebuild');
  assert.ok(rebuildLog, JSON.stringify(logs));
  assert.equal(rebuildLog.old_seq, 10);
  assert.equal(rebuildLog.new_seq, 211);
  assert.equal(rebuildLog.rows, 5, 'session + 2 messages + 2 parts');
  assert.equal(rebuildLog.gap_from, 11);
  assert.equal(rebuildLog.gap_to, 210);

  // The *next* live frame must apply — the bug was that this never happened.
  assert.equal(
    await projection.feed(frame(212, 'message.created', { message: messageRow('m3', 's1') })),
    'applied',
  );
  assert.equal(projection.appliedSeq, 212);
  assert.equal(await count(storage, 'messages'), 3);

  // And a delta on a row the rebuild wrote merges into the stored text.
  assert.equal(
    await projection.feed(frame(213, 'part.delta', { part_id: 'p1', delta: '!' })),
    'applied',
  );
  assert.equal((await host.get('parts', 'p1')).text, 'hello!');

  await storage.close();
});

test('gap: the same snapshot twice is idempotent (no duplicate rows)', async () => {
  const storage = await openStore();
  const host = storage.for(HOST0);
  await host.setCursor({ applied_seq: 10, persisted_seq: 10 });
  const projection = await openProjection(storage, async () => rebuildResult('snapshot'));

  await projection.feed(frame(211, 'session.created', { session: sessionRow() }));
  assert.equal(projection.stats.rebuilds, 1);
  const before = {
    sessions: await count(storage, 'sessions'),
    messages: await count(storage, 'messages'),
    parts: await count(storage, 'parts'),
  };

  // Another gap, same server answer: a second rebuild must not double anything.
  await projection.feed(frame(260, 'message.created', { message: messageRow('m9', 's1') }));
  assert.equal(projection.stats.rebuilds, 2);
  assert.deepEqual(
    {
      sessions: await count(storage, 'sessions'),
      messages: await count(storage, 'messages'),
      parts: await count(storage, 'parts'),
    },
    before,
  );

  await storage.close();
});

/* ------------------------------------------------- 2. consecutive gaps must stop */

test('loop guard: two rebuilds without progress, the third gap stalls instead of rebuilding', async () => {
  const storage = await openStore();
  const host = storage.for(HOST0);
  await host.setCursor({ applied_seq: 10, persisted_seq: 10 });

  const logs = [];
  let calls = 0;
  const projection = await openProjection(
    storage,
    // A snapshot whose waterline never reaches the frame that revealed the gap:
    // the rebuild "succeeds" but cannot make the stream contiguous.
    async () => {
      calls += 1;
      return rebuildResult('stale snapshot', 211);
    },
    { log: (event) => logs.push(event) },
  );

  assert.equal(await projection.feed(frame(211, 'session.created', { session: sessionRow() })), 'rebuilt');
  assert.equal(calls, 1);

  assert.equal(await projection.feed(frame(260, 'message.created', { message: messageRow('m2', 's1') })), 'rebuilt');
  assert.equal(calls, 2);

  // Third consecutive gap: no third round trip.
  assert.equal(await projection.feed(frame(300, 'message.created', { message: messageRow('m3', 's1') })), 'stalled');
  assert.equal(calls, 2, 'the guard stopped the loop at the cap');
  assert.equal(projection.mode, 'stalled');
  assert.equal(projection.stats.consecutive_rebuilds, 2);

  const stalled = logs.find((entry) => entry.event === 'projection.stalled');
  assert.ok(stalled, JSON.stringify(logs));
  assert.equal(stalled.reason, 'rebuild-loop');
  assert.equal(stalled.rebuilds, 2);

  // While stalled, frames are not written (a later resume may try again).
  assert.equal(await projection.feed(frame(301, 'message.created', { message: messageRow('m4', 's1') })), 'stalled');
  assert.equal(calls, 2);

  // `resume()` gives the next foreground retry a fresh budget.
  projection.resume();
  assert.equal(projection.mode, 'live');
  assert.equal(await projection.feed(frame(400, 'message.created', { message: messageRow('m5', 's1') })), 'rebuilt');
  assert.equal(calls, 3);

  await storage.close();
});

/* ------------------------------------------- 3. pending outbox rows survive */

test('rebuild: a pending local rename is not overwritten by the snapshot', async () => {
  const storage = await openStore();
  const host = storage.for(HOST0);
  const seam = createMobileLocalSeam(storage);

  // The local cache already holds the session, and the user renamed it while
  // offline: the optimistic row + intent are durable, the server has not acked.
  await seam.writeSession({ session: sessionRow({ title: '旧标题' }), messages: [], parts: [] });
  const base = (await seam.readSession('s1')).session;
  const localTitle = '本地刚改的标题';
  await seam.enqueueWrite({
    kind: 'rename',
    local_id: 'rename:s1',
    session_id: 's1',
    client_request_id: 'rename:s1',
    payload: { title: localTitle },
    rows: [{ store: 'sessions', doc: { ...base, title: localTitle } }],
    base,
  });

  await host.setCursor({ applied_seq: 10, persisted_seq: 10 });
  const projection = await openProjection(storage, async () => rebuildResult('服务端没见过的标题'));

  assert.equal(await projection.feed(frame(211, 'session.created', { session: sessionRow() })), 'rebuilt');

  // The snapshot rows landed, but the pending rename still owns `sessions/s1`.
  assert.equal(await count(storage, 'messages'), 2);
  assert.equal((await seam.readSession('s1')).session.title, localTitle);
  assert.equal((await seam.pendingWrites()).length, 1, 'the outbox entry is untouched');

  // Once the server acks, the next rebuild is free to write the server's row.
  await seam.ackWrite('rename:s1', {
    rows: [{ store: 'sessions', doc: { ...sessionRow({ title: localTitle }), rev: 211 } }],
    server_id: 's1',
  });
  assert.equal((await seam.pendingWrites()).length, 0);

  await projection.feed(frame(260, 'message.created', { message: messageRow('m5', 's1') }));
  assert.equal(projection.stats.rebuilds, 2);
  assert.equal((await seam.readSession('s1')).session.title, '服务端没见过的标题');

  await storage.close();
});

/* ------------------------------------------------------ 4. cursor survives */

test('cursor: applied_seq is durable, so a restart resumes from the rebuild anchor', async () => {
  const storage = await openStore();
  const host = storage.for(HOST0);
  await host.setCursor({ applied_seq: 10, persisted_seq: 10 });

  const first = await openProjection(storage, async () => rebuildResult('一次重建'));
  await first.feed(frame(211, 'session.created', { session: sessionRow() }));
  await first.feed(frame(212, 'message.created', { message: messageRow('m6', 's1') }));
  assert.equal(first.appliedSeq, 212);

  // A new connection on the same database: no rebuild, the durable cursor, and
  // the next contiguous frame applies from disk.
  const calls = [];
  const restarted = await openProjection(storage, async (request) => {
    calls.push(request);
    return rebuildResult('不应发生');
  });
  assert.equal(restarted.appliedSeq, 212);
  assert.equal(
    await restarted.feed(frame(213, 'message.created', { message: messageRow('m7', 's1') })),
    'applied',
  );
  assert.equal(calls.length, 0);

  await storage.close();
});

/* ------------------------------------------------ 5. a failed rebuild recovers */

test('failure: a thrown rebuild leaves the applier live, and resume retries', async () => {
  const storage = await openStore();
  const host = storage.for(HOST0);
  await host.setCursor({ applied_seq: 10, persisted_seq: 10 });

  const logs = [];
  let calls = 0;
  const projection = await openProjection(
    storage,
    async () => {
      calls += 1;
      if (calls === 1) throw new Error('snapshot 503');
      return rebuildResult('重试成功');
    },
    { log: (event) => logs.push(event) },
  );

  await assert.rejects(
    () => projection.feed(frame(211, 'session.created', { session: sessionRow() })),
    /snapshot 503/,
  );
  assert.equal(projection.mode, 'stalled');
  assert.equal(projection.appliedSeq, 10, 'a failed rebuild changes nothing');
  const failed = logs.find((entry) => entry.event === 'projection.stalled');
  assert.ok(failed);
  assert.equal(failed.reason, 'rebuild-failed');
  assert.match(failed.error, /snapshot 503/);

  // An internal `rebuilding` mode would make every later frame `deferred` for
  // ever; the fix is that the failure path returns the applier to live.
  projection.resume();
  assert.equal(await projection.feed(frame(211, 'session.created', { session: sessionRow() })), 'rebuilt');
  assert.equal(projection.appliedSeq, 211);
  assert.equal(await projection.feed(frame(212, 'message.created', { message: messageRow('m8', 's1') })), 'applied');

  await storage.close();
});
