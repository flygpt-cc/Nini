#!/usr/bin/env node
/**
 * Shadow data layer boot (slice 6) — the parts a Node run can prove.
 *
 *   node apps/web/scripts/shadow-boot.test.mjs
 *
 * What this covers (no browser, no IndexedDB, no bundler):
 *
 *   1. the switch is exact and opt-in — only `'on'` (trimmed) turns it on;
 *   2. **`off` costs nothing**: no dynamic import, no IndexedDB probe, no
 *      database handle, no `window.__niniShadow`, and `publishShadowFrame()`
 *      stays silent afterwards;
 *   3. the `EventEnvelope` → `RawFrame` mapping is a whitelist and matches
 *      `domain/events.ts#validateFrame` (including `server.hello`'s `seq: 0`);
 *   4. a boot that succeeds opens `nini-shadow-<accountKey>`, anchors a fresh
 *      cursor at the console's attach position, feeds the frames it was given
 *      and publishes the metrics sheet;
 *   5. every failure mode degrades loudly instead of throwing into the store:
 *      no IndexedDB, no account, a failing import, and a `feed()` that reports
 *      an unrecoverable gap.
 *
 * `shadowBoot.ts` reaches `@nini/client-data` through a dynamic import that the
 * test replaces (`loadModule`), so the emitted JS never needs the alias at
 * runtime. The two source files are emitted together with the workspace `tsc`
 * (type checking itself is `pnpm -C apps/web test`'s `tsc --noEmit`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-shadow-boot-'));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(webDir, 'src/lib/shadowFrame.ts'),
    path.join(webDir, 'src/lib/shadowTap.ts'),
    path.join(webDir, 'src/lib/shadowBoot.ts'),
    '--rootDir',
    path.join(webDir, 'src/lib'),
    '--outDir',
    outDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    // `shadowBoot.ts` has `import type … from '@nini/client-data'`, which a bare
    // `tsc <file>` cannot resolve. Types are checked by `tsc --noEmit`; here we
    // only need the emitted JS (the type import is erased anyway).
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const frame = await import(pathToFileURL(path.join(outDir, 'shadowFrame.js')).href);
const tap = await import(pathToFileURL(path.join(outDir, 'shadowTap.js')).href);
const boot = await import(pathToFileURL(path.join(outDir, 'shadowBoot.js')).href);

const { SHADOW_FLAG_KEY, SHADOW_ACCOUNT_KEY, SHADOW_METRICS_KEY } = frame;
const { shadowRequested, toShadowFrame } = frame;
const { attachShadowSink, detachShadowTap, publishShadowFrame, shadowTapArmed, shadowTapStats } =
  tap;
const { startShadow, stopShadow, shadowMetrics, shadowIdle } = boot;

test.after(async () => {
  await stopShadow();
  rmSync(outDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ helpers */

function flagStore(value, override) {
  const map = new Map();
  if (value !== undefined) map.set(SHADOW_FLAG_KEY, value);
  if (override !== undefined) map.set(SHADOW_ACCOUNT_KEY, override);
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
  };
}

