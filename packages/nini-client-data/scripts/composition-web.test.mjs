#!/usr/bin/env node
/**
 * composition-web shadow wiring (§11.1 P0, §11.2 gate, §11.3 kill switch,
 * §6.6 purge freeze) on the real `src/*.ts`:
 *
 *   node packages/nini-client-data/scripts/composition-web.test.mjs
 *
 * Covered:
 *   kill switch      `dataLayer=off` never opens storage and `feed()` is skipped
 *   shadow DB only   the engine opens/writes `nini-shadow-<accountKey>`; the
 *                    production `nini-client-<accountKey>` database is never named
 *   start/stop       idempotent start, stop releases storage, restart reads the
 *                    persisted rows back (the §11.2 read-back requirement)
 *   one chain        a quiet window reaches `ShadowCompareGate` and `OpsGate` as
 *                    the *same* metric object (compared/mismatch agree), and
 *                    ops reuses the gate's `promotionVerdict` (mismatch → rollback)
 *   runtime switch   `opsGate.killShadow()` stops sampling and makes `feed()` skip
 *                    (no new shadow rows), `resumeShadow()` restores both
 *   purge freeze     while `purging`, `write-gateway` refuses without requeueing
 *                    and never reaches `execute`; `endPurge()` restores writes
 *   retired sampler  `ShadowSampler` / `composition/shadow-gate.ts` are gone
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';
import { fileURLToPath } from 'node:url';

import { buildPackage, loadPackage } from './_build.mjs';
import { createFakeIndexedDB } from './fake-indexeddb.mjs';
import { NOW, scope } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const pkg = await loadPackage(outDir);
const { IndexedDbStorage, MemoryStorage, createWebDataLayer } = pkg;
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

/** Slice 0: the layer exposes the base port; data reads go through a host view. */
const viewOf = (layer) => layer.storage.for(pkg.HOST0);
const now = () => NOW;

function manualTimer() {
  let time = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimeout(handler, ms) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { handler, at: time + ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async advance(ms) {
      time += ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= time)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        due[1].handler();
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      }
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    },
  };
}

const sessionFrame = (seq, overrides = {}) => ({
  v: 1,
  seq,
  ts: NOW,
  type: 'session.created',
  session: 'ses_1',
  data: {
    session: {
      id: 'ses_1',
      title: 'hello',
      status: 'idle',
      created_at: NOW,
      updated_at: NOW,
      ...overrides,
    },
  },
});

/**
 * The old store's read model as a plain fixture: cloned from the shadow rows
 * the new engine just landed (so the test controls the divergence instead of
 * guessing projections), with an optional override per session title.
 */
async function oldSideOf(layer, { title } = {}) {
  const sessions = await viewOf(layer).scan('sessions');
  const cursor = await viewOf(layer).getCursor();
  const stream_cursors = cursor
    ? [
        {
          stream_id: 'global',
          applied_seq: cursor.applied_seq,
          persisted_seq: cursor.persisted_seq,
        },
      ]
    : [];
  return {
    sessions: sessions.map((row) => ({
      ...row,
      ...(title !== undefined && row.id === 'ses_1' ? { title } : {}),
    })),
    messages: await viewOf(layer).scan('messages'),
    parts: await viewOf(layer).scan('parts'),
    session_runtime: await viewOf(layer).scan('session_runtime'),
    stream_cursors,
  };
}

test('kill switch: dataLayer=off opens nothing and feed() is skipped', async () => {
  const requested = [];
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'off',
    storage: (name) => {
      requested.push(name);
      return new MemoryStorage();
    },
  });

  const status = await layer.start();
  assert.equal(status.mode, 'off');
  assert.equal(status.started, false);
  assert.deepEqual(requested, []);
  assert.equal(await layer.feed(sessionFrame(1)), 'skipped');
  assert.equal(layer.query, null);
  assert.equal(layer.sync, null);
  assert.equal(layer.shadow, null);
  assert.equal(layer.opsGate, null);
  await layer.stop();
});

