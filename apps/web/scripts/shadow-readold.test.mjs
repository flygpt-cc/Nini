#!/usr/bin/env node
/**
 * Shadow data layer — the **old read path** (`readOld`, slice 8).
 *
 *   node apps/web/scripts/shadow-readold.test.mjs
 *
 * Slice 6 booted the shadow engine with no `readOld`, so the §11.2 gate never
 * sampled a window and `compared / mismatch / uncomparable` stayed 0. This test
 * covers the half that was missing, in three layers:
 *
 *   A. **Digests** — the pure SHA-256 matches the NIST vectors *and* the
 *     package's implementation; the `parts.state` digest is key-order
 *     insensitive, so an object rebuilt in another insertion order cannot read
 *     as divergence.
 *   B. **Mapping** — `DataState` → `ShadowSnapshot`: the five §11.2 collections,
 *     the §4.4 pin-block order, the gate's 50-row `list_order_top50` truncation,
 *     the per-session `message_id_seq`, `parts.ordinal` derived from the render
 *     order, `session_runtime` from `turnPhase` / `turnKey`, and the single
 *     `lastSeq` cursor.
 *   C. **Consistency + end-to-end** — `readOld` reads the store exactly once, so
 *     a store change mid-mapping cannot produce a half-old snapshot; then the
 *     **real** `createWebDataLayer` (real §11.2 gate, real write-behind) over the
 *     **real** `IndexedDbStorage` on the repository's in-memory IndexedDB double
 *     produces a real `window.__niniShadow` with `compared > 0`: one window that
 *     is fully equal, one that diverges (`mismatch > 0`, verdict `rollback`).
 *
 * What this is **not**: a browser test. The shadow engine has no render path by
 * construction (§11.1 P0); the only console-side thing under test is the store's
 * read model and the metrics sheet.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildPackage } from '../../../packages/nini-client-data/scripts/_build.mjs';
import { createFakeIndexedDB } from '../../../packages/nini-client-data/scripts/fake-indexeddb.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');

/* --------------------------------------------------------------- compile */

const clientDataDir = buildPackage();
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-shadow-readold-'));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(webDir, 'src/lib/shadowFrame.ts'),
    path.join(webDir, 'src/lib/shadowTap.ts'),
    path.join(webDir, 'src/lib/shadowReadOld.ts'),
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
    // Types are checked by `tsc --noEmit -p apps/web/tsconfig.json`; here only
    // the emitted JS is needed (`import type … from '@nini/client-data'` cannot
    // resolve under a bare `tsc <files>` run).
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const clientData = await import(pathToFileURL(path.join(clientDataDir, 'index.js')).href);
const readOld = await import(pathToFileURL(path.join(outDir, 'shadowReadOld.js')).href);
const boot = await import(pathToFileURL(path.join(outDir, 'shadowBoot.js')).href);
const frameRules = await import(pathToFileURL(path.join(outDir, 'shadowFrame.js')).href);
const tap = await import(pathToFileURL(path.join(outDir, 'shadowTap.js')).href);

const { SHADOW_FLAG_KEY, SHADOW_ACCOUNT_KEY, SHADOW_METRICS_KEY } = frameRules;

test.after(async () => {
  await boot.stopShadow();
  rmSync(clientDataDir, { recursive: true, force: true });
  rmSync(outDir, { recursive: true, force: true });
});

/* --------------------------------------------------------------- helpers */

function flagStore(value, override) {
  const map = new Map();
  if (value !== undefined) map.set(SHADOW_FLAG_KEY, value);
  if (override !== undefined) map.set(SHADOW_ACCOUNT_KEY, override);
  return { getItem: (key) => (map.has(key) ? map.get(key) : null) };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for an **event** with a hard deadline.
 *
 * Not a guessed delay: the predicate is asked again every few milliseconds and
 * the wait ends the moment the state says the event happened, or fails with the
 * label after `timeoutMs`. A fixed `await sleep(80)` answering "did the gate
 * sample yet?" is the T973 flake: on a loaded runner the answer is a coin flip,
 * and on macOS it was right often enough to look stable.
 */
async function waitFor(probe, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`${label}: still not true after ${timeoutMs}ms`);
    await sleep(5);
  }
}

/** A `DataState` shaped like the store's, with no slices beyond what we read. */
function oldState(overrides = {}) {
  return {
    lastSeq: 0,
    sessions: {},
    sessionOrder: [],
    pinnedIds: [],
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    turnPhase: {},
    turnKey: {},
    ...overrides,
  };
}

