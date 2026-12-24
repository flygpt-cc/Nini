#!/usr/bin/env node
/**
 * T1393 — local database single-writer coordination across windows/tabs.
 *
 *   node apps/web/scripts/local-coordination.test.mjs
 *
 * The production local layer boot (`src/lib/localBoot.ts`) now starts the
 * package's `TabCoordinator` (Web Locks `nini-db-writer` + `BroadcastChannel
 * ('nini-db')`) and toggles the seams by role:
 *
 *   leader    read provider + frame sink + write provider + mutators active
 *   follower  read provider only: no sink, `localWrite()` null, mutators
 *             resolve neutral without touching the database
 *   electing  (before the lock decision) no writer, no mutators
 *
 * Proven here against the real compiled `localBoot` + real package
 * `TabCoordinator` / Web Locks adapter, with two independent copies of the
 * boot module in one process (one per tab — each has its own `localTap`
 * singleton, exactly like two browser tabs / desktop windows):
 *
 *   1. A is leader, B is follower: exactly one writer; B reads locally but
 *      never feeds or writes; A stopping hands the lease to B (fresh sink, no
 *      stale frames);
 *   2. A stepping down (higher-epoch leader message) becomes read-only while B
 *      takes over;
 *   3. no Web Locks → degraded single writer (leader, degraded: true);
 *   4. missing package coordination exports → old behaviour, no extra warn;
 *   5. coordinator construction/start throws → single writer + one warn;
 *   6. `coordination: false` → no coordinator, old behaviour;
 *   7. stopping a queued follower never leaves a ghost writer holding the lock.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { installWatchdog } from '../../../packages/nini-client-data/scripts/_watchdog.mjs';
import { buildPackage } from '../../../packages/nini-client-data/scripts/_build.mjs';

installWatchdog();

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ============================================================ build: two tabs */

