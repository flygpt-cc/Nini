#!/usr/bin/env node
/**
 * T728 / T737 parity on the phone — `local_state`, the `replicas` rules and I2.
 *
 *   node apps/mobile/scripts/retention-copy-states.test.mjs
 *
 * The Web/desktop layer owns the reference behaviour
 * (`packages/nini-client-data/src/composition/local-web.ts` + `application/
 * sync-policy.ts`). The phone has its own local layer (`src/local/retention.ts`)
 * but must implement the **same** semantics, not an approximation. What is
 * pinned here, against the real `SqliteStorage` and the real package plans:
 *
 *   1. `sessionBodyStats` fills `localState` from the session row, and **only**
 *      the exact string `'replicas'` counts (missing / deleted / dirty ⇒ live);
 *   2. the age pass **exempts** `replicas` (no other copy to refill from);
 *   3. the size pass drops `live` bodies **before** `replicas`, even when the
 *      replica is the older one (T728's comparison key: state → touch → id);
 *   4. **I2**: a `replicas` body is retired **with** its summary row, and the
 *      session leaves no live document behind (no ghost);
 *   5. a tombstone row keeps its row while its body may go (retention's rule);
 *   6. T737: a **bodyless non-core agent** row past the same retention is
 *      retired; without the agent directory nothing is deleted; a row with a
 *      body is never the summary plan's victim;
 *   7. offline cold start: a `replicas` row is readable from the database with
 *      no request, and a network back-fill never invents `local_state`.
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
const packageRoot = process.env.NINI_CLIENT_DATA_SRC
  ? path.resolve(process.env.NINI_CLIENT_DATA_SRC)
  : path.join(repoRoot, 'packages', 'nini-client-data');
const packageSrc = path.join(packageRoot, 'src');
const localSrc = path.join(appRoot, 'src', 'local');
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-copy-states-'));
process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

const files = [
  path.join(packageSrc, 'index.ts'),
  path.join(packageSrc, 'entries', 'sqlite-core.ts'),
  path.join(packageSrc, 'infrastructure', 'sqlite', 'executor-node.ts'),
  path.join(localSrc, 'scope.ts'),
  path.join(localSrc, 'retention.ts'),
  path.join(localSrc, 'seam.ts'),
  path.join(localSrc, 'view.ts'),
  path.join(localSrc, 'read.ts'),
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
        '@nini/client-data/sqlite-core': ['src/entries/sqlite-core.ts'],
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
writeFileSync(
  path.join(shim, 'sqlite-core.js'),
  `module.exports = require(${JSON.stringify(path.join(buildRoot, 'entries', 'sqlite-core.js'))});\n`,
);

const require = createRequire(import.meta.url);
const load = (relative) => require(path.join(buildRoot, relative));
const loadLocal = (name) =>
  require(path.join(outDir, 'build', path.relative(buildRootDir, localSrc), name));

const { NodeSqlExecutor } = load('infrastructure/sqlite/executor-node.js');
const { HOST0, SYNC_DEFAULT_MAX_BYTES } = load('index.js');
const { SqliteStorage } = load('entries/sqlite-core.js');

const scopeModule = loadLocal('scope.js');
const retentionModule = loadLocal('retention.js');
const seamModule = loadLocal('seam.js');
const readModule = loadLocal('read.js');
const viewModule = loadLocal('view.js');

/* ------------------------------------------------------------------ clock */

const NOW = Date.parse('2026-06-15T12:00:00Z');
/** 7.5 months before NOW — older than any supported retention (>= 3). */
const ANCIENT = '2025-11-01T00:00:00Z';
/** 5 days before NOW. */
const RECENT = '2026-06-10T00:00:00Z';
/** 10 days before NOW — inside retention, visibly older. */
const OLDER_RECENT = '2026-06-05T00:00:00Z';

/* ------------------------------------------------------------------ rows */

function sessionRow(id, updatedAt, extra = {}) {
  return {
    id,
    title: id,
    cwd: '/tmp',
    model: 'test/model',
    status: 'idle',
    created_at: '2025-01-01T00:00:00Z',
    updated_at: updatedAt,
    account_id: 'acct',
    rev: 1,
    server_seq: 0,
    deleted: 0,
    ...extra,
  };
}

function messageRow(id, sessionId, at, deleted = 0) {
  return {
    id,
    session_id: sessionId,
    role: 'user',
    created_at: at,
    updated_at: at,
    account_id: 'acct',
    rev: 1,
    server_seq: 0,
    deleted,
  };
}