test('shadow mode opens and writes only nini-shadow-<accountKey>', async () => {
  const factory = createFakeIndexedDB();
  const requested = [];
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'shadow',
    storage: (name) => {
      requested.push(name);
      return new IndexedDbStorage({ factory, databaseName: name, now });
    },
    timer: manualTimer(),
    nowIso: () => NOW,
  });

  const status = await layer.start();
  assert.equal(status.started, true);
  assert.equal(status.database_name, 'nini-shadow-abc123');
  assert.deepEqual(requested, ['nini-shadow-abc123']);
  assert.deepEqual(factory.databaseNames(), ['nini-shadow-abc123']);

  assert.equal(await layer.feed(sessionFrame(1)), 'applied');
  await layer.writeBehind.flushNow();

  const row = await viewOf(layer).get('sessions', 'ses_1');
  assert.equal(row.title, 'hello');
  assert.equal(layer.query.select({ store: 'sessions' }).items.length, 1);
  assert.equal(layer.applier.cursor.applied_seq, 1);

  await layer.stop();
  assert.equal(layer.started, false);
  assert.equal(layer.storage, null);
  assert.deepEqual(factory.databaseNames(), ['nini-shadow-abc123']);
});

test('start is idempotent and a restart reads the shadow rows back', async () => {
  const factory = createFakeIndexedDB();
  const make = () =>
    createWebDataLayer({
      scope,
      dataLayer: 'shadow',
      storage: (name) => new IndexedDbStorage({ factory, databaseName: name, now }),
      timer: manualTimer(),
      nowIso: () => NOW,
    });

  const first = make();
  await first.start();
  const again = await first.start();
  assert.equal(again.started, true);
  await first.feed(sessionFrame(1));
  await first.writeBehind.flushNow();
  await first.stop();

  const second = make();
  const status = await second.start();
  assert.equal(status.persisted_seq, 1);
  assert.equal(second.query.get('sessions', 'ses_1').title, 'hello');
  await second.stop();
});

test('setMode is the kill switch: allowed while stopped, refused while running', async () => {
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'off',
    storage: () => new MemoryStorage(),
  });
  layer.setMode('shadow');
  await layer.start();
  assert.throws(() => layer.setMode('off'), /stop\(\) before changing dataLayer/);
  await layer.stop();
  layer.setMode('off');
  assert.equal(layer.mode, 'off');
});

test('one quiet window reaches the gate and the ops exit as the same metric', async () => {
  const timer = manualTimer();
  let oldTitle;
  const exits = [];
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'shadow',
    storage: () => new MemoryStorage(),
    timer,
    now: () => timer.now(),
    nowIso: () => NOW,
    onShadowMetrics: (exit) => exits.push(exit),
    shadow: {
      quietMs: 500,
      minCompared: 1,
      requiredWindows: 2,
      readOld: () => oldSideOf(layer, { title: oldTitle }),
    },
  });

  await layer.start();
  assert.equal(layer.shadow.constructor.name, 'ShadowCompareGate');
  assert.equal(layer.opsGate.constructor.name, 'OpsGate');

  // No flushNow(): the gate must drain write-behind itself before comparing,
  // otherwise the window it samples is not evidence.
  await layer.feed(sessionFrame(1));
  await timer.advance(500);

  assert.equal(layer.writeBehind.stats.pending, 0);
  assert.equal(layer.shadow.windows.length, 1);
  assert.equal(layer.opsGate.windows.length, 1);
  const window = layer.shadow.windows[0];
  const mirrored = layer.opsGate.windows[0];
  assert.equal(mirrored, window, 'ops must receive the very same metric object');
  assert.equal(window.flushed, true);
  assert.ok(window.compared >= 1, 'the §11.2 denominator must not be empty');
  assert.equal(window.mismatch, 0);
  assert.equal(window.uncomparable, 0);
  assert.equal(window.passed, true);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].shadow_compared, window.compared);
  assert.equal(exits[0].shadow_mismatch, 0);
  assert.equal(exits[0].window_index, window.window_index);
  assert.equal(exits[0].verdict, 'continue');
  assert.equal(layer.opsGate.verdict().verdict, layer.shadow.verdict().verdict);

  // One diverging field: both counters see it, and both verdicts roll back.
  oldTitle = 'something else';
  await layer.feed(sessionFrame(2, { title: 'hello again' }));
  await timer.advance(500);

  assert.equal(layer.shadow.windows.length, 2);
  assert.equal(layer.opsGate.windows[1], layer.shadow.windows[1]);
  assert.equal(layer.shadow.windows[1].mismatch, 1);
  assert.equal(layer.shadow.windows[1].passed, false);
  assert.equal(layer.opsGate.metrics.shadow_mismatch, 1);
  assert.equal(layer.shadow.verdict().verdict, 'rollback');
  assert.equal(layer.opsGate.verdict().verdict, 'rollback');
  await layer.stop();
});

