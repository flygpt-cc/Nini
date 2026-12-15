#!/usr/bin/env node
/**
 * T665 — the phone's local retention (淘汰 / 保留期), acceptance test.
 *
 *   node apps/mobile/scripts/retention-mobile.test.mjs
 *
 * What is real and what is faked:
 *
 *   - **real**: `SqliteStorage` (the same class the phone opens), the mobile
 *     seam, `readLocalSession` / `backfillLocalSession`, and the **package's**
 *     retention policy + eviction plan (`sync-policy`). The eviction decision
 *     asserted here is the one that ships.
 *   - **faked**: only the settings store (a two-line AsyncStorage stand-in) and
 *     the clock (`nowMs`), which is exactly what makes a retention test
 *     deterministic.
 *
 * The five product rules this file pins:
 *
 *   1. the default is 6 months, and `< 3` is **rejected** — never silently 3;
 *   2. `permanent` turns off the age rule, the size cap still applies;
 *   3. the size cap evicts **whole sessions** (oldest first), never half;
 *   4. reopening an evicted session hydrates from the service with the right
 *      row count and **no duplicate rows**;
 *   5. tombstone rows are not touched by a cache sweep (their 7-day + 4096
 *      `applied_seq` retention is a different rule).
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-retention-'));
process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

/**
 * Only the entry points are listed (tsc follows their imports): the retention
 * module plus the read/write seam the hydrate test drives for real.
 */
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

/** The compiled files `require('@nini/client-data')`: point at the build. */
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
const { HOST0, SYNC_DEFAULT_MAX_BYTES, SYNC_DEFAULT_RETENTION_MONTHS } = load('index.js');
const { SqliteStorage } = load('entries/sqlite-core.js');

const scopeModule = loadLocal('scope.js');
const retentionModule = loadLocal('retention.js');
const seamModule = loadLocal('seam.js');
const readModule = loadLocal('read.js');
const viewModule = loadLocal('view.js');

/* ------------------------------------------------------------------ clock */

/** One fixed instant for every age assertion (2026-06-15 12:00 UTC). */
const NOW = Date.parse('2026-06-15T12:00:00Z');
/** 7.5 months before NOW — older than any supported retention (>= 3). */
const ANCIENT = '2025-11-01T00:00:00Z';
/** 5 days before NOW — inside every supported retention. */
const RECENT = '2026-06-10T00:00:00Z';
/** 10 days before NOW — also inside retention, but visibly older (eviction order). */
const OLDER_RECENT = '2026-06-05T00:00:00Z';

/* ------------------------------------------------------------------ rows */

function sessionRow(id, updatedAt, deleted = 0) {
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
    deleted,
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

/** A real `SqliteStorage` over an in-memory node:sqlite (no native modules). */
async function openStorage() {
  dbSeq += 1;
  const executor = new NodeSqlExecutor({ path: ':memory:' });
  const storage = new SqliteStorage({
    executor,
    // Search is orthogonal to retention; off keeps the fixture statements small.
    searchScope: 'off',
    quotaBytes: SYNC_DEFAULT_MAX_BYTES,
  });
  await storage.open({
    server_id: `srv-retention-${dbSeq}`,
    user_id: 'mobile',
    account_key: scopeModule.mobileAccountScope(`srv-retention-${dbSeq}`).account_key,
  });
  return storage;
}

/** one session + `count` messages, each with one text part. */
async function seedSession(storage, id, updatedAt, count = 2) {
  const view = storage.for(HOST0);
  await view.put('sessions', [sessionRow(id, updatedAt)]);
  const messages = [];
  const parts = [];
  for (let i = 1; i <= count; i += 1) {
    messages.push(messageRow(`${id}-m${i}`, id, updatedAt));
    parts.push(partRow(`${id}-p${i}`, `${id}-m${i}`, id, `${id} body ${i}`, i, updatedAt));
  }
  await view.put('messages', messages);
  await view.put('parts', parts);
  return { messages, parts };
}

function captureLogs() {
  const records = [];
  return { records, log: (record) => records.push(record) };
}

async function sizesOf(storage) {
  const stats = await retentionModule.sessionBodyStats(storage.for(HOST0));
  const byId = new Map(stats.map((stat) => [stat.sessionId, stat]));
  return { stats, byId, total: stats.reduce((sum, stat) => sum + stat.bytes, 0) };
}

/* ------------------------------------------------------------- settings */

test('settings: default is 6 months (the package number)', async () => {
  assert.equal(SYNC_DEFAULT_RETENTION_MONTHS, 6);
  assert.equal(retentionModule.MOBILE_RETENTION_DEFAULT_MONTHS, 6);

  const read = await retentionModule.readRetentionSetting(null);
  assert.deepEqual(read, { retention: 6, fallback: null, configured: false });

  const parsed = retentionModule.parseRetentionSetting(undefined);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.retention, 6);
  assert.equal(parsed.fallback, 'empty');
});