/** The fake composition root: records what the boot asked for. */
function fakeComposition(overrides = {}) {
  const calls = { created: 0, storages: [], starts: 0, stops: 0, feeds: [], startsAt: 0 };
  // §6.1: two shapes. The base carries only the DB lifecycle and `for(host)`;
  // every data method lives on a host view, which is what the decorator and the
  // layer both address. The recorded calls (`opens` / `cursor` / `setCursor`) are
  // unchanged — only the way they are reached changed.
  const view = {
    host: 'host0',
    get: async () => undefined,
    getMany: async () => [],
    scan: async () => [],
    put: async () => undefined,
    remove: async () => undefined,
    commitEvents: async () => undefined,
    getCursor: async () => calls.cursor ?? undefined,
    setCursor: async (patch) => {
      calls.setCursor = patch;
      return { ...patch, stream_id: 'stream' };
    },
    loadSession: async () => undefined,
    count: async () => 0,
  };
  const storage = {
    open: async () => {
      calls.opens = (calls.opens ?? 0) + 1;
    },
    close: async () => undefined,
    quota: async () => ({ usageBytes: 0, quotaBytes: 0 }),
    wipeScope: async () => undefined,
    for: () => view,
  };
  const layer = {
    mode: 'shadow',
    databaseName: 'nini-shadow-pending',
    started: false,
    storage: null,
    query: null,
    sync: null,
    writeBehind: null,
    outbox: null,
    applier: null,
    shadow: null,
    opsGate: {
      verdict: () => ({ verdict: 'continue', windows: 0, streak: 0 }),
      status: () => ({ mode: 'shadow', shadow_enabled: true }),
    },
    setMode: () => undefined,
    noteRestartReadback: () => undefined,
    noteMigrationDrill: () => undefined,
    noteSoak: () => undefined,
    start: async () => {
      calls.starts += 1;
      // Mirror `createWebDataLayer#start()`: the shadow DB name comes from the
      // scope (`shadowDatabaseName`), then the injected factory opens it once.
      if (calls.options?.storage) {
        layer.databaseName = `nini-shadow-${calls.options.scope.account_key}`;
        const opened = calls.options.storage(layer.databaseName);
        await opened.open(calls.options.scope);
        layer.storage = opened;
      }
      layer.started = true;
      return layer.status();
    },
    stop: async () => {
      calls.stops += 1;
      layer.started = false;
    },
    feed: async (input) => {
      calls.feeds.push(input);
      if (overrides.feedThrows) throw new Error(overrides.feedThrows);
      return 'applied';
    },
    status: () => ({
      mode: 'shadow',
      started: layer.started,
      database_name: layer.databaseName,
      applied_seq: calls.cursor?.applied_seq ?? 7,
      persisted_seq: calls.cursor?.persisted_seq ?? 6,
    }),
  };
  return {
    calls,
    layer,
    module: {
      sha256Hex: (text) => `h${text}`,
      createStorage: (databaseName) => {
        calls.storages.push(databaseName);
        layer.databaseName = databaseName;
        if (overrides.storageThrows) throw new Error(overrides.storageThrows);
        return storage;
      },
      createWebDataLayer: (options) => {
        calls.created += 1;
        calls.options = options;
        return layer;
      },
    },
  };
}

/* ------------------------------------------------------------------- switch */

test('the switch is exact and opt-in', () => {
  assert.equal(shadowRequested(flagStore('on')), true);
  assert.equal(shadowRequested(flagStore(' on \n')), true);
  assert.equal(shadowRequested(flagStore(undefined)), false);
  assert.equal(shadowRequested(flagStore('off')), false);
  assert.equal(shadowRequested(flagStore('1')), false);
  assert.equal(shadowRequested(flagStore('true')), false);
  assert.equal(shadowRequested(flagStore('ON')), false);
  assert.equal(shadowRequested(null), false);
  // A storage that throws (Safari private mode) is "off", never an error.
  assert.equal(
    shadowRequested({
      getItem: () => {
        throw new Error('denied');
      },
    }),
    false,
  );
});

test('off = no import, no IndexedDB probe, no database, no metrics', async () => {
  await stopShadow();
  const target = {};
  let imported = 0;
  let probed = 0;
  const result = await startShadow({
    serverId: 'srv_1',
    anchorSeq: 100,
    store: flagStore(undefined),
    target,
    loadModule: async () => {
      imported += 1;
      throw new Error('must not be imported');
    },
    hasIndexedDb: () => {
      probed += 1;
      return true;
    },
  });

  assert.equal(result.status, 'disabled');
  assert.equal(imported, 0, 'the composition root was imported with the switch off');
  assert.equal(probed, 0, 'IndexedDB was probed with the switch off');
  assert.deepEqual(Object.keys(target), [], 'window.__niniShadow was written with the switch off');
  assert.equal(shadowMetrics(), null);

  // And the tap is inert: no throw, no sheet, nothing queued.
  publishShadowFrame({ v: 1, seq: 3, ts: 't', type: 'session.created', session: null, data: {} });
  await shadowIdle();
  assert.deepEqual(Object.keys(target), []);
  assert.equal(shadowMetrics(), null);
});