function partRow(id, messageId, sessionId, text, seq, at = '2026-01-01T00:00:00Z', deleted = 0) {
  return {
    id,
    message_id: messageId,
    session_id: sessionId,
    type: 'text',
    text,
    part_seq: seq,
    created_at: at,
    updated_at: at,
    account_id: 'acct',
    rev: 1,
    server_seq: 0,
    deleted,
  };
}

/* -------------------------------------------------------------- fixtures */

let dbSeq = 0;

async function openStorage() {
  dbSeq += 1;
  const executor = new NodeSqlExecutor({ path: ':memory:' });
  const storage = new SqliteStorage({
    executor,
    searchScope: 'off',
    quotaBytes: SYNC_DEFAULT_MAX_BYTES,
  });
  await storage.open({
    server_id: `srv-copy-${dbSeq}`,
    user_id: 'mobile',
    account_key: scopeModule.mobileAccountScope(`srv-copy-${dbSeq}`).account_key,
  });
  return storage;
}

/** one session row (+ optional `extra`) and `count` messages with one part each. */
async function seedSession(storage, id, updatedAt, count = 2, extra = {}) {
  const view = storage.for(HOST0);
  await view.put('sessions', [sessionRow(id, updatedAt, extra)]);
  const messages = [];
  const parts = [];
  for (let i = 1; i <= count; i += 1) {
    messages.push(messageRow(`${id}-m${i}`, id, updatedAt));
    parts.push(partRow(`${id}-p${i}`, `${id}-m${i}`, id, `${id} body ${i}`, i, updatedAt));
  }
  if (messages.length > 0) {
    await view.put('messages', messages);
    await view.put('parts', parts);
  }
  return { messages, parts };
}

const quiet = () => undefined;

async function bodyStats(storage) {
  return retentionModule.sessionBodyStats(storage.for(HOST0));
}

async function sessionDocument(storage, id) {
  return storage.for(HOST0).get('sessions', id);
}

async function rowsOf(storage, store, sessionId) {
  return storage.for(HOST0).scan(store, { equals: { session_id: sessionId } });
}

/* ------------------------------------------------ 1. localState is filled */

test('stats: localState is filled only for an exact `replicas`, anything else is live', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST0);
  await seedSession(storage, 's-replica', RECENT, 1, { local_state: 'replicas' });
  await seedSession(storage, 's-live', RECENT, 1, { local_state: 'live' });
  await seedSession(storage, 's-missing', RECENT, 1);
  await seedSession(storage, 's-dirty', RECENT, 1, { local_state: 'stale' });
  await seedSession(storage, 's-tomb', RECENT, 1, { local_state: 'replicas', deleted: 1 });

  const stats = await bodyStats(storage);
  const byId = new Map(stats.map((stat) => [stat.sessionId, stat]));
  assert.equal(byId.get('s-replica').localState, 'replicas');
  assert.equal(byId.get('s-live').localState, undefined);
  assert.equal(byId.get('s-missing').localState, undefined);
  assert.equal(byId.get('s-dirty').localState, undefined, 'a dirty value must degrade to live');
  assert.equal(
    byId.get('s-tomb').localState,
    undefined,
    'a tombstone row does not claim the replica exemption',
  );
  await storage.close();
});

/* ------------------------------------------------- 2. age exempts replicas */

test('sweep: the age rule skips `replicas` (no other copy to refill from)', async () => {
  const storage = await openStorage();
  await seedSession(storage, 's-replica-old', ANCIENT, 1, { local_state: 'replicas' });
  await seedSession(storage, 's-live-old', ANCIENT, 1, {});

  const report = await retentionModule.runMobileRetention({
    view: storage.for(HOST0),
    retention: 6,
    nowMs: NOW,
    log: quiet,
  });

  assert.deepEqual(report.evicted, ['s-live-old'], 'only the live row ages out');
  assert.equal(report.reasons['s-live-old'], 'retention');
  assert.equal((await rowsOf(storage, 'messages', 's-live-old')).length, 0);
  assert.equal(
    (await rowsOf(storage, 'messages', 's-replica-old')).length,
    1,
    'the only copy is still there',
  );
  assert.ok(await sessionDocument(storage, 's-replica-old'));
  await storage.close();
});

/* ------------------------------------- 3. size drops live before replicas */