const outRoot = mkdtempSync(path.join(os.tmpdir(), 'nini-local-coordination-'));
const outA = path.join(outRoot, 'tab-a');
const outB = path.join(outRoot, 'tab-b');
execFileSync(
  tscBin,
  [
    path.join(webDir, 'src/lib/localTap.ts'),
    path.join(webDir, 'src/lib/localBoot.ts'),
    path.join(webDir, 'src/lib/shadowFrame.ts'),
    '--rootDir',
    path.join(webDir, 'src/lib'),
    '--outDir',
    outA,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    // `localBoot.ts` imports types from `@nini/client-data`, which a bare
    // `tsc <file>` cannot resolve; types are checked by `tsc --noEmit`.
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);
cpSync(outA, outB, { recursive: true });

const bootA = await import(pathToFileURL(path.join(outA, 'localBoot.js')).href);
const bootB = await import(pathToFileURL(path.join(outB, 'localBoot.js')).href);
const tapA = await import(pathToFileURL(path.join(outA, 'localTap.js')).href);
const tapB = await import(pathToFileURL(path.join(outB, 'localTap.js')).href);

/* ============================================================ build: package */

const packageDir = buildPackage();
const pkg = await import(pathToFileURL(path.join(packageDir, 'index.js')).href);

test.after(async () => {
  await bootA.stopLocal().catch(() => undefined);
  await bootB.stopLocal().catch(() => undefined);
  rmSync(packageDir, { recursive: true, force: true });
  rmSync(outRoot, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ helpers */

const NOW = '2026-12-14T00:00:00.000Z';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, label, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

function flagStore() {
  return { getItem: () => null };
}

/** `LockManager` with the Web Locks semantics the adapter relies on. */
function fakeLocks() {
  const waiters = [];
  const requests = [];
  let holder = null;

  function grant(callback, resolve) {
    const token = { name: 'fake-lock', mode: 'exclusive' };
    holder = token;
    const handOver = () => {
      if (holder !== token) return;
      holder = null;
      const next = waiters.shift();
      if (next) grant(next.callback, next.resolve);
    };
    void Promise.resolve(callback(token)).then(
      () => {
        handOver();
        resolve();
      },
      () => {
        handOver();
        resolve();
      },
    );
  }

  return {
    request(name, callback) {
      requests.push(name);
      return new Promise((resolve) => {
        if (holder) waiters.push({ callback, resolve });
        else grant(callback, resolve);
      });
    },
    requests,
    get held() {
      return holder !== null;
    },
    get waiting() {
      return waiters.length;
    },
  };
}

/** `ChannelPort` bus for two boots in one process (no self-echo). */
function channelBus() {
  const channels = new Set();
  return {
    channel() {
      const handlers = new Set();
      const port = {
        handlers,
        post(message) {
          const copy = structuredClone(message);
          for (const other of channels) {
            if (other === port) continue;
            for (const handler of [...other.handlers]) handler(structuredClone(copy));
          }
        },
        subscribe(handler) {
          handlers.add(handler);
          return () => handlers.delete(handler);
        },
        close() {
          channels.delete(port);
          handlers.clear();
        },
      };
      channels.add(port);
      return port;
    },
    /** A third tab (or a ghost) posts a message everyone hears. */
    outside(message) {
      for (const channel of channels) {
        for (const handler of [...channel.handlers]) handler(structuredClone(message));
      }
    },
  };
}

function fakeStatus() {
  return {
    mode: 'local',
    open: true,
    database_name: 'nini-client-from-fake',
    applied_seq: 0,
    persisted_seq: 0,
  };
}

/** A layer that records every mutating call so "follower wrote nothing" is countable. */
function fakeLayer() {
  const calls = {
    opens: 0,
    closes: 0,
    feeds: [],
    reads: [],
    writeSession: [],
    writeSummaries: [],
    markReplicas: [],
    touchSession: [],
    evictBodies: [],
    requestIndex: [],
    enqueueWrite: [],
  };
  const layer = {
    databaseName: 'nini-client-from-fake',
    opened: true,
    status: fakeStatus(),
    async open() {
      calls.opens += 1;
      return layer.status;
    },
    async close() {
      calls.closes += 1;
    },
    async feed(frame) {
      calls.feeds.push(frame);
      return 'applied';
    },
    async readSessions() {
      calls.reads.push('readSessions');
      return [{ id: 'ses_read', title: 'local' }];
    },
    async readSession(sessionId) {
      calls.reads.push(`readSession:${sessionId}`);
      return { session: { id: sessionId }, messages: [], parts: [] };
    },
    async writeSession(bundle) {
      calls.writeSession.push(bundle);
      return 1;
    },
    async writeSummaries(rows) {
      calls.writeSummaries.push(rows);
      return rows.length;
    },
    async markReplicas(updates) {
      calls.markReplicas.push(updates);
      return updates.length;
    },
    async touchSession(sessionId) {
      calls.touchSession.push(sessionId);
    },
    async evictBodies(options) {
      calls.evictBodies.push(options);
      return { evicted: ['ses_evicted'] };
    },
    async requestIndex(sessionId) {
      calls.requestIndex.push(sessionId);
    },
    async enqueueWrite(command) {
      calls.enqueueWrite.push(command);
      return { ok: true };
    },
    async pendingWrites() {
      return [];
    },
    async ackWrite() {
      return {};
    },
    async rejectWrite() {
      return {};
    },
    async settleWrite() {
      return {};
    },
    async replayPending() {
      return {};
    },
    async search() {
      return { status: 'ok', items: [] };
    },
    async syncStats() {
      return { sessions: 0, bytes: 0, policy: { scope: 'open_only' } };
    },
    syncPolicy: { scope: 'open_only' },
  };
  return { layer, calls };
}

/**
 * `LocalComposition` over the fake layer. `coordination` toggles whether the
 * coordinator/adapters are exposed the way the real package barrel does.
 */
function fakeComposition(shared, options = {}) {
  const { layer, calls } = fakeLayer();
  const warnings = [];
  const storageNames = [];
  const base = {
    createLocalWebLayer: (layerOptions) => {
      layerOptions.storage?.('nini-client-from-fake');
      return layer;
    },
    createStorage: (databaseName) => {
      storageNames.push(databaseName);
      return {};
    },
    sha256Hex: () => 'a'.repeat(64),
    localDatabaseName: (scope) => `nini-client-${scope.account_key}`,
  };
  const composition =
    options.coordination === false
      ? base
      : {
          ...base,
          createCoordinator:
            options.createCoordinator ?? ((coordinatorOptions) => new pkg.TabCoordinator(coordinatorOptions)),
          createLeaderLock:
            options.createLeaderLock ??
            (() => pkg.createWebLocksLeaderLock(shared.locks)),
          createChannel: options.createChannel ?? (() => shared.bus.channel()),
        };
  return { composition, layer, calls, warnings, storageNames };
}

function bootDeps(harness, extra = {}) {
  return {
    serverId: 'srv_coord',
    anchorSeq: 0,
    store: flagStore(),
    hasIndexedDb: () => true,
    wasm: null,
    loadModule: async () => harness.composition,
    lifecycle: null,
    warn: (message, detail) => harness.warnings.push({ message, detail }),
    now: () => NOW,
    ...extra,
  };
}

let frameSeq = 0;
function frameEvent() {
  frameSeq += 1;
  return {
    v: 1,
    seq: frameSeq,
    type: 'session.created',
    session: 'ses_read',
    data: { session: { id: 'ses_read' } },
  };
}

const coordOptions = (tabId) => ({
  tabId,
  heartbeatMs: 5,
  leaderLostMs: 1000,
});

async function cleanup() {
  await bootA.stopLocal().catch(() => undefined);
  await bootB.stopLocal().catch(() => undefined);
  tapA.setLocalReadProvider(null);
  tapA.setLocalWriteProvider(null);
  tapA.detachLocalTap();
  tapB.setLocalReadProvider(null);
  tapB.setLocalWriteProvider(null);
  tapB.detachLocalTap();
}

/* ================================================== 1. leader/follower + handover */

test('two boots share one writer: leader writes/feeds, follower reads only, stop hands over fresh', async () => {
  const shared = { locks: fakeLocks(), bus: channelBus() };
  const a = fakeComposition(shared);
  const b = fakeComposition(shared);
  try {
    const startedA = await bootA.startLocal(bootDeps(a, { coordination: coordOptions('tab-a') }));
    assert.equal(startedA.status, 'running');
    assert.deepEqual(bootA.localBootStats().coordination, {
      role: 'leader',
      degraded: false,
      tabId: 'tab-a',
    });
    assert.equal(typeof tapA.localRead()?.writeSession, 'function', 'leader gets the read seam');
    assert.ok(tapA.localWrite(), 'leader gets the local write provider');
    assert.equal(tapA.localTapStats().attached, true, 'leader attaches the frame sink');
    assert.equal(shared.locks.held, true, 'leader holds the Web Lock');

    // Leader: frames feed and mutators write.
    const leaderEvent = frameEvent();
    tapA.publishLocalFrame(leaderEvent);
    await bootA.localIdle();
    assert.equal(a.calls.feeds.length, 1, 'leader feeds the local database');
    assert.equal(a.calls.feeds[0].seq, leaderEvent.seq);
    assert.equal(
      await tapA.localRead().writeSession({ session: { id: 'ses_a' }, messages: [], parts: [] }),
      1,
    );
    assert.equal(a.calls.writeSession.length, 1, 'leader mutator reaches the layer');
    assert.equal(
      await tapA.localRead().writeSummaries([{ id: 'ses_a' }]),
      1,
    );
    assert.equal(a.calls.writeSummaries.length, 1);

    const startedB = await bootB.startLocal(bootDeps(b, { coordination: coordOptions('tab-b') }));
    assert.equal(startedB.status, 'running');
    assert.equal(bootB.localBootStats().status, 'running');
    await until(
      () => bootB.localBootStats().coordination?.role === 'follower',
      'tab B to become follower via heartbeat',
    );
    assert.deepEqual(bootB.localBootStats().coordination, {
      role: 'follower',
      degraded: false,
      tabId: 'tab-b',
    });
    assert.ok(tapB.localRead(), 'follower keeps the local read provider');
    assert.equal(tapB.localWrite(), null, 'follower exposes no write provider');
    assert.equal(tapB.localTapStats().attached, false, 'follower attaches no frame sink');
    assert.equal(tapB.localTapStats().hasWriter, false);
    assert.equal(tapB.localTapStats().held, 0, 'follower holds no frames');

    // Follower reads the shared database fine.
    assert.deepEqual(await tapB.localRead().readSessions(), [
      { id: 'ses_read', title: 'local' },
    ]);
    assert.ok(b.calls.reads.includes('readSessions'), 'follower read reached the layer');

    // Follower mutators are neutral and never reach the layer.
    assert.equal(
      await tapB.localRead().writeSession({ session: { id: 'ses_b' }, messages: [], parts: [] }),
      0,
    );
    assert.equal(await tapB.localRead().writeSummaries([{ id: 'ses_b' }]), 0);
    assert.equal(
      await tapB.localRead().markReplicas([{ id: 'ses_b', last_seen_at: NOW }]),
      0,
    );
    assert.equal(await tapB.localRead().touchSession('ses_b'), undefined);
    assert.deepEqual(await tapB.localRead().evictBodies(), { evicted: [] });
    assert.equal(await tapB.localRead().requestIndex('ses_b'), undefined);
    assert.deepEqual(
      {
        writeSession: b.calls.writeSession.length,
        writeSummaries: b.calls.writeSummaries.length,
        markReplicas: b.calls.markReplicas.length,
        touchSession: b.calls.touchSession.length,
        evictBodies: b.calls.evictBodies.length,
        requestIndex: b.calls.requestIndex.length,
      },
      {
        writeSession: 0,
        writeSummaries: 0,
        markReplicas: 0,
        touchSession: 0,
        evictBodies: 0,
        requestIndex: 0,
      },
      'follower performs zero storage mutations',
    );

    // Follower frames are not fed (and not queued for later).
    tapB.publishLocalFrame(frameEvent());
    await sleep(10);
    assert.equal(b.calls.feeds.length, 0, 'follower frames never reach the layer');
    assert.equal(tapB.localTapStats().attached, false);
    assert.equal(tapB.localTapStats().held, 0);

    // Leader stops: seams cleared, lock released, follower elected.
    await bootA.stopLocal();
    assert.equal(bootA.localBootStats().status, 'disabled');
    assert.equal(bootA.localBootStats().coordination, null);
    assert.equal(tapA.localRead(), null, 'stopped boot installs no read provider');
    assert.equal(tapA.localWrite(), null, 'stopped boot installs no write provider');
    assert.equal(tapA.localTapStats().attached, false);
    assert.equal(a.calls.closes, 1, 'layer closed');

    await until(
      () => bootB.localBootStats().coordination?.role === 'leader',
      'tab B to be elected writer',
    );
    assert.deepEqual(bootB.localBootStats().coordination, {
      role: 'leader',
      degraded: false,
      tabId: 'tab-b',
    });
    assert.ok(tapB.localWrite(), 'new leader gets the write provider');
    assert.equal(tapB.localTapStats().attached, true, 'new leader attaches the frame sink');
    assert.equal(shared.locks.held, true, 'new leader holds the Web Lock');

    // Fresh sink: only the new frame arrives, not the one dropped while follower.
    const promotedEvent = frameEvent();
    tapB.publishLocalFrame(promotedEvent);
    await bootB.localIdle();
    assert.equal(b.calls.feeds.length, 1, 'no stale backlog from the follower period');
    assert.equal(b.calls.feeds[0].seq, promotedEvent.seq);
    assert.equal(
      await tapB.localRead().writeSession({ session: { id: 'ses_b2' }, messages: [], parts: [] }),
      1,
      'promoted follower mutators now write',
    );
    assert.equal(b.calls.writeSession.length, 1);
    assert.ok(await tapB.localWrite().enqueueWrite({ kind: 'pin', local_id: 'l1' }));
    assert.equal(b.calls.enqueueWrite.length, 1);
  } finally {
    await cleanup();
    assert.equal(shared.locks.held, false, 'lock released after both tabs stop');
  }
});

/* ============================================ 2. leader steps down → read-only */

test('leader stepping down becomes read-only; the waiting follower takes over', async () => {
  const shared = { locks: fakeLocks(), bus: channelBus() };
  const a = fakeComposition(shared);
  const b = fakeComposition(shared);
  try {
    await bootA.startLocal(bootDeps(a, { coordination: coordOptions('tab-a') }));
    await bootB.startLocal(bootDeps(b, { coordination: coordOptions('tab-b') }));
    await until(
      () => bootB.localBootStats().coordination?.role === 'follower',
      'tab B follower before step-down',
    );

    // A higher-generation leader appears: the old leader steps down (releases
    // the lease), the queued follower is granted it and takes over.
    shared.bus.outside({ type: 'leader', tab_id: 'ghost', epoch: 999 });
    await until(
      () =>
        bootA.localBootStats().coordination?.role === 'follower' &&
        bootB.localBootStats().coordination?.role === 'leader',
      'leadership handover',
    );

    assert.deepEqual(bootA.localBootStats().coordination, {
      role: 'follower',
      degraded: false,
      tabId: 'tab-a',
    });
    assert.ok(tapA.localRead(), 'old leader keeps the local read provider');
    assert.equal(tapA.localWrite(), null, 'old leader loses the write provider');
    assert.equal(tapA.localTapStats().attached, false, 'old leader detaches the frame sink');
    assert.deepEqual(await tapA.localRead().readSessions(), [
      { id: 'ses_read', title: 'local' },
    ]);
    assert.equal(
      await tapA.localRead().writeSession({ session: { id: 'ses_old' }, messages: [], parts: [] }),
      0,
    );
    assert.equal(a.calls.writeSession.length, 0, 'old leader writes nothing after step-down');
    tapA.publishLocalFrame(frameEvent());
    await sleep(10);
    assert.equal(a.calls.feeds.length, 0);

    assert.deepEqual(bootB.localBootStats().coordination, {
      role: 'leader',
      degraded: false,
      tabId: 'tab-b',
    });
    assert.ok(tapB.localWrite());
    assert.equal(tapB.localTapStats().attached, true);
    assert.equal(shared.locks.held, true, 'new leader holds the lease');
    assert.equal(
      await tapB.localRead().writeSession({ session: { id: 'ses_new' }, messages: [], parts: [] }),
      1,
    );
    assert.equal(b.calls.writeSession.length, 1, 'new leader writes');

    // Exactly one writer at a time.
    const roles = [
      bootA.localBootStats().coordination?.role,
      bootB.localBootStats().coordination?.role,
    ];
    assert.equal(roles.filter((role) => role === 'leader').length, 1);
  } finally {
    await cleanup();
  }
});

/* ================================================ 3. no Web Locks → degraded */

test('no Web Locks / no BroadcastChannel: degraded single writer still writes and feeds', async () => {
  const shared = { locks: fakeLocks(), bus: channelBus() };
  const a = fakeComposition(shared, {
    createLeaderLock: () => null,
    createChannel: () => null,
  });
  try {
    const result = await bootA.startLocal(
      bootDeps(a, { coordination: coordOptions('solo') }),
    );
    assert.equal(result.status, 'running');
    assert.deepEqual(bootA.localBootStats().coordination, {
      role: 'leader',
      degraded: true,
      tabId: 'solo',
    });
    assert.equal(shared.locks.requests.length, 0, 'no Web Locks manager was touched');
    assert.ok(tapA.localWrite(), 'degraded single writer keeps the write provider');
    assert.equal(tapA.localTapStats().attached, true);
    assert.equal(
      await tapA.localRead().writeSession({ session: { id: 'ses_solo' }, messages: [], parts: [] }),
      1,
    );
    assert.equal(a.calls.writeSession.length, 1);
    tapA.publishLocalFrame(frameEvent());
    await bootA.localIdle();
    assert.equal(a.calls.feeds.length, 1);
    assert.equal(a.warnings.length, 0, 'degradation is not an error');
  } finally {
    await cleanup();
  }
});

/* ====================================== 4. missing package exports → old path */

test('missing coordination exports: pre-T1393 behaviour, no extra warn', async () => {
  const shared = { locks: fakeLocks(), bus: channelBus() };
  const a = fakeComposition(shared, { coordination: false });
  try {
    const result = await bootA.startLocal(bootDeps(a, { coordination: coordOptions('legacy') }));
    assert.equal(result.status, 'running');
    assert.equal(a.warnings.length, 0, 'an older package/fake must not warn');
    const coord = bootA.localBootStats().coordination;
    assert.deepEqual(coord, { role: 'leader', degraded: true, tabId: 'legacy' });
    assert.ok(tapA.localWrite(), 'old behaviour: write provider installed');
    assert.equal(tapA.localTapStats().attached, true, 'old behaviour: sink attached');
    assert.equal(
      await tapA.localRead().writeSession({ session: { id: 'ses_legacy' }, messages: [], parts: [] }),
      1,
    );
    assert.equal(a.calls.writeSession.length, 1);
    tapA.publishLocalFrame(frameEvent());
    await bootA.localIdle();
    assert.equal(a.calls.feeds.length, 1);
  } finally {
    await cleanup();
  }
});

/* ================================== 5. coordinator throws → fallback + one warn */

test('coordinator construction/start failure falls back to single writer with one warn', async () => {
  const shared = { locks: fakeLocks(), bus: channelBus() };
  try {
    // Construction throws.
    const throwing = fakeComposition(shared, {
      createCoordinator: () => {
        throw new Error('coordinator boom');
      },
    });
    const first = await bootA.startLocal(
      bootDeps(throwing, { coordination: coordOptions('tab-fail') }),
    );
    assert.equal(first.status, 'running', 'the console keeps its local layer');
    assert.equal(throwing.warnings.length, 1, 'exactly one warn');
    assert.match(throwing.warnings[0].message, /协调器/);
    assert.deepEqual(bootA.localBootStats().coordination, {
      role: 'leader',
      degraded: true,
      tabId: 'tab-fail',
    });
    assert.ok(tapA.localWrite());
    assert.equal(tapA.localTapStats().attached, true);
    assert.equal(
      await tapA.localRead().writeSession({ session: { id: 'ses_f' }, messages: [], parts: [] }),
      1,
    );
    await bootA.stopLocal();

    // start() rejects.
    const startThrows = fakeComposition(shared, {
      createCoordinator: () => ({
        role: 'idle',
        degraded: false,
        writable: false,
        async start() {
          throw new Error('start boom');
        },
        stop() {},
        onRoleChange() {
          return () => {};
        },
      }),
    });
    const second = await bootA.startLocal(
      bootDeps(startThrows, { coordination: coordOptions('tab-start-fail') }),
    );
    assert.equal(second.status, 'running');
    assert.equal(startThrows.warnings.length, 1);
    assert.deepEqual(bootA.localBootStats().coordination, {
      role: 'leader',
      degraded: true,
      tabId: 'tab-start-fail',
    });
    assert.ok(tapA.localWrite());
    assert.equal(tapA.localTapStats().attached, true);
  } finally {
    await cleanup();
  }
});

/* ====================== 6b. direct package exports (no composition factories) */

test('a module exposing TabCoordinator + adapters directly also coordinates', async () => {
  const shared = { locks: fakeLocks(), bus: channelBus() };
  const base = fakeComposition(shared, { coordination: false });
  const direct = {
    ...base.composition,
    TabCoordinator: pkg.TabCoordinator,
    createWebLocksLeaderLock: () => pkg.createWebLocksLeaderLock(shared.locks),
    createBroadcastChannelPort: () => shared.bus.channel(),
  };
  const harness = { ...base, composition: direct };
  try {
    const result = await bootA.startLocal(bootDeps(harness, { coordination: coordOptions('tab-direct') }));
    assert.equal(result.status, 'running');
    assert.deepEqual(bootA.localBootStats().coordination, {
      role: 'leader',
      degraded: false,
      tabId: 'tab-direct',
    });
    assert.equal(shared.locks.held, true, 'the direct-exports coordinator holds the lock');
    assert.equal(shared.locks.requests[0], 'nini-db-writer', 'default lock name used');
  } finally {
    await cleanup();
  }
});

/* ======================================= 6. coordination:false → no coordinator */

test('coordination:false keeps the old single-writer behaviour and requests no lock', async () => {
  const shared = { locks: fakeLocks(), bus: channelBus() };
  const a = fakeComposition(shared);
  try {
    const result = await bootA.startLocal(bootDeps(a, { coordination: false }));
    assert.equal(result.status, 'running');
    assert.equal(bootA.localBootStats().coordination, null);
    assert.equal(shared.locks.requests.length, 0, 'no coordinator → no lock request');
    assert.ok(tapA.localWrite());
    assert.equal(tapA.localTapStats().attached, true);
    assert.equal(
      await tapA.localRead().writeSession({ session: { id: 'ses_off' }, messages: [], parts: [] }),
      1,
    );
    assert.equal(a.calls.writeSession.length, 1);
  } finally {
    await cleanup();
  }
});

/* ============================= 7. stopped queued follower never ghosts the lock */

test('stopping a queued follower never leaves a ghost writer holding the Web Lock', async () => {
  const shared = { locks: fakeLocks(), bus: channelBus() };
  const a = fakeComposition(shared);
  const b = fakeComposition(shared);
  try {
    await bootA.startLocal(bootDeps(a, { coordination: coordOptions('tab-a') }));
    await bootB.startLocal(bootDeps(b, { coordination: coordOptions('tab-b') }));
    assert.equal(shared.locks.held, true);
    assert.equal(shared.locks.waiting, 1, 'B is queued behind A');

    // B (queued in Web Locks) stops before ever being granted.
    await bootB.stopLocal();
    assert.equal(bootB.localBootStats().coordination, null);

    // A stops: B's queued request is granted and must be released immediately,
    // never held by a stopped coordinator.
    await bootA.stopLocal();
    await sleep(10);
    assert.equal(shared.locks.held, false, 'the lease is not held by a stopped tab');
    assert.equal(shared.locks.waiting, 0);
    assert.equal(bootB.localBootStats().status, 'disabled');
  } finally {
    await cleanup();
  }
});