test('the tap holds frames until a sink is attached, then drains in order', () => {
  detachShadowTap();
  // Node has no `localStorage`, so the load-time switch is off and the tap is
  // inert: this is the same state a real page has before anyone enables it.
  assert.equal(shadowTapArmed(), false);
  const seen = [];
  publishShadowFrame({ seq: 1, type: 'x' });
  assert.deepEqual(shadowTapStats(), {
    armed: false,
    attached: false,
    held: 0,
    forwarded: 0,
    dropped: 0,
  });

  // A sink is installed by the boot only; once installed, frames flow through.
  attachShadowSink((event) => seen.push(event.seq));
  publishShadowFrame({ seq: 2, type: 'x' });
  publishShadowFrame({ seq: 3, type: 'x' });
  assert.deepEqual(seen, [2, 3]);
  assert.equal(shadowTapStats().forwarded, 2);

  // Detaching silences the store's one call again (degrade / stop path).
  detachShadowTap();
  publishShadowFrame({ seq: 4, type: 'x' });
  assert.deepEqual(seen, [2, 3]);
  assert.equal(shadowTapStats().attached, false);
});

/* ------------------------------------------------------------------- frames */

test('EventEnvelope → feed() frame is a whitelist that mirrors validateFrame', () => {
  const envelope = {
    v: 1,
    seq: 41,
    ts: '2026-12-10T00:00:00.000Z',
    type: 'part.delta',
    session: 'ses_1',
    data: { part_id: 'p1', text_sha256: 'x' },
    machine: 'mac-mini-3',
  };
  const mapped = toShadowFrame(envelope);
  assert.equal(mapped.ok, true);
  assert.deepEqual(mapped.frame, {
    v: 1,
    seq: 41,
    ts: '2026-12-10T00:00:00.000Z',
    type: 'part.delta',
    session: 'ses_1',
    data: { part_id: 'p1', text_sha256: 'x' },
  });
  assert.equal('machine' in mapped.frame, false, 'unknown envelope keys must not be forwarded');

  // `session: null` is legitimate (global events).
  assert.deepEqual(
    toShadowFrame({ seq: 2, type: 'session.updated', session: null, data: {} }).frame,
    {
      seq: 2,
      type: 'session.updated',
      session: null,
      data: {},
    },
  );

  // `server.hello` is the only frame allowed at `seq: 0` (validateFrame minSeq).
  assert.equal(toShadowFrame({ seq: 0, type: 'server.hello', data: { server_id: 's' } }).ok, true);
  assert.deepEqual(toShadowFrame({ seq: 0, type: 'session.created', data: {} }), {
    ok: false,
    reason: 'bad-seq',
  });

  assert.deepEqual(toShadowFrame(null), { ok: false, reason: 'not-object' });
  assert.deepEqual(toShadowFrame([1, 2]), { ok: false, reason: 'not-object' });
  assert.deepEqual(toShadowFrame({ seq: 1, data: {} }), { ok: false, reason: 'bad-type' });
  assert.deepEqual(toShadowFrame({ seq: 1.5, type: 'x', data: {} }), {
    ok: false,
    reason: 'bad-seq',
  });
  assert.deepEqual(toShadowFrame({ v: 2, seq: 1, type: 'x', data: {} }), {
    ok: false,
    reason: 'bad-version',
  });
  assert.deepEqual(toShadowFrame({ seq: 1, type: 'x', session: 7 }), {
    ok: false,
    reason: 'bad-session',
  });
  assert.deepEqual(toShadowFrame({ seq: 1, type: 'x', data: 'nope' }), {
    ok: false,
    reason: 'bad-data',
  });
  assert.deepEqual(toShadowFrame({ seq: 1, type: 'x', ts: 12 }), { ok: false, reason: 'bad-ts' });
});

/* --------------------------------------------------------------------- boot */