test('settings: < 3 months is REJECTED, never silently 3', async () => {
  for (const raw of [1, 2, '1', '2', 2.9]) {
    const parsed = retentionModule.parseRetentionSetting(raw);
    assert.equal(parsed.ok, false, `${String(raw)} must be rejected`);
    assert.equal(parsed.reason, 'below-min');
    assert.equal(parsed.minimum, 3);
    assert.equal('retention' in parsed, false, 'a reject carries no retention value to use');
    assert.notEqual(parsed.retention, 3);
  }

  // 3 is the floor and is accepted; 4 is accepted; permanent is accepted.
  assert.deepEqual(retentionModule.parseRetentionSetting(3), {
    ok: true,
    retention: 3,
    fallback: null,
  });
  assert.equal(retentionModule.parseRetentionSetting('4').retention, 4);
  assert.deepEqual(retentionModule.parseRetentionSetting('permanent'), {
    ok: true,
    retention: 'permanent',
    fallback: null,
  });

  // A stored value below the floor falls back to the default (6), not to 3,
  // and says so — the user never chose 3.
  const store = { getItem: async () => '1', setItem: async () => undefined };
  const stored = await retentionModule.readRetentionSetting(store);
  assert.equal(stored.retention, 6);
  assert.equal(stored.retention === 3, false);
  assert.equal(stored.fallback, 'invalid');
  assert.equal(stored.configured, true);

  // Saving a rejected value writes nothing.
  let writes = 0;
  const saved = await retentionModule.saveRetentionSetting(2, {
    getItem: async () => null,
    setItem: async () => {
      writes += 1;
    },
  });
  assert.equal(saved.ok, false);
  assert.equal(writes, 0, 'a rejected value must not be persisted');
});

/* ---------------------------------------------------------- 6-month sweep */

test('sweep: 6 months evicts the old session, keeps the recent one and its rows', async () => {
  const storage = await openStorage();
  await seedSession(storage, 's-old', ANCIENT, 2);
  await seedSession(storage, 's-new', RECENT, 2);
  const { log, records } = captureLogs();

  const read = await retentionModule.readRetentionSetting(null);
  const report = await retentionModule.runMobileRetention({
    view: storage.for(HOST0),
    retention: read.retention,
    nowMs: NOW,
    log,
  });

  assert.deepEqual(report.evicted, ['s-old']);
  assert.equal(report.reasons['s-old'], 'retention');
  assert.equal(report.sessions, 1);
  assert.ok(report.bytesFreed > 0, 'the freed byte count is reported');
  assert.equal(report.policy.retentionMonths, 6);
  assert.equal(report.policy.maxBytes, SYNC_DEFAULT_MAX_BYTES);

  // The recent session is untouched (whole body still there).
  const kept = await storage.for(HOST0).loadSession('s-new');
  assert.equal(kept.messages.length, 2);
  assert.equal(kept.parts.length, 2);

  // The evicted session keeps its row (the list still renders) but has no body.
  const gone = await storage.for(HOST0).loadSession('s-old');
  assert.equal(gone.session.id, 's-old');
  assert.equal(gone.messages.length, 0);
  assert.equal(gone.parts.length, 0);

  // Exactly one structured line, carrying count / bytes / policy.
  assert.equal(records.length, 1);
  const line = JSON.parse(retentionModule.retentionLogLine(records[0]));
  assert.equal(line.event, 'retention.sweep');
  assert.equal(line.sessions, 1);
  assert.equal(line.bytesFreed, report.bytesFreed);
  assert.deepEqual(line.reasons, { 's-old': 'retention' });
  assert.equal(line.policy.retentionMonths, 6);
  assert.equal(line.policy.maxBytes, SYNC_DEFAULT_MAX_BYTES);
  assert.ok(line.retentionCutoff, 'permanent is the only value without a cutoff');

  await storage.close();
});

/* --------------------------------------------------------------- preview */