/** `candidateSamples` row lookup — the gate's own unit list, not a re-implementation. */
function candidate(snapshot, entityId, field) {
  return clientData
    .candidateSamples(snapshot, snapshot, readOld.sha256Hex)
    .find((item) => item.entity_id === entityId && item.field === field);
}

/* ------------------------------------------------------------ A. digests */

test('sha256Hex matches the NIST vectors and the package digest', () => {
  const vectors = new Map([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    [
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    ],
  ]);
  for (const [input, expected] of vectors) {
    assert.equal(readOld.sha256Hex(input), expected, `vector for "${input}"`);
    assert.equal(clientData.sha256Hex(input), expected, 'the package agrees with NIST');
  }

  // Padding boundaries (55/56/64 bytes) and non-ASCII, both implementations.
  for (const input of ['a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), '影子数据层', '🤖x']) {
    assert.equal(
      readOld.sha256Hex(input),
      clientData.sha256Hex(input),
      `input length ${input.length}`,
    );
  }
});

test('state digest is key-order insensitive and equals the gate serializer', () => {
  const a = { status: 'done', input: { b: 1, a: 'x', nested: { z: true } }, output: [1, 'two'] };
  const b = { output: [1, 'two'], input: { nested: { z: true }, a: 'x', b: 1 }, status: 'done' };

  assert.equal(readOld.stateDigest(a), readOld.stateDigest(b), 'key order must not matter');
  assert.equal(readOld.stateDigest(a), clientData.sha256Hex(clientData.stableSerialize(a)));
  assert.equal(readOld.textDigest('hi'), clientData.sha256Hex('hi'));

  // An unserialisable state is `null`, never a made-up digest.
  assert.equal(readOld.stateDigest({ fn: () => 1 }), null);
});

/* ------------------------------------------------------------ B. mapping */

test('sessions keep the §11.2 fields and the §4.4 pin-block order', () => {
  const state = oldState({
    sessions: {
      ses_a: {
        id: 'ses_a',
        title: 'A',
        pinned_at: null,
        status: 'idle',
        updated_at: '2026-12-10T01:00:00.000Z',
      },
      ses_b: {
        id: 'ses_b',
        title: 'B',
        pinned_at: '2026-12-10T02:00:00.000Z',
        status: 'running',
        updated_at: '2026-12-10T00:00:00.000Z',
      },
    },
    sessionOrder: ['ses_a'],
    pinnedIds: ['ses_b'],
  });
  const snapshot = readOld.shadowOldSnapshot(state);

  assert.deepEqual(
    snapshot.sessions.map((row) => row.id),
    ['ses_b', 'ses_a'],
    'the pinned block comes first, then the timeline',
  );
  assert.deepEqual(
    { ...snapshot.sessions[0], id: undefined },
    {
      id: undefined,
      title: 'B',
      pinned_at: '2026-12-10T02:00:00.000Z',
      status: 'running',
      updated_at: '2026-12-10T00:00:00.000Z',
    },
  );
  assert.equal(candidate(snapshot, 'sessions:*', 'id_set').left.length, 2);
  assert.deepEqual(candidate(snapshot, 'sessions:*', 'list_order_top50').left, ['ses_b', 'ses_a']);
});

test('the gate truncates list_order_top50 at 50 in §4.4 order', () => {
  const sessions = {};
  const sessionOrder = [];
  for (let index = 0; index < 60; index += 1) {
    const id = `ses_${String(index).padStart(2, '0')}`;
    sessions[id] = {
      id,
      title: `会话 ${index}`,
      pinned_at: null,
      status: 'idle',
      // s00 newest → the timeline order below is already §4.4's.
      updated_at: `2026-12-10T00:00:${String(59 - index).padStart(2, '0')}.000Z`,
    };
    sessionOrder.push(id);
  }
  sessions.ses_50.pinned_at = '2026-12-10T01:00:00.000Z';
  sessions.ses_51.pinned_at = '2026-12-10T02:00:00.000Z';

  const snapshot = readOld.shadowOldSnapshot(
    oldState({ sessions, sessionOrder, pinnedIds: ['ses_51', 'ses_50'] }),
  );

  // Every row is mapped (the id set must see all 60)…
  assert.equal(snapshot.sessions.length, 60);
  assert.equal(candidate(snapshot, 'sessions:*', 'id_set').left.length, 60);

  // …and the gate slices the top 50 itself: pin block first, then updated_at.
  const top = candidate(snapshot, 'sessions:*', 'list_order_top50').left;
  assert.equal(top.length, 50);
  assert.deepEqual(top.slice(0, 4), ['ses_51', 'ses_50', 'ses_00', 'ses_01']);
  assert.equal(top[49], 'ses_47');
});

test('messages map the per-session id sequence and the compared fields', () => {
  const state = oldState({
    messages: { ses_1: ['msg_2', 'msg_1'] },
    messageById: {
      msg_1: {
        id: 'msg_1',
        session: 'ses_1',
        role: 'user',
        created_at: '2026-12-10T00:00:00.000Z',
      },
      msg_2: {
        id: 'msg_2',
        session: 'ses_1',
        role: 'assistant',
        created_at: '2026-12-10T00:00:01.000Z',
      },
    },
  });
  const snapshot = readOld.shadowOldSnapshot(state);

  // The store's array order is kept (that is what the gate sorts by created_at).
  assert.deepEqual(
    snapshot.messages.map((row) => row.id),
    ['msg_2', 'msg_1'],
  );
  assert.deepEqual(
    snapshot.messages.map((row) => [row.session_id, row.role, row.created_at]),
    [
      ['ses_1', 'assistant', '2026-12-10T00:00:01.000Z'],
      ['ses_1', 'user', '2026-12-10T00:00:00.000Z'],
    ],
  );
  // `completed_seq` is not recorded by the store: omitted, never invented.
  assert.equal('completed_seq' in snapshot.messages[0], false);

  // The gate's own sequence is sorted by (created_at, id), so it reads msg_1 first.
  assert.deepEqual(candidate(snapshot, 'session:ses_1', 'message_id_seq').left, ['msg_1', 'msg_2']);
});

test('parts map render order, text raw, and matching digests', () => {
  const state = oldState({
    parts: { msg_1: ['prt_a', 'prt_b'] },
    partById: {
      prt_a: { id: 'prt_a', message_id: 'msg_1', type: 'text', text: 'hi' },
      prt_b: { id: 'prt_b', message_id: 'msg_1', type: 'reasoning', text: 'think' },
    },
  });
  const snapshot = readOld.shadowOldSnapshot(state);

  assert.deepEqual(
    snapshot.parts.map((row) => [row.id, row.ordinal, row.text]),
    [
      ['prt_a', 0, 'hi'],
      ['prt_b', 1, 'think'],
    ],
  );
  // The gate hashes `row.text` itself; the digest column is for a human.
  assert.equal(snapshot.parts[0].text_sha256, clientData.sha256Hex('hi'));
  assert.equal(snapshot.parts[0].text_sha256, readOld.textDigest('hi'));

  // The gate compares the parts of one message as an ordered id sequence
  // (`part_order`), not as a per-row `ordinal` — `ordinal` is not in the
  // protocol, so the old unit compared `undefined` on both sides and was blind
  // to a swap (S0/2c). The render order above is still what this side reports,
  // and it is what the digest pins.
  const order = candidate(snapshot, 'parts:msg_1', 'part_order');
  assert.ok(order, 'one order unit per message');
  assert.equal(
    order.left,
    clientData.sha256Hex(JSON.stringify({ canonical: ['prt_a', 'prt_b'], observed: ['prt_a', 'prt_b'] })),
  );
  assert.equal(candidate(snapshot, 'part:prt_a', 'text_sha256').left, clientData.sha256Hex('hi'));
  assert.deepEqual(candidate(snapshot, 'parts:*', 'id_set').left, ['prt_a', 'prt_b']);
});

test('session_runtime and stream_cursors map from turnPhase / turnKey / lastSeq', () => {
  const state = oldState({
    lastSeq: 1234,
    turnPhase: { ses_1: 'generating' },
    turnKey: { ses_1: 'msg_1' },
  });
  const snapshot = readOld.shadowOldSnapshot(state);

  assert.deepEqual(snapshot.session_runtime, [
    { session_id: 'ses_1', phase: 'generating', turn_key: 'msg_1' },
  ]);
  assert.deepEqual(snapshot.stream_cursors, [
    { stream_id: 'global', applied_seq: 1234, persisted_seq: 1234 },
  ]);
  assert.equal(candidate(snapshot, 'session_runtime:ses_1', 'phase').left, 'generating');
  assert.equal(candidate(snapshot, 'cursor:global', 'applied_seq').left, 1234);
});

test('a state missing a slice maps to an empty collection, never a throw', () => {
  const snapshot = readOld.shadowOldSnapshot({ lastSeq: 7 });
  assert.deepEqual(snapshot.sessions, []);
  assert.deepEqual(snapshot.messages, []);
  assert.deepEqual(snapshot.parts, []);
  assert.deepEqual(snapshot.session_runtime, []);
  assert.deepEqual(snapshot.stream_cursors, [
    { stream_id: 'global', applied_seq: 7, persisted_seq: 7 },
  ]);
});

/* ------------------------------------------------------- C. consistency */

test('readOld reads each store slice exactly once (a change mid-mapping cannot split it)', () => {
  let sessionsReads = 0;
  // A store that changes under the mapper: the second read of `sessions` would
  // see a different session. A consistent snapshot reads it once.
  const flaky = {
    lastSeq: 9,
    get sessions() {
      sessionsReads += 1;
      return sessionsReads === 1
        ? {
            ses_1: {
              id: 'ses_1',
              title: 'first',
              pinned_at: null,
              status: 'idle',
              updated_at: 't',
            },
          }
        : {
            ses_2: {
              id: 'ses_2',
              title: 'second',
              pinned_at: null,
              status: 'idle',
              updated_at: 't',
            },
          };
    },
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
  };

  const snapshot = readOld.createShadowReadOld(() => flaky)();
  assert.equal(sessionsReads, 1, 'the store must be read exactly once per sample');
  assert.deepEqual(
    snapshot.sessions.map((row) => row.id),
    ['ses_1'],
  );
  assert.equal(snapshot.sessions[0].title, 'first');
});

test('two samples see two moments — the reader is called once per sample', () => {
  let store = oldState({
    sessions: {
      ses_1: { id: 'ses_1', title: 'now', pinned_at: null, status: 'idle', updated_at: 't' },
    },
  });
  let reads = 0;
  const sample = readOld.createShadowReadOld(() => {
    reads += 1;
    return store;
  });

  const before = sample();
  store = oldState({ sessions: {} });
  const after = sample();

  assert.equal(reads, 2);
  assert.equal(before.sessions.length, 1);
  assert.equal(after.sessions.length, 0);
});

/* ---------------------------------------------------------- D. end-to-end */

const T0 = '2026-12-10T02:00:00.000Z';
const T1 = '2026-12-10T02:00:01.000Z';
const SERVER_ID = 'srv_e2e_readold';
const ANCHOR = 1000;

/** The frames the console would receive for one tiny session. */
function frames() {
  return [
    {
      v: 1,
      seq: 0,
      ts: T1,
      type: 'server.hello',
      session: null,
      data: { server_id: SERVER_ID, version: '1.0.0', protocol: 1 },
    },
    {
      v: 1,
      seq: ANCHOR + 1,
      ts: T1,
      type: 'session.created',
      session: null,
      data: {
        session: {
          id: 'ses_1',
          title: '影子会话',
          status: 'idle',
          created_at: T0,
          updated_at: T1,
          pinned_at: null,
        },
      },
    },
    {
      v: 1,
      seq: ANCHOR + 2,
      ts: T1,
      type: 'message.created',
      session: 'ses_1',
      data: { message: { id: 'msg_1', session: 'ses_1', role: 'user', created_at: T0 } },
    },
    {
      v: 1,
      seq: ANCHOR + 3,
      ts: T1,
      type: 'part.updated',
      session: 'ses_1',
      data: { message_id: 'msg_1', part: { id: 'prt_1', type: 'text', ordinal: 0, text: 'hi' } },
    },
  ];
}

/** What the zustand store holds after those frames (`parseSession` etc.). */
function oldStateAfterFrames(title = '影子会话') {
  return oldState({
    lastSeq: ANCHOR + 3,
    sessions: {
      ses_1: {
        id: 'ses_1',
        title,
        pinned_at: null,
        status: 'idle',
        created_at: T0,
        updated_at: T1,
      },
    },
    sessionOrder: ['ses_1'],
    messages: { ses_1: ['msg_1'] },
    messageById: { msg_1: { id: 'msg_1', session: 'ses_1', role: 'user', created_at: T0 } },
    parts: { msg_1: ['prt_1'] },
    partById: { prt_1: { id: 'prt_1', message_id: 'msg_1', type: 'text', text: 'hi' } },
  });
}

async function bootWith(readOldState, accountOverride) {
  const factory = createFakeIndexedDB();
  const target = {};
  const warnings = [];
  const result = await boot.startShadow({
    serverId: SERVER_ID,
    anchorSeq: ANCHOR,
    store: flagStore('on', accountOverride),
    target,
    warn: (message, detail) => warnings.push([message, detail]),
    hasIndexedDb: () => true,
    now: () => T1,
    readOldState,
    // T973: **no quiet window** (`0`), deliberately.
    //
    // The gate's quiet predicate is `Date.now() - lastEventAt >= quietMs`, i.e. a
    // difference of two millisecond-truncated wall-clock readings, while the
    // timeout it waits on runs on the timer's monotonic clock. A window that
    // really did wait `quietMs` can read back as `quietMs - 1` and is then
    // rejected as `skipped: 'not-quiet'` — counted `uncomparable`, and the
    // *terminal* end of that window (nothing re-arms it without a new frame).
    // Measured: 2/400 runs on macOS with a 20ms window (`skipped: 'not-quiet'`,
    // `compared: 0`, `uncomparable: 1` — the exact sheet CI printed), and this
    // file was red on CI for it. A *longer* window does not help: the boundary
    // is at `quietMs - 1` for every length.
    //
    // This file's subject is `readOld` turning the gate on, so it pins the
    // comparison, not the clock: the quiet + flush rules stay covered
    // deterministically (fake timer) by
    // `packages/nini-client-data/scripts/shadow-compare.test.mjs`. Sampling
    // immediately still exercises the gate's own flush handshake (§11.2
    // "flushed"), because write-behind holds the four mutations when the window
    // is taken.
    shadowQuietMs: 0,
    shadowMinCompared: 1,
    lifecycle: null,
    loadModule: async () => ({
      sha256Hex: clientData.sha256Hex,
      createWebDataLayer: clientData.createWebDataLayer,
      createStorage: (name) => new clientData.IndexedDbStorage({ factory, databaseName: name }),
    }),
  });
  assert.equal(result.status, 'running', `boot degraded: ${result.reason ?? ''}`);
  return { factory, target, warnings, layer: result.layer };
}

/**
 * Feed the frames, then **wait for the gate's window** and return both the
 * published sheet and the window the gate actually recorded.
 *
 * The window is what the assertions need to name when they fail: a sheet says
 * `compared: 0`, only the window says *why* (`skipped: 'not-quiet'` vs
 * `'flush-pending'` vs `'read-failed'`) — the difference between "the gate has
 * not looked yet" and "the gate looked and rejected the evidence".
 */
async function sampleSheet(layer, target) {
  for (const frame of frames()) tap.publishShadowFrame(frame);
  await boot.shadowIdle();
  const windows = await waitFor(
    () => (layer.opsGate?.windows.length ? layer.opsGate.windows : null),
    'the §11.2 gate must take a window once the frames are in',
  );
  const [windowMetric] = windows;
  return {
    sheet: target[SHADOW_METRICS_KEY],
    window: {
      sample_point: windowMetric.sample_point,
      skipped: windowMetric.skipped,
      compared: windowMetric.compared,
    },
  };
}

test('end-to-end: readOld turns the §11.2 gate on — an equal window reports compared > 0', async () => {
  const { layer, target, warnings } = await bootWith(() => oldStateAfterFrames(), 'case-equal');

  try {
    const { sheet, window } = await sampleSheet(layer, target);
    console.log('window.__niniShadow (equal) =', JSON.stringify(sheet));

    assert.ok(sheet, 'window.__niniShadow must be published');
    assert.ok(
      sheet.compared > 0,
      `compared must move off 0 (got ${sheet.compared}; window=${JSON.stringify(window)})`,
    );
    assert.equal(sheet.mismatch, 0, 'both sides describe the same rows');
    assert.equal(sheet.uncomparable, 0, 'no field may be unreadable on either side');
    assert.equal(sheet.window_index, 1);
    assert.equal(sheet.verdict, 'continue', 'one window never promotes');
    assert.deepEqual(warnings, []);
  } finally {
    // Stop even when an assertion above failed: leaving the layer running makes
    // the next `startShadow()` short-circuit (it is idempotent and returns the
    // *previous* boot's layer + target), which turns one red into three (T973).
    await boot.stopShadow();
  }
});

test('end-to-end: a divergent row is a real mismatch and the verdict is rollback', async () => {
  const { factory, layer, target, warnings } = await bootWith(
    () => oldStateAfterFrames('影子会话（旧）'),
    'case-diverged',
  );

  try {
    const { sheet, window } = await sampleSheet(layer, target);
    console.log('window.__niniShadow (diverged) =', JSON.stringify(sheet));

    // Without this, a layer that never published reads as
    // `TypeError: Cannot read properties of undefined (reading 'compared')` —
    // the first CI failure of T973 hid behind exactly that.
    assert.ok(sheet, 'window.__niniShadow must be published');
    assert.ok(
      sheet.compared > 0,
      `compared must move off 0 (got ${sheet.compared}; window=${JSON.stringify(window)})`,
    );
    assert.ok(sheet.mismatch > 0, `title differs → mismatch (got ${sheet.mismatch})`);
    assert.equal(sheet.verdict, 'rollback', 'a real mismatch is never averaged away');
    assert.deepEqual(warnings, []);
  } finally {
    // See the equal case: a live layer here would short-circuit the next boot.
    await boot.stopShadow();
  }

  // §11.2 "差异只记录，不自动采纳": the evidence outlives the tab, desensitised —
  // entity + field + window + two value digests, never the text itself.
  const accountKey = 'case-diverged';
  const reopened = new clientData.IndexedDbStorage({
    factory,
    databaseName: `nini-shadow-${accountKey}`,
  });
  await reopened.open({ server_id: SERVER_ID, user_id: 'web', account_key: accountKey });
  // `scan` is a host-view method (§6.1); `HOST0` comes from the package so the
  // test cannot drift from the host the layer itself addresses.
  const mismatches = await reopened.for(clientData.HOST0).scan('mismatches');
  await reopened.close();

  const titleEvidence = mismatches.find(
    (row) => row.entity_id === 'session:ses_1' && row.field === 'title',
  );
  assert.ok(titleEvidence, `title evidence must be persisted (got ${JSON.stringify(mismatches)})`);
  assert.equal(titleEvidence.sample_point, 'w1');
  assert.equal(titleEvidence.left_kind, 'string');
  assert.match(titleEvidence.left_digest, /^[0-9a-f]{16}$/);
  assert.equal(
    JSON.stringify(titleEvidence).includes('影子会话'),
    false,
    'no transcript text leaked',
  );
});

test('pagehide stops the shadow layer (write-behind tail flushed, not lost)', async () => {
  const listeners = new Map();
  const removed = [];
  const lifecycle = {
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => removed.push([type, listener]),
  };

  const result = await boot.startShadow({
    serverId: SERVER_ID,
    anchorSeq: ANCHOR,
    store: flagStore('on', 'case-pagehide'),
    target: {},
    hasIndexedDb: () => true,
    readOldState: () => oldStateAfterFrames(),
    // Same reason as `bootWith`: a positive quiet window can be rejected by the
    // gate's millisecond-truncated `Date.now()` delta (T973). This test never
    // waits for a window — it closes the page — so it simply must not race one.
    shadowQuietMs: 0,
    shadowMinCompared: 1,
    lifecycle,
    loadModule: async () => ({
      sha256Hex: clientData.sha256Hex,
      createWebDataLayer: clientData.createWebDataLayer,
      createStorage: (name) =>
        new clientData.IndexedDbStorage({ factory: createFakeIndexedDB(), databaseName: name }),
    }),
  });
  try {
    assert.equal(result.status, 'running');
    assert.equal(typeof listeners.get('pagehide'), 'function', 'the boot must subscribe');

    // The page closes: the handler runs `stopShadow()` (detach → flush → close).
    listeners.get('pagehide')();
    await sleep(60);

    const sheet = boot.shadowMetrics();
    assert.equal(sheet?.mode, 'off', 'the layer must be stopped, not left half open');
    assert.equal(sheet.persisted_seq, sheet.applied_seq, 'the ≤200ms tail must be landed');
    assert.ok(
      removed.some(
        ([type, listener]) => type === 'pagehide' && listener === listeners.get('pagehide'),
      ),
      'stopping must remove the listener (a bfcache restore re-boots)',
    );
  } finally {
    await boot.stopShadow();
  }
});