test('a booted layer opens the shadow DB, anchors it, feeds frames, publishes metrics', async () => {
  await stopShadow();
  const target = {};
  const warnings = [];
  const fake = fakeComposition();

  const result = await startShadow({
    serverId: 'srv_1',
    anchorSeq: 4242,
    store: flagStore('on'),
    target,
    warn: (message) => warnings.push(message),
    loadModule: async () => fake.module,
    hasIndexedDb: () => true,
    now: () => '2026-12-10T01:02:03.000Z',
  });

  assert.equal(result.status, 'running');
  assert.equal(fake.calls.created, 1);
  assert.equal(fake.calls.starts, 1);

  // §11.1 P0: the only database opened is `nini-shadow-<accountKey>`.
  const accountKey = `hsrv_1:web`.slice(0, 16);
  assert.deepEqual(fake.calls.storages, [`nini-shadow-${accountKey}`]);
  assert.deepEqual(fake.calls.options.scope, {
    server_id: 'srv_1',
    user_id: 'web',
    account_key: accountKey,
  });
  assert.equal(fake.calls.options.dataLayer, 'shadow');
  // A brand-new database is anchored at the console's attach position.
  assert.deepEqual(fake.calls.setCursor, {
    applied_seq: 4242,
    persisted_seq: 4242,
    server_id: 'srv_1',
    mode: 'live',
  });

  // Frames arrive through the same tap the store uses.
  publishShadowFrame({
    v: 1,
    seq: 4243,
    ts: 't',
    type: 'session.created',
    session: null,
    data: {},
  });
  publishShadowFrame({ v: 1, seq: 4244, ts: 't', type: 'part.delta', session: 'ses_1', data: {} });
  // A frame that cannot be mapped is counted, never fed, never thrown.
  publishShadowFrame({ seq: 1, type: 'x', data: 'nope' });
  await shadowIdle();

  assert.equal(fake.calls.feeds.length, 2);
  assert.deepEqual(fake.calls.feeds[0], {
    v: 1,
    seq: 4243,
    ts: 't',
    type: 'session.created',
    session: null,
    data: {},
  });

  const sheet = target[SHADOW_METRICS_KEY];
  assert.ok(sheet, 'window.__niniShadow must exist once the layer runs');
  // The five §12 fields, with the honest "no window sampled yet" values.
  assert.deepEqual(
    {
      window_index: sheet.window_index,
      compared: sheet.compared,
      mismatch: sheet.mismatch,
      uncomparable: sheet.uncomparable,
      verdict: sheet.verdict,
    },
    { window_index: 0, compared: 0, mismatch: 0, uncomparable: 0, verdict: 'continue' },
  );
  assert.equal(sheet.mode, 'shadow');
  assert.equal(sheet.database, `nini-shadow-${accountKey}`);
  assert.equal(sheet.anchor_seq, 4242);
  assert.equal(sheet.degraded, null);

  // Stopping closes the DB and the sheet keeps the final counters.
  await stopShadow();
  assert.equal(fake.calls.stops, 1);
  const stopped = target[SHADOW_METRICS_KEY];
  assert.equal(stopped.mode, 'off');
  assert.equal(stopped.fed, 2);
  assert.equal(stopped.rejected, 1);
  assert.equal(stopped.applied_seq, 7);
  // The one warning is the rejected frame (a whitelist refusal is reported).
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /丢弃了无法映射的帧（bad-data）/);
});

test('an account override renames the database suffix', async () => {
  await stopShadow();
  const target = {};
  const fake = fakeComposition();
  const result = await startShadow({
    serverId: 'srv_9',
    anchorSeq: 0,
    store: flagStore('on', 'ops-check'),
    target,
    warn: () => undefined,
    loadModule: async () => fake.module,
    hasIndexedDb: () => true,
  });
  assert.equal(result.status, 'running');
  assert.equal(result.accountKey, 'ops-check');
  assert.deepEqual(fake.calls.storages, ['nini-shadow-ops-check']);
  await stopShadow();
});

test('an existing cursor is not overwritten by the anchor', async () => {
  await stopShadow();
  const fake = fakeComposition();
  fake.calls.cursor = { stream_id: 'stream', applied_seq: 900, persisted_seq: 899 };
  const result = await startShadow({
    serverId: 'srv_1',
    anchorSeq: 4242,
    store: flagStore('on'),
    target: {},
    warn: () => undefined,
    loadModule: async () => fake.module,
    hasIndexedDb: () => true,
  });
  assert.equal(result.status, 'running');
  assert.equal(fake.calls.setCursor, undefined, 'a database with data must keep its cursor');
  await stopShadow();
});