test('preview: same planner estimate as the sweep, and deletes NOTHING', async () => {
  const storage = await openStorage();
  await seedSession(storage, 's-old', ANCIENT, 2);
  await seedSession(storage, 's-new', RECENT, 2);
  const before = await sizesOf(storage);

  // Age preview: same plan as `runMobileRetention`, no write.
  const preview = await retentionModule.previewMobileRetention({
    view: storage.for(HOST0),
    retention: 6,
    nowMs: NOW,
  });
  assert.deepEqual(preview.evicted, ['s-old']);
  assert.equal(preview.reasons['s-old'], 'retention');
  assert.equal(preview.sessions, 1);
  assert.equal(preview.bytesFreed, before.byId.get('s-old').bytes);
  // Read-only: every row still present, nothing logged or removed.
  const after = await sizesOf(storage);
  assert.equal(after.total, before.total);
  assert.equal((await storage.for(HOST0).loadSession('s-old')).messages.length, 2);
  assert.equal(preview.log, undefined, 'a preview has no sweep log side effect');

  // Size preview obeys the same cap/reserve rules.
  const capPreview = await retentionModule.previewMobileRetention({
    view: storage.for(HOST0),
    retention: 'permanent',
    policy: { maxBytes: before.byId.get('s-new').bytes + 1 },
    nowMs: NOW,
  });
  assert.deepEqual(capPreview.evicted, ['s-old']);
  assert.equal(capPreview.reasons['s-old'], 'bytes');
  assert.equal(capPreview.bytesFreed, preview.bytesFreed);

  // Actual sweep agrees with the estimate (same policy + planner).
  const report = await retentionModule.runMobileRetention({
    view: storage.for(HOST0),
    retention: 6,
    nowMs: NOW,
    log: () => undefined,
  });
  assert.deepEqual(report.evicted, preview.evicted);
  assert.equal(report.bytesFreed, preview.bytesFreed);
  assert.equal(report.sessions, preview.sessions);

  // Null view previews as nothing to do, never throws.
  const empty = await retentionModule.previewMobileRetention({
    view: null,
    retention: 6,
    nowMs: NOW,
  });
  assert.equal(empty.sessions, 0);
  assert.equal(empty.bytesFreed, 0);
  assert.deepEqual(empty.evicted, []);

  await storage.close();
});

/* ------------------------------------------------------------ permanent */

test('sweep: permanent turns off the age rule, the size cap still evicts', async () => {
  const storage = await openStorage();
  await seedSession(storage, 's-old', ANCIENT, 2);
  await seedSession(storage, 's-new', RECENT, 2);
  const { byId } = await sizesOf(storage);

  // 1) permanent, roomy cap: nothing goes, however old the body is.
  const ageLess = await retentionModule.runMobileRetention({
    view: storage.for(HOST0),
    retention: 'permanent',
    nowMs: NOW,
    log: () => undefined,
  });
  assert.deepEqual(ageLess.evicted, []);
  assert.equal(ageLess.log.retentionCutoff, null);
  assert.equal(
    (await storage.for(HOST0).loadSession('s-old')).messages.length,
    2,
    'permanent keeps an old body when the cache fits',
  );

  // 2) permanent, cap fits only the newer session: the oldest goes on size.
  const cap = byId.get('s-new').bytes + 1;
  const sizeCapped = await retentionModule.runMobileRetention({
    view: storage.for(HOST0),
    retention: 'permanent',
    policy: { maxBytes: cap },
    nowMs: NOW,
    log: () => undefined,
  });
  assert.deepEqual(sizeCapped.evicted, ['s-old']);
  assert.equal(sizeCapped.reasons['s-old'], 'bytes', 'size pressure, not age');
  assert.equal(sizeCapped.policy.maxBytes, cap);
  assert.equal(sizeCapped.policy.retentionMonths, 'permanent');
  assert.equal((await storage.for(HOST0).loadSession('s-old')).messages.length, 0);
  assert.equal((await storage.for(HOST0).loadSession('s-new')).messages.length, 2);

  await storage.close();
});

/* ------------------------------------------------------------- size cap */

test('sweep: the size cap evicts WHOLE sessions (oldest first), never half', async () => {
  const storage = await openStorage();
  await seedSession(storage, 's-a', OLDER_RECENT, 3);
  await seedSession(storage, 's-b', RECENT, 3);
  const { byId } = await sizesOf(storage);

  // A cap that only fits the newer session forces the older one out.
  const cap = byId.get('s-b').bytes + 1;
  assert.ok(byId.get('s-a').bytes + byId.get('s-b').bytes > cap, 'the cap is really exceeded');

  const report = await retentionModule.runMobileRetention({
    view: storage.for(HOST0),
    retention: 6,
    policy: { maxBytes: cap },
    nowMs: NOW,
    log: () => undefined,
  });
  assert.deepEqual(report.evicted, ['s-a']);
  assert.equal(report.reasons['s-a'], 'bytes');

  // Whole, not half: the evicted session has ZERO rows left, the survivor all 3.
  const view = storage.for(HOST0);
  const evictedMessages = await view.scan('messages', { equals: { session_id: 's-a' } });
  const evictedParts = await view.scan('parts', { equals: { session_id: 's-a' } });
  assert.equal(evictedMessages.length, 0, 'no half a transcript may survive');
  assert.equal(evictedParts.length, 0);
  const survivor = await view.loadSession('s-b');
  assert.equal(survivor.messages.length, 3);
  assert.equal(survivor.parts.length, 3);

  await storage.close();
});