test('opsGate.killShadow() stops sampling and shadow writes; resumeShadow() restores', async () => {
  const timer = manualTimer();
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'shadow',
    storage: () => new MemoryStorage(),
    timer,
    now: () => timer.now(),
    nowIso: () => NOW,
    shadow: {
      quietMs: 500,
      minCompared: 1,
      readOld: () => oldSideOf(layer),
    },
  });

  await layer.start();
  await layer.opsGate.killShadow();
  assert.equal(layer.opsGate.shadowEnabled, false);
  assert.equal(layer.shadow.running, false);

  // Nothing reaches the new engine: no row, no cursor movement, no window.
  assert.equal(await layer.feed(sessionFrame(1)), 'skipped');
  await timer.advance(1000);
  assert.equal(await viewOf(layer).get('sessions', 'ses_1'), undefined);
  assert.equal(layer.status().applied_seq, 0);
  assert.equal(layer.shadow.windows.length, 0);
  assert.equal(layer.opsGate.windows.length, 0);

  await layer.opsGate.resumeShadow();
  assert.equal(layer.shadow.running, true);
  assert.equal(await layer.feed(sessionFrame(1)), 'applied');
  await timer.advance(500);
  assert.equal(layer.shadow.windows.length, 1);
  assert.equal(layer.opsGate.windows.length, 1);
  await layer.stop();
});

test('purge freeze: write-gateway refuses without requeue, then recovers', async () => {
  const { TabCoordinator, WriteGateway } = pkg;
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'shadow',
    storage: () => new MemoryStorage(),
    timer: manualTimer(),
    nowIso: () => NOW,
  });
  await layer.start();

  const coordinator = new TabCoordinator({ tabId: 'A', lock: null, channel: null });
  await coordinator.start();
  let executed = 0;
  const requeued = [];
  const gateway = new WriteGateway({
    coordinator,
    execute: async () => {
      executed += 1;
      return { client_request_id: 'req_1' };
    },
    requeue: (command, reason) => requeued.push(reason),
    // The composition-created ops gate owns the freeze (§6.6 step 1).
    isFrozen: () => !layer.opsGate.isWritable(),
  });

  await layer.opsGate.beginPurge();
  const refused = await gateway.submit({ kind: 'send', client_request_id: 'req_1', payload: {} });
  assert.equal(refused.status, 'refused');
  assert.equal(refused.reason, 'purging');
  assert.equal(refused.requeued, false, 'a frozen write is refused, not queued');
  assert.equal(executed, 0);
  assert.deepEqual(requeued, [], 'nothing is handed back while the account is purged');

  await layer.opsGate.endPurge();
  const sent = await gateway.submit({ kind: 'send', client_request_id: 'req_2', payload: {} });
  assert.equal(sent.status, 'sent');
  assert.equal(executed, 1);

  gateway.stop();
  coordinator.stop();
  await layer.stop();
});

test('a mid-stream window is skipped, and ops counts it as uncomparable', async () => {
  const timer = manualTimer();
  const exits = [];
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'shadow',
    storage: () => new MemoryStorage(),
    timer,
    now: () => timer.now(),
    nowIso: () => NOW,
    onShadowMetrics: (exit) => exits.push(exit),
    shadow: {
      quietMs: 500,
      minCompared: 1,
      readOld: () => oldSideOf(layer),
    },
  });

  await layer.start();
  await layer.feed(sessionFrame(1));
  // Sampling mid-stream is not evidence (§11.2): the window must say so.
  const window = await layer.shadow.sampleWindow();
  assert.equal(window.skipped, 'not-quiet');
  assert.equal(window.passed, false);
  assert.equal(window.uncomparable, 1);
  assert.equal(layer.opsGate.windows[0], window);
  assert.equal(layer.opsGate.metrics.shadow_uncomparable, 1);
  assert.notEqual(layer.opsGate.verdict().verdict, 'promotable');
  assert.equal(exits.length, 1);
  await layer.stop();
});