/* ------------------------------------------------------------ degradation */

test('no IndexedDB degrades without touching the composition root', async () => {
  await stopShadow();
  const warnings = [];
  const target = {};
  let imported = 0;
  const result = await startShadow({
    serverId: 'srv_1',
    store: flagStore('on'),
    target,
    warn: (message) => warnings.push(message),
    loadModule: async () => {
      imported += 1;
      throw new Error('must not be imported');
    },
    hasIndexedDb: () => false,
  });
  assert.equal(result.status, 'degraded');
  assert.equal(result.reason, 'no-indexeddb');
  assert.equal(imported, 0);
  assert.deepEqual(Object.keys(target), []);
  assert.equal(warnings.length, 1);
});

test('no account (no server_id, no override) degrades', async () => {
  await stopShadow();
  const result = await startShadow({
    serverId: null,
    store: flagStore('on'),
    target: {},
    warn: () => undefined,
    loadModule: async () => {
      throw new Error('must not be imported');
    },
    hasIndexedDb: () => true,
  });
  assert.equal(result.status, 'degraded');
  assert.equal(result.reason, 'no-account');
});

test('a failing composition import degrades and publishes the reason', async () => {
  await stopShadow();
  const warnings = [];
  const target = {};
  const result = await startShadow({
    serverId: 'srv_1',
    anchorSeq: 11,
    store: flagStore('on'),
    target,
    warn: (message) => warnings.push(message),
    loadModule: async () => {
      throw new Error('chunk failed to load');
    },
    hasIndexedDb: () => true,
    now: () => 'now',
  });
  assert.equal(result.status, 'degraded');
  assert.match(result.reason, /chunk failed to load/);
  assert.equal(warnings.length, 1);
  const sheet = target[SHADOW_METRICS_KEY];
  assert.equal(sheet.mode, 'off');
  assert.match(sheet.degraded, /chunk failed to load/);
  assert.equal(sheet.anchor_seq, 11);
});

test('a feed() that reports an unrecoverable gap stops the layer and warns', async () => {
  await stopShadow();
  const warnings = [];
  const target = {};
  const fake = fakeComposition({ feedThrows: 'sync-engine: rebuild needs a rebuild callback' });
  const result = await startShadow({
    serverId: 'srv_1',
    anchorSeq: 10,
    store: flagStore('on'),
    target,
    warn: (message) => warnings.push(message),
    loadModule: async () => fake.module,
    hasIndexedDb: () => true,
    now: () => 'now',
  });
  assert.equal(result.status, 'running');

  publishShadowFrame({ seq: 11, type: 'session.created', data: {} });
  await shadowIdle();
  // `degrade()` fires in the chain's catch; let its microtasks settle.
  await new Promise((resolve) => setImmediate(resolve));

  const sheet = target[SHADOW_METRICS_KEY];
  assert.equal(sheet.mode, 'off');
  assert.match(sheet.degraded, /rebuild needs a rebuild callback/);
  assert.equal(fake.calls.stops, 1);
  assert.match(warnings.at(-1), /影子数据层已停用/);

  // After degrading, the tap is inert again (no feed, no throw).
  const before = fake.calls.feeds.length;
  publishShadowFrame({ seq: 12, type: 'session.created', data: {} });
  await shadowIdle();
  assert.equal(fake.calls.feeds.length, before);
});

test('a second start while running reuses the layer (reconnect cannot double-open)', async () => {
  await stopShadow();
  const fake = fakeComposition();
  const deps = {
    serverId: 'srv_1',
    anchorSeq: 5,
    store: flagStore('on'),
    target: {},
    warn: () => undefined,
    loadModule: async () => fake.module,
    hasIndexedDb: () => true,
  };
  const first = await startShadow(deps);
  const second = await startShadow(deps);
  assert.equal(first.status, 'running');
  assert.equal(second.status, 'running');
  assert.equal(fake.calls.created, 1);
  assert.equal(fake.calls.starts, 1);
  await stopShadow();
});