/* --------------------------------------------------------------- hydrate */

test('hydrate: reopening an evicted session refills it with the right rows, no duplicates', async () => {
  const storage = await openStorage();
  const layer = seamModule.createMobileLocalSeam(storage);
  const { messages, parts } = await seedSession(storage, 's-h', RECENT, 3);

  // Smallest cap possible ⇒ the body is evicted on the size pass.
  await retentionModule.runMobileRetention({
    view: storage.for(HOST0),
    retention: 6,
    policy: { maxBytes: 1 },
    nowMs: NOW,
    log: () => undefined,
  });

  // Reopen: the cache has the session row but no body ⇒ a MISS, not an empty
  // conversation. `readLocalSession` answers `null` and the caller goes to the
  // network (hydrate).
  assert.equal(await readModule.readLocalSession({ layer }, 's-h'), null);

  // Two hydrate passes of the SAME network answer (a reconnect, a retry) must
  // leave exactly one row per id: `put` is keyed by `docKey`.
  const session = viewModule.sessionFromLocalRow(
    sessionRow('s-h', RECENT),
  );
  const networkMessages = messages.map((row) => ({
    id: row.id,
    session: 's-h',
    role: 'user',
    created_at: row.created_at,
    parts: parts
      .filter((part) => part.message_id === row.id)
      .map((part) => ({ id: part.id, message_id: part.message_id, type: 'text', text: part.text })),
  }));
  for (let pass = 0; pass < 2; pass += 1) {
    await readModule.backfillLocalSession({ layer }, { session, messages: networkMessages });
  }

  const hit = await readModule.readLocalSession({ layer }, 's-h');
  assert.ok(hit, 'the hydrated session reads as a hit');
  assert.equal(hit.history.messages.length, 3, 'right row count after hydrate');
  assert.equal(hit.history.messages[0].parts.length, 1);

  // No duplicate rows in storage either (the count, not just the view).
  const view = storage.for(HOST0);
  const storedMessages = await view.scan('messages', { equals: { session_id: 's-h' } });
  const storedParts = await view.scan('parts', { equals: { session_id: 's-h' } });
  assert.equal(storedMessages.length, 3);
  assert.equal(new Set(storedMessages.map((row) => row.id)).size, 3);
  assert.equal(storedParts.length, 3);
  assert.equal(new Set(storedParts.map((row) => row.id)).size, 3);

  await storage.close();
});

/* ------------------------------------------------------------- tombstone */

test('tombstones: a cache sweep never removes a deleted row (that rule is 7d + 4096)', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST0);
  await view.put('sessions', [sessionRow('s-t', RECENT)]);
  await view.put('messages', [
    messageRow('s-t-live', 's-t', RECENT),
    // A tombstoned message (its own deletion record) and its tombstoned part.
    messageRow('s-t-dead', 's-t', ANCIENT, 1),
  ]);
  await view.put('parts', [
    partRow('s-t-live-p', 's-t-live', 's-t', 'live text', 1, RECENT),
    partRow('s-t-dead-p', 's-t-dead', 's-t', 'deleted text', 1, ANCIENT, 1),
  ]);

  // Force the size pass so the live body is definitely selected.
  const report = await retentionModule.runMobileRetention({
    view,
    retention: 6,
    policy: { maxBytes: 1 },
    nowMs: NOW,
    log: () => undefined,
  });
  assert.deepEqual(report.evicted, ['s-t']);

  const messages = await view.scan('messages', {
    equals: { session_id: 's-t' },
    includeDeleted: true,
  });
  const partRows = await view.scan('parts', {
    equals: { session_id: 's-t' },
    includeDeleted: true,
  });

  assert.deepEqual(messages.map((row) => row.id), ['s-t-dead'], 'only the tombstone survives');
  assert.equal(messages[0].deleted, 1);
  assert.deepEqual(partRows.map((row) => row.id), ['s-t-dead-p']);
  assert.equal(partRows[0].deleted, 1);

  // The session row itself is untouched (a tombstone or a live row alike).
  const session = await view.get('sessions', 's-t');
  assert.equal(session.id, 's-t');

  await storage.close();
});