test('sweep: the size pass takes a newer live body before an older replica', async () => {
  const storage = await openStorage();
  // The replica is the OLDER row (it would lose a pure touch-order race).
  await seedSession(storage, 's-replica', OLDER_RECENT, 2, { local_state: 'replicas' });
  await seedSession(storage, 's-live', RECENT, 2, {});
  const stats = await bodyStats(storage);
  const byId = new Map(stats.map((stat) => [stat.sessionId, stat]));
  const liveBytes = byId.get('s-live').bytes;
  const replicaBytes = byId.get('s-replica').bytes;

  // The cap fits the replica only: the plan must spend the live body first.
  const cap = replicaBytes;
  assert.ok(liveBytes + replicaBytes > cap, 'the cap is really exceeded');

  const report = await retentionModule.runMobileRetention({
    view: storage.for(HOST0),
    retention: 'permanent', // no age interference: this is the size pass alone
    policy: { maxBytes: cap },
    nowMs: NOW,
    log: quiet,
  });

  assert.deepEqual(report.evicted, ['s-live'], 'state beats touch time');
  assert.equal(report.reasons['s-live'], 'bytes');
  assert.equal((await rowsOf(storage, 'messages', 's-live')).length, 0);
  assert.equal((await rowsOf(storage, 'messages', 's-replica')).length, 2, 'the copy survives');
  await storage.close();
});

/* --------------------------------------------------------------- 4. I2 */

test('I2: an evicted `replicas` body takes its summary row with it — no ghost', async () => {
  const storage = await openStorage();
  const layer = seamModule.createMobileLocalSeam(storage);
  await seedSession(storage, 's-copy', RECENT, 2, { local_state: 'replicas' });

  const report = await retentionModule.runMobileRetention({
    view: storage.for(HOST0),
    retention: 6,
    policy: { maxBytes: 1 }, // force the size pass onto the replica
    nowMs: NOW,
    log: quiet,
  });

  assert.deepEqual(report.evicted, ['s-copy']);
  const view = storage.for(HOST0);
  assert.equal(
    await view.get('sessions', 's-copy'),
    undefined,
    'the row must not outlive its only copy',
  );
  assert.equal((await rowsOf(storage, 'messages', 's-copy')).length, 0);
  assert.equal((await rowsOf(storage, 'parts', 's-copy')).length, 0);
  // And the read path agrees: nothing to open, no half state.
  assert.equal(await readModule.readLocalSession({ layer }, 's-copy'), null);
  assert.equal(report.log.summaries, 0);
  await storage.close();
});

test('tombstones: a `replicas` sweep keeps deleted rows (their retention is 7d + 4096)', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST0);
  await view.put('sessions', [sessionRow('s-t', RECENT, { local_state: 'replicas' })]);
  await view.put('messages', [
    messageRow('s-t-live', 's-t', RECENT),
    messageRow('s-t-dead', 's-t', ANCIENT, 1),
  ]);
  await view.put('parts', [
    partRow('s-t-live-p', 's-t-live', 's-t', 'live text', 1, RECENT),
    partRow('s-t-dead-p', 's-t-dead', 's-t', 'dead text', 1, ANCIENT, 1),
  ]);

  const report = await retentionModule.runMobileRetention({
    view,
    retention: 6,
    policy: { maxBytes: 1 },
    nowMs: NOW,
    log: quiet,
  });
  assert.deepEqual(report.evicted, ['s-t']);
  const messages = await view.scan('messages', {
    equals: { session_id: 's-t' },
    includeDeleted: true,
  });
  assert.deepEqual(messages.map((row) => row.id), ['s-t-dead']);
  // I2 deleted the summary row (the replica's value is the body) — the
  // tombstoned message is the durable deletion record and stays.
  assert.equal(await view.get('sessions', 's-t'), undefined);
  await storage.close();
});

/* ------------------------------------- 6. T737 bodyless agent summary rows */

function summaryRow(id, clocks, extra = {}) {
  return {
    id,
    title: id,
    cwd: '/tmp',
    model: 'test/model',
    status: 'idle',
    created_at: '2025-01-01T00:00:00Z',
    account_id: 'acct',
    rev: 1,
    server_seq: 0,
    deleted: 0,
    ...clocks,
    ...extra,
  };
}

