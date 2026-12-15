#!/usr/bin/env node
/**
 * shadow-compare (§11.2 "可证伪口径") on the real `src/*.ts`:
 *
 *   node packages/nini-client-data/scripts/shadow-compare.test.mjs
 *
 * Covered, one test per rule:
 *   sha256          the in-module digest matches node:crypto (parts text hash)
 *   coverage        every §11.2 collection/field produces a `(entity, field)` unit
 *   pass            equal snapshots in a silent, flushed window pass
 *   mismatch        a differing field is counted, recorded desensitised, and the
 *                   verdict is rollback
 *   uncomparable     entity on one side only fails the window (never a pass)
 *   parts hash       same-length different text is caught by SHA-256
 *   not quiet        sampling mid-stream is skipped and uncomparable
 *   two clocks       the timeout's firing is the silence proof: a window it
 *                    opened is compared even when the wall clock reads quietMs-1
 *   timer clear      a superseded quiet timer is cleared, not sampled
 *   flush pending    sampling before write-behind flushes is skipped
 *   M                compared < minCompared fails even with zero mismatches
 *   quiet timer      499ms → no window, 500ms → window
 *   promotion        20×1000 with 0/0 + restart + migration; absolute, no averages
 *   reset            a failing window resets the streak; a fix recounts from 1
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackage, loadPackage } from './_build.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const {
  SHADOW_FIELDS,
  SHADOW_GATE_DEFAULTS,
  ShadowCompareGate,
  candidateSamples,
  memoryMismatchWriter,
  promotionVerdict,
  sha256Hex,
  stableSerialize,
} = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* ------------------------------------------------------------------ helpers */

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
    pending() {
      return timers.size;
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

/**
 * **Production's two clocks**, deliberately out of step.
 *
 * `manualTimer()` above advances *one* clock for both the timeout and `now()`,
 * so it cannot see the defect: the gate proves "quietMs of silence" by
 * re-reading a clock that is **not** the one the timeout waited on. Production
 * reads `Date.now()` (two millisecond-truncated wall-clock readings) while the
 * timeout runs on the timer's monotonic clock, and the two disagree by about a
 * millisecond — a window that really waited reads back `quietMs - 1`.
 *
 * Only a *divergence* between the two clocks reproduces T977, which is why
 * `manualTimer()` and the "499/500ms" test above are blind to it: they move one
 * clock for both. The shape here is the one the issue measured
 * (`setTimeout(20)` → `Date.now()-t0 === 19`, 7/2000 on macOS).
 */
function twoClockTimer({ lagMs = 1, start = 1_000 } = {}) {
  let timerClock = 0;
  let wallClock = start;
  let nextId = 1;
  const timers = new Map();
  const delays = [];
  return {
    /** The wall clock (`Date.now()` in production). */
    now: () => wallClock,
    /** The delays each `setTimeout` was asked for — no fudge factor allowed. */
    delays,
    setTimeout(handler, ms) {
      const id = nextId;
      nextId += 1;
      delays.push(ms);
      timers.set(id, { handler, at: timerClock + ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    /** `ms` pass on the timer's clock; the wall clock advances `ms - lagMs`. */
    async fire(ms) {
      timerClock += ms;
      wallClock += ms - lagMs;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= timerClock)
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

const T = (seconds) => `2026-12-10T00:00:${String(seconds).padStart(2, '0')}.000Z`;

function snapshot(overrides = {}) {
  return {
    sessions: [
      { id: 's1', title: 'hello', pinned_at: null, status: 'idle', updated_at: T(9) },
      { id: 's2', title: 'other', pinned_at: T(5), status: 'running', updated_at: T(8) },
    ],
    messages: [
      { id: 'm1', session_id: 's1', created_at: T(1), role: 'user', completed_seq: 1 },
      { id: 'm2', session_id: 's1', created_at: T(2), role: 'assistant', completed_seq: 2 },
      { id: 'm3', session_id: 's2', created_at: T(3), role: 'user', completed_seq: 3 },
    ],
    parts: [
      { id: 'p1', session_id: 's1', message_id: 'm1', text: 'abc', state: { k: 1 } },
      { id: 'p2', session_id: 's1', message_id: 'm2', text: 'def', state: { k: 2 } },
    ],
    session_runtime: [{ session_id: 's1', phase: 'running', turn_key: 't1' }],
    stream_cursors: [{ stream_id: 'global', applied_seq: 10, persisted_seq: 10 }],
    ...overrides,
  };
}

function gateFor(readNew, readOld, options = {}) {
  const timer = manualTimer();
  const asReader = (value) => (typeof value === 'function' ? value : () => value);
  const gate = new ShadowCompareGate({
    readNew: asReader(readNew),
    readOld: asReader(readOld),
    timer,
    now: timer.now,
    minCompared: 20,
    ...options,
  });
  gate.start();
  return { gate, timer };
}

const metric = (index, overrides = {}) => ({
  window_index: index,
  sample_point: `w${index}`,
  quiet_ms: 500,
  flushed: true,
  skipped: null,
  compared: 1000,
  mismatch: 0,
  uncomparable: 0,
  mismatch_ratio: 0,
  passed: true,
  ...overrides,
});

/* ------------------------------------------------------------------- sha256 */

test('sha256Hex matches known vectors and node:crypto', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  for (const text of [
    'a'.repeat(55),
    'a'.repeat(56),
    '你好，nini',
    JSON.stringify({ b: 1, a: [2] }),
  ]) {
    assert.equal(sha256Hex(text), createHash('sha256').update(text, 'utf8').digest('hex'));
  }
  assert.equal(
    stableSerialize({ b: 1, a: 2 }),
    stableSerialize({ a: 2, b: 1 }),
    'key order is irrelevant',
  );
});

/* ----------------------------------------------------------------- coverage */

test('candidateSamples covers every §11.2 collection and field', () => {
  const rows = candidateSamples(snapshot(), snapshot());
  const fields = new Set(rows.map((row) => `${row.entity_id.split(':')[0]}:${row.field}`));
  for (const field of SHADOW_FIELDS.sessions) assert.ok(fields.has(`session:${field}`), field);
  for (const field of SHADOW_FIELDS.messages) assert.ok(fields.has(`message:${field}`), field);
  for (const field of SHADOW_FIELDS.parts) assert.ok(fields.has(`part:${field}`), field);
  for (const field of SHADOW_FIELDS.session_runtime)
    assert.ok(fields.has(`session_runtime:${field}`));
  for (const field of SHADOW_FIELDS.stream_cursors) assert.ok(fields.has(`cursor:${field}`));
  assert.ok(fields.has('sessions:id_set'));
  assert.ok(fields.has('sessions:list_order_top50'));
  assert.ok(fields.has('session:message_id_seq'));
  assert.ok(fields.has('parts:id_set'));
  assert.ok(fields.has('parts:part_order'), 'parts order is a unit of its own');
  // 10 session + 11 message + (1 id_set + 2 orders + 2×2 fields) part + 2 runtime
  // + 2 cursor units.
  assert.equal(rows.length, 32);
  // The top-50 order derives from pinned_at then updated_at (§4.4).
  const order = rows.find((row) => row.field === 'list_order_top50');
  assert.deepEqual(order.left, ['s2', 's1']);
});

/* --------------------------------------------------------------- gate: pass */

test('equal snapshots in a silent, flushed window pass', async () => {
  const { gate, timer } = gateFor(snapshot(), snapshot());
  gate.noteEvent();
  await timer.advance(500);

  const [window] = gate.windows;
  assert.equal(window.sample_point, 'w1');
  assert.equal(window.compared, 32);
  assert.equal(window.mismatch, 0);
  assert.equal(window.uncomparable, 0);
  assert.equal(window.mismatch_ratio, 0);
  assert.equal(window.passed, true);
  assert.equal(gate.streak, 1);
  assert.equal(gate.summary().verdict, 'continue');
});

/* ------------------------------------------------------------ gate: mismatch */

test('a differing field fails the window, is recorded desensitised, and verdicts rollback', async () => {
  const writer = memoryMismatchWriter();
  const next = snapshot({
    sessions: [
      { id: 's1', title: 'hello', pinned_at: null, status: 'running', updated_at: T(9) },
      { id: 's2', title: 'other', pinned_at: T(5), status: 'running', updated_at: T(8) },
    ],
  });
  const { gate, timer } = gateFor(next, snapshot(), { writeMismatch: writer.write });
  gate.noteEvent();
  await timer.advance(500);

  const [window] = gate.windows;
  assert.equal(window.mismatch, 1);
  assert.equal(window.uncomparable, 0);
  assert.equal(window.passed, false);
  assert.equal(gate.streak, 0);
  assert.equal(gate.verdict().verdict, 'rollback');

  assert.equal(writer.samples.length, 1);
  const [sample] = writer.samples;
  assert.equal(sample.entity_id, 'session:s1');
  assert.equal(sample.field, 'status');
  assert.equal(sample.sample_point, 'w1');
  assert.equal(sample.left_kind, 'string');
  assert.notEqual(sample.left_digest, sample.right_digest);
  // Desensitised: no raw value ever leaves the gate.
  assert.equal(JSON.stringify(sample).includes('running'), false);
});

/* --------------------------------------------------------- gate: uncomparable */

test('an entity present on only one side is uncomparable — never a pass', async () => {
  const next = snapshot({
    sessions: [
      { id: 's1', title: 'hello', pinned_at: null, status: 'idle', updated_at: T(9) },
      { id: 's2', title: 'other', pinned_at: T(5), status: 'running', updated_at: T(8) },
      { id: 's3', title: 'only-new', pinned_at: null, status: 'idle', updated_at: T(7) },
    ],
  });
  const { gate, timer } = gateFor(next, snapshot());
  gate.noteEvent();
  await timer.advance(500);

  const [window] = gate.windows;
  assert.ok(window.compared > 0, 'the shared entities are still compared');
  assert.equal(window.mismatch, 2, 'the id set and the top-50 order both diverge');
  assert.ok(window.uncomparable >= 4, 'the missing session contributes its four fields');
  assert.equal(window.passed, false);
});

test('parts text is compared by SHA-256, so same-length edits are caught', async () => {
  const next = snapshot({
    parts: [
      { id: 'p1', session_id: 's1', message_id: 'm1', text: 'abd', state: { k: 1 } },
      { id: 'p2', session_id: 's1', message_id: 'm2', text: 'def', state: { k: 2 } },
    ],
  });
  const { gate, timer } = gateFor(next, snapshot());
  gate.noteEvent();
  await timer.advance(500);

  assert.equal(gate.windows[0].mismatch, 1);
  assert.equal(gate.verdict().verdict, 'rollback');
});

test('parts order is its own unit: the same rows in the opposite order is a mismatch', async () => {
  // Same ids, same text, same state — *only* the emitted order differs, which
  // every per-field unit is blind to. This is the drift the old `ordinal`
  // comparison hid (it read a field the protocol does not have, so both sides
  // compared `undefined` and the window stayed green).
  const ordered = snapshot({
    parts: [
      { id: 'p1', session_id: 's1', message_id: 'm1', text: 'abc', state: { k: 1 } },
      { id: 'p2', session_id: 's1', message_id: 'm1', text: 'def', state: { k: 2 } },
    ],
  });
  const reversed = snapshot({ parts: [...ordered.parts].reverse() });

  const writer = memoryMismatchWriter();
  const { gate, timer } = gateFor(reversed, ordered, { writeMismatch: writer.write });
  gate.noteEvent();
  await timer.advance(500);

  const [window] = gate.windows;
  assert.equal(window.mismatch, 1, 'exactly the order unit diverges');
  assert.equal(window.uncomparable, 0);
  assert.equal(window.passed, false);
  assert.equal(gate.verdict().verdict, 'rollback');

  const [sample] = writer.samples;
  assert.equal(sample.entity_id, 'parts:m1', 'one order unit per message');
  assert.equal(sample.field, 'part_order');
  assert.notEqual(sample.left_digest, sample.right_digest);
  assert.equal(JSON.stringify(sample).includes('abc'), false, 'no transcript text leaves the gate');
});

test('the same parts in the same order are equal, whatever the ids look like', () => {
  const parts = [
    { id: 'oc_msg_x:2', session_id: 's1', message_id: 'm1', text: 'a', state: { k: 1 } },
    { id: 'oc_msg_x:10', session_id: 's1', message_id: 'm1', text: 'b', state: { k: 2 } },
  ];
  const units = candidateSamples(snapshot({ parts }), snapshot({ parts }));
  const order = units.find((unit) => unit.field === 'part_order');
  assert.ok(order, 'the parts order unit exists');
  assert.equal(order.entity_id, 'parts:m1');
  assert.equal(order.left, order.right, 'identical sequences hash the same');

  // `...:2` and `...:10` in canonical order hash differently from the reversed
  // pair, so a store that swaps them cannot pass on equality of content.
  const swapped = candidateSamples(
    snapshot({ parts: [parts[1], parts[0]] }),
    snapshot({ parts }),
  ).find((unit) => unit.field === 'part_order');
  assert.notEqual(swapped.left, swapped.right);
});

test('an undecryptable field counts as uncomparable, not as equal', async () => {
  const next = snapshot({
    parts: [
      {
        id: 'p1',
        session_id: 's1',
        message_id: 'm1',
        text: { __unavailable: 'decrypt-failed' },
        state: { k: 1 },
      },
      { id: 'p2', session_id: 's1', message_id: 'm2', text: 'def', state: { k: 2 } },
    ],
  });
  const { gate, timer } = gateFor(next, snapshot());
  gate.noteEvent();
  await timer.advance(500);
  assert.equal(gate.windows[0].mismatch, 0);
  assert.equal(gate.windows[0].uncomparable, 1);
  assert.equal(gate.windows[0].passed, false);
});

/* ------------------------------------------------------- gate: silent windows */

test('sampling mid-stream is skipped and counted as uncomparable', async () => {
  const { gate } = gateFor(snapshot(), snapshot());
  gate.noteEvent(); // now = 0, quiet needs 500ms
  const window = await gate.sampleWindow();
  assert.equal(window.skipped, 'not-quiet');
  assert.equal(window.compared, 0);
  assert.equal(window.uncomparable, 1);
  assert.equal(window.passed, false);
  assert.equal(gate.streak, 0);
});

test('sampling before write-behind flushed is skipped and counted as uncomparable', async () => {
  let flushed = false;
  let flushCalls = 0;
  const { gate } = gateFor(snapshot(), snapshot(), {
    isFlushed: () => flushed,
    flush: () => {
      flushCalls += 1;
    },
  });
  const window = await gate.sampleWindow();
  assert.equal(flushCalls, 1, 'the gate asked write-behind to flush');
  assert.equal(window.skipped, 'flush-pending');
  assert.equal(window.uncomparable, 1);
  assert.equal(window.passed, false);

  flushed = true;
  const second = await gate.sampleWindow();
  assert.equal(second.skipped, null);
  assert.equal(second.passed, true);
});

test('a window below M fails even with zero mismatches and zero uncomparables', async () => {
  const { gate, timer } = gateFor(snapshot(), snapshot(), { minCompared: 1000 });
  gate.noteEvent();
  await timer.advance(500);
  assert.equal(gate.windows[0].compared, 32);
  assert.equal(gate.windows[0].mismatch, 0);
  assert.equal(gate.windows[0].uncomparable, 0);
  assert.equal(gate.windows[0].passed, false);
});

test('the quiet window is exactly 500ms: 499ms is not enough', async () => {
  const { gate, timer } = gateFor(snapshot(), snapshot());
  gate.noteEvent();
  await timer.advance(499);
  assert.equal(gate.windows.length, 0);
  await timer.advance(1);
  assert.equal(gate.windows.length, 1);
  assert.equal(gate.windows[0].quiet_ms, 500);
});

test('a window the quiet timer opened is evidence, even when the wall clock reads quietMs-1', async () => {
  const timer = twoClockTimer({ lagMs: 1 });
  const gate = new ShadowCompareGate({
    readNew: () => snapshot(),
    readOld: () => snapshot(),
    timer,
    now: timer.now,
    quietMs: 20,
    minCompared: 1,
  });
  gate.start();
  gate.noteEvent(); // wall clock 1000, timeout due 20ms from now on the timer's clock

  await timer.fire(20); // the timeout is due, but `now() - lastEventAt === 19`

  assert.deepEqual(timer.delays, [20], 'the timer waits exactly the quiet window — no +1 slack');
  assert.equal(gate.windows.length, 1, 'the fired timer sampled one window');
  const [window] = gate.windows;
  assert.equal(window.quiet_ms, 20);
  assert.equal(
    window.skipped,
    null,
    `a window the timer itself opened must not be dropped as not-quiet (got ${window.skipped})`,
  );
  assert.ok(window.compared > 0, 'the clean window is compared, not discarded');
  assert.equal(window.uncomparable, 0);
  assert.equal(window.passed, true);
  assert.equal(gate.streak, 1, 'a clean window keeps the §11.2 streak alive');
});

test('the quiet-timer exemption does not leak into a direct sample', async () => {
  // `sampleWindow()` did not wait for a timeout, so nothing has established the
  // silence: it keeps asking the clock, and a mid-stream call still refuses.
  const timer = twoClockTimer({ lagMs: 1 });
  const gate = new ShadowCompareGate({
    readNew: () => snapshot(),
    readOld: () => snapshot(),
    timer,
    now: timer.now,
    quietMs: 20,
    minCompared: 1,
  });
  gate.start();
  gate.noteEvent();
  const window = await gate.sampleWindow();
  assert.equal(window.skipped, 'not-quiet');
  assert.equal(window.uncomparable, 1);
  assert.equal(window.passed, false);
});

test('a superseded quiet timer is cleared, so only the last event opens a window', async () => {
  const timer = twoClockTimer({ lagMs: 1 });
  const gate = new ShadowCompareGate({
    readNew: () => snapshot(),
    readOld: () => snapshot(),
    timer,
    now: timer.now,
    quietMs: 20,
    minCompared: 1,
  });
  gate.start();
  gate.noteEvent();
  await timer.fire(10); // a second frame lands before the first window opened
  gate.noteEvent();
  await timer.fire(20);
  assert.equal(gate.windows.length, 1, 'exactly one window, opened by the last event');
  assert.equal(gate.windows[0].skipped, null);
});

test('a read failure is skipped, not a false pass', async () => {
  const timer = manualTimer();
  const gate = new ShadowCompareGate({
    readNew: () => {
      throw new Error('decrypt blew up');
    },
    readOld: () => snapshot(),
    timer,
    now: timer.now,
    minCompared: 1,
  });
  gate.start();
  gate.noteEvent();
  await timer.advance(500);
  assert.equal(gate.windows[0].skipped, 'read-failed');
  assert.equal(gate.windows[0].passed, false);
});

/* ---------------------------------------- T981: skipped windows wait for a frame */

test('flush-pending skip does not self-retry: it waits for the next frame and stays a fail', async () => {
  let flushed = false;
  let reads = 0;
  const { gate, timer } = gateFor(
    () => {
      reads += 1;
      return snapshot();
    },
    snapshot(),
    { isFlushed: () => flushed, flush: () => undefined },
  );
  gate.start();
  gate.noteEvent();
  await timer.advance(500);
  assert.equal(gate.windows[0].skipped, 'flush-pending');
  assert.equal(gate.windows[0].passed, false);
  assert.equal(gate.windows[0].uncomparable, 1);
  assert.equal(gate.streak, 0);
  assert.equal(reads, 0, 'no compare ran in a skipped window');
  assert.equal(timer.pending(), 0, 'a skipped window must not re-arm itself');

  flushed = true;
  await timer.advance(5_000);
  assert.equal(gate.windows.length, 1, 'no timer fires without a new frame — no silent retry');
  assert.equal(reads, 0);

  gate.noteEvent();
  await timer.advance(500);
  assert.equal(gate.windows.length, 2);
  assert.equal(gate.windows[1].skipped, null);
  assert.equal(gate.windows[1].passed, true);
  assert.equal(gate.streak, 1, 'the next frame re-arms the count from 0 to 1');
});

test('read-failed skip does not self-retry: it waits for the next frame and stays a fail', async () => {
  let fail = true;
  const { gate, timer } = gateFor(
    () => {
      if (fail) throw new Error('read exploded');
      return snapshot();
    },
    snapshot(),
  );
  gate.start();
  gate.noteEvent();
  await timer.advance(500);
  assert.equal(gate.windows[0].skipped, 'read-failed');
  assert.equal(gate.windows[0].passed, false);
  assert.equal(gate.windows[0].uncomparable, 1);
  assert.equal(gate.streak, 0);
  assert.equal(timer.pending(), 0, 'a skipped window must not re-arm itself');

  fail = false;
  await timer.advance(5_000);
  assert.equal(gate.windows.length, 1, 'no timer fires without a new frame — no silent retry');

  gate.noteEvent();
  await timer.advance(500);
  assert.equal(gate.windows.length, 2);
  assert.equal(gate.windows[1].skipped, null);
  assert.equal(gate.windows[1].passed, true);
  assert.equal(gate.streak, 1);
});

test('a foreground sample joins the timer-opened window already in flight (T983 boundary)', async () => {
  let release;
  let started = 0;
  const gateOpen = new Promise((resolve) => {
    release = resolve;
  });
  const timer = manualTimer();
  const gate = new ShadowCompareGate({
    readNew: async () => {
      started += 1;
      await gateOpen;
      return snapshot();
    },
    readOld: () => snapshot(),
    timer,
    now: timer.now,
    minCompared: 20,
  });
  gate.start();
  gate.noteEvent();
  await timer.advance(500); // timer fires and starts the window; readNew parks on gateOpen
  assert.equal(started, 1);
  assert.equal(timer.pending(), 0);
  const foreground = gate.sampleWindow(); // sees #inflight and returns that same promise
  release();
  const window = await foreground;
  assert.equal(started, 1, 'the foreground call joined #inflight; it did not start a second read');
  assert.equal(gate.windows.length, 1, 'one window, not two');
  assert.equal(window.skipped, null, 'the timer-opened window keeps its silence evidence');
  assert.equal(window.passed, true);
});

/* --------------------------------------------------------------- promotion */

test('promotion needs 20 consecutive admissible windows plus restart + migration', async () => {
  assert.deepEqual(
    {
      n: SHADOW_GATE_DEFAULTS.requiredWindows,
      m: SHADOW_GATE_DEFAULTS.minCompared,
      q: SHADOW_GATE_DEFAULTS.quietMs,
    },
    { n: 20, m: 1000, q: 500 },
  );

  const { gate } = gateFor(snapshot(), snapshot(), { minCompared: 20, requiredWindows: 20 });
  for (let i = 0; i < 20; i += 1) await gate.sampleWindow();
  assert.equal(gate.streak, 20);
  assert.equal(gate.windows.length, 20);
  // Absolute zero but no out-of-band proof yet → still "continue".
  assert.equal(gate.verdict().verdict, 'continue');
  assert.ok(gate.verdict().reasons.some((reason) => reason.includes('读回')));

  gate.recordRestartReadback(true);
  assert.equal(gate.verdict().verdict, 'continue', 'migration drill is still missing');
  gate.recordMigrationDrill(true);
  assert.equal(gate.verdict().verdict, 'promotable');

  // A failed restart readback invalidates the claim.
  gate.recordRestartReadback(false);
  assert.equal(gate.verdict().verdict, 'continue');
});

test('a failing window resets the streak, and a fix recounts from window 1', async () => {
  let current = snapshot();
  const { gate } = gateFor(() => current, snapshot(), { minCompared: 20, requiredWindows: 3 });
  gate.recordRestartReadback(true);
  gate.recordMigrationDrill(true);

  await gate.sampleWindow();
  await gate.sampleWindow();
  assert.equal(gate.streak, 2);

  current = snapshot({
    sessions: [
      { id: 's1', title: 'changed', pinned_at: null, status: 'idle', updated_at: T(9) },
      { id: 's2', title: 'other', pinned_at: T(5), status: 'running', updated_at: T(8) },
    ],
  });
  await gate.sampleWindow();
  assert.equal(gate.streak, 0, 'a failing window resets the count');
  assert.equal(gate.verdict().verdict, 'rollback');

  gate.reset();
  assert.equal(gate.windows.length, 0, 'recount from window 1 after the fix');
  current = snapshot();
  for (let i = 0; i < 3; i += 1) await gate.sampleWindow();
  assert.equal(gate.streak, 3);
  assert.equal(gate.verdict().verdict, 'promotable');
});

test('promotionVerdict is absolute: one historical mismatch blocks, no average path', () => {
  const clean = Array.from({ length: 20 }, (_, index) => metric(index + 1));
  const evidence = { restart_readback: true, migration_drill: true };
  assert.equal(promotionVerdict(clean, evidence).verdict, 'promotable');

  const oneBad = clean.map((row, index) =>
    index === 3 ? metric(4, { mismatch: 1, mismatch_ratio: 1 / 1000, passed: false }) : row,
  );
  const decision = promotionVerdict(oneBad, evidence);
  assert.equal(decision.verdict, 'rollback');
  assert.ok(decision.reasons[0].includes('mismatch=1'));

  const short = Array.from({ length: 19 }, (_, index) => metric(index + 1));
  assert.equal(promotionVerdict(short, evidence).verdict, 'continue');

  const uncomparable = clean.map((row, index) =>
    index === 10 ? metric(11, { uncomparable: 1, passed: false }) : row,
  );
  assert.equal(promotionVerdict(uncomparable, evidence).verdict, 'continue');

  const skipped = clean.map((row, index) =>
    index === 10
      ? metric(11, { skipped: 'not-quiet', compared: 0, uncomparable: 1, passed: false })
      : row,
  );
  assert.equal(promotionVerdict(skipped, evidence).verdict, 'continue');

  const soaked = {
    ...evidence,
    soak: { hours: 72, lost_events: 1, duplicate_applies: 0, persisted_regressions: 0 },
  };
  assert.equal(promotionVerdict(clean, soaked).verdict, 'continue', 'soak loss blocks promotion');
  const soakOk = {
    ...evidence,
    soak: { hours: 72, lost_events: 0, duplicate_applies: 0, persisted_regressions: 0 },
  };
  assert.equal(promotionVerdict(clean, soakOk).verdict, 'promotable');
  assert.equal(promotionVerdict(clean, evidence).soak, 'missing');
});