test('without the old read model no gate is created and nothing is sampled', async () => {
  const timer = manualTimer();
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'shadow',
    storage: () => new MemoryStorage(),
    timer,
    now: () => timer.now(),
    nowIso: () => NOW,
    // No `shadow.readOld`: a one-sided comparison would be a false pass.
  });

  await layer.start();
  assert.equal(layer.shadow, null);
  assert.notEqual(layer.opsGate, null, 'the switch/freeze exit still exists');
  assert.equal(await layer.feed(sessionFrame(1)), 'applied');
  await timer.advance(1000);
  assert.equal(layer.opsGate.windows.length, 0);
  assert.equal(layer.opsGate.metrics, null);
  await layer.stop();
});

test('a mismatch is recorded through writeMismatch, desensitised (no raw text)', async () => {
  const timer = manualTimer();
  const evidence = [];
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'shadow',
    storage: () => new MemoryStorage(),
    timer,
    now: () => timer.now(),
    nowIso: () => NOW,
    shadow: {
      quietMs: 500,
      minCompared: 1,
      readOld: () => oldSideOf(layer, { title: 'not-the-same' }),
      writeMismatch: (sample) => evidence.push(sample),
    },
  });

  await layer.start();
  await layer.feed(sessionFrame(1));
  await timer.advance(500);

  assert.equal(layer.shadow.windows[0].mismatch, 1);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].entity_id, 'session:ses_1');
  assert.equal(evidence[0].field, 'title');
  assert.equal(evidence[0].sample_point, 'w1');
  assert.match(evidence[0].left_digest, /^[0-9a-f]{16}$/);
  assert.match(evidence[0].right_digest, /^[0-9a-f]{16}$/);
  // Desensitised: the field's value never leaves the gate (§11.2 差异处理).
  const serialised = JSON.stringify(evidence);
  assert.equal(serialised.includes('hello'), false);
  assert.equal(serialised.includes('not-the-same'), false);
  await layer.stop();
});

test('the out-of-band proofs reach both gates: one evidence, one promotable verdict', async () => {
  const timer = manualTimer();
  const layer = createWebDataLayer({
    scope,
    dataLayer: 'shadow',
    storage: () => new MemoryStorage(),
    timer,
    now: () => timer.now(),
    nowIso: () => NOW,
    shadow: {
      quietMs: 500,
      minCompared: 1,
      requiredWindows: 1,
      readOld: () => oldSideOf(layer),
    },
  });

  await layer.start();
  await layer.feed(sessionFrame(1));
  await timer.advance(500);
  assert.equal(layer.shadow.windows[0].passed, true);
  assert.equal(layer.shadow.verdict().verdict, 'continue', 'readback + migration still missing');
  assert.equal(layer.opsGate.verdict().verdict, 'continue');

  layer.noteRestartReadback(true);
  layer.noteMigrationDrill(true);
  assert.equal(layer.shadow.verdict().verdict, 'promotable');
  assert.equal(layer.opsGate.verdict().verdict, 'promotable');
  assert.equal(layer.opsGate.verdict().streak, layer.shadow.verdict().streak);
  assert.deepEqual(layer.opsGate.verdict().reasons, layer.shadow.verdict().reasons);

  // §11.2 soak: a regression in it blocks promotion for both.
  layer.noteSoak({
    hours: 72,
    lost_events: 1,
    duplicate_applies: 0,
    persisted_regressions: 0,
  });
  assert.equal(layer.shadow.verdict().verdict, 'continue');
  assert.equal(layer.opsGate.verdict().verdict, 'continue');
  await layer.stop();
});

test('the old ShadowSampler and its module are gone', async () => {
  assert.equal('ShadowSampler' in pkg, false, 'ShadowSampler must not be exported any more');

  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|mjs)$/.test(entry.name)) {
        const text = readFileSync(full, 'utf8');
        if (text.includes('ShadowSampler') || text.includes('composition/shadow-gate')) {
          offenders.push(path.relative(srcDir, full));
        }
      }
    }
  };
  walk(srcDir);
  assert.deepEqual(offenders, [], 'no source may reference the retired sampler');

  const retired = path.join(srcDir, 'composition', 'shadow-gate.ts');
  assert.throws(() => readFileSync(retired), /ENOENT/, 'the sampler module must be deleted');
});