test('T737: a bodyless non-core agent row past retention is retired (same 6 months)', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST0);
  const classes = { nonCore: new Set(['agent-x']) };
  await view.put('sessions', [
    // agent row, no body: `last_seen_at` wins over a freshly-bumped `updated_at`
    summaryRow('s-agent-old', { last_seen_at: ANCIENT, updated_at: RECENT }, { agent: 'agent-x' }),
    // agent row, no body, only `updated_at`: the fallback clock
    summaryRow('s-agent-fallback', { updated_at: ANCIENT }, { agent: 'agent-x' }),
    // agent row with no clock at all: never deleted ("unknown age")
    summaryRow('s-agent-noclock', {}, { agent: 'agent-x' }),
    // core row, no body: the summary plan must not touch it
    summaryRow('s-core-old', { last_seen_at: ANCIENT }, { agent: 'nini' }),
  ]);

  const report = await retentionModule.runMobileRetention({
    view,
    retention: 6,
    agentClasses: classes,
    nowMs: NOW,
    log: quiet,
  });

  assert.deepEqual(report.summaries, ['s-agent-fallback', 's-agent-old']);
  assert.equal(report.reasons['s-agent-old'], 'empty-agent-summary');
  assert.equal(await view.get('sessions', 's-agent-old'), undefined);
  assert.equal(await view.get('sessions', 's-agent-fallback'), undefined);
  assert.ok(await view.get('sessions', 's-agent-noclock'), 'no clock ⇒ never');
  assert.ok(await view.get('sessions', 's-core-old'), 'core rows are not ours to delete');
  await storage.close();
});

test('T737: without the agent directory nothing is summarily deleted', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST0);
  await view.put('sessions', [
    summaryRow('s-agent-old', { last_seen_at: ANCIENT }, { agent: 'agent-x' }),
  ]);

  const report = await retentionModule.runMobileRetention({
    view,
    retention: 6,
    nowMs: NOW,
    log: quiet,
  });
  assert.deepEqual(report.summaries, []);
  assert.ok(await view.get('sessions', 's-agent-old'), 'unknown directory ⇒ keep');
  await storage.close();
});

test('T737: a row with a body is T728\'s, never the summary plan\'s victim', async () => {
  const storage = await openStorage();
  // An ancient agent row WITH a body: the age pass evicts the body but keeps the
  // summary (a live row refills on open). The summary pass must skip it.
  await seedSession(storage, 's-agent-body', ANCIENT, 1, { agent: 'agent-x' });
  const classes = { nonCore: new Set(['agent-x']) };

  const report = await retentionModule.runMobileRetention({
    view: storage.for(HOST0),
    retention: 6,
    agentClasses: classes,
    nowMs: NOW,
    log: quiet,
  });
  assert.deepEqual(report.evicted, ['s-agent-body']);
  assert.deepEqual(report.summaries, []);
  assert.ok(
    await sessionDocument(storage, 's-agent-body'),
    'the summary the list renders stays (body refills on open)',
  );
  assert.equal((await rowsOf(storage, 'messages', 's-agent-body')).length, 0);
  await storage.close();
});

test('T737: `permanent` turns the summary clock off too', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST0);
  await view.put('sessions', [
    summaryRow('s-agent-old', { last_seen_at: ANCIENT }, { agent: 'agent-x' }),
  ]);
  const report = await retentionModule.runMobileRetention({
    view,
    retention: 'permanent',
    agentClasses: { nonCore: new Set(['agent-x']) },
    nowMs: NOW,
    log: quiet,
  });
  assert.deepEqual(report.summaries, []);
  assert.ok(await view.get('sessions', 's-agent-old'));
  await storage.close();
});

/* ------------------------------- 7. offline cold start + no invented state */

test('offline: a `replicas` row is readable from the database, with no request', async () => {
  const storage = await openStorage();
  const layer = seamModule.createMobileLocalSeam(storage);
  const seeded = await seedSession(storage, 's-offline', RECENT, 2, {
    local_state: 'replicas',
    truncated: true,
  });

  // No transport exists in this test at all: the whole point is that the phone
  // reads its own row (this is what a cold start on a dead network does).
  const hit = await readModule.readLocalSession({ layer }, 's-offline');
  assert.ok(hit, 'a local hit');
  assert.equal(hit.history.messages.length, seeded.messages.length);
  assert.equal(hit.history.session.local_state, 'replicas');
  assert.equal(hit.history.session.truncated, true);

  // The list half keeps it too.
  const rows = await readModule.readLocalSessionRows({ layer });
  const row = rows.find((entry) => entry.id === 's-offline');
  assert.equal(row.local_state, 'replicas');
  await storage.close();
});

test('offline: a network back-fill never invents `local_state`', async () => {
  const storage = await openStorage();
  const layer = seamModule.createMobileLocalSeam(storage);
  const session = viewModule.sessionFromLocalRow(sessionRow('s-net', RECENT));
  const messages = [
    { id: 's-net-m1', session: 's-net', role: 'user', created_at: RECENT, parts: [] },
  ];
  await readModule.backfillLocalSession({ layer }, { session, messages });
  const stored = await storage.for(HOST0).get('sessions', 's-net');
  assert.equal('local_state' in stored, false, 'the wire row has no copy state to store');
  assert.equal('truncated' in stored, false);
  await storage.close();
});
