#!/usr/bin/env node
/**
 * S0 slice 2b — instance-level host isolation on the real `src/*.ts`:
 *
 *   node packages/nini-client-data/scripts/host-isolation.test.mjs
 *
 * The invariant: **one `EventApplier` instance = one host, one `WriteBehind`
 * instance = one host** (ADR-0045). Cross-host damage is therefore structurally
 * impossible rather than "avoided by remembering to pass a host":
 *
 *   ISO-1  two hosts at the same `seq` both land — the gap buffer is not a
 *          shared key space, so neither frame overwrites the other
 *   ISO-2  B's `server.hello` does not rebuild A and does not clear A's dedupe
 *          table (A's `rebuild_epoch`, dedupe size, mode, server_id unchanged)
 *   ISO-3  `resync(A)` (i.e. `startRebuild()` on A) leaves B's dedupe table and
 *          gap buffer non-empty and unchanged; B's frames still apply after
 *   ISO-4  write-behind: A's `advance(500)` never lifts B's `persisted_seq`
 *          above its own 200 (a restart of B resumes at 200, not 500)
 *   ISO-5  a frame stamped with another host throws — not applied, not ignored
 *   ISO-6  `hosts()` on a fresh scope is `[]`, and nothing on the event path
 *          writes a registry row (the composition root owns that write)
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackage, loadPackage } from './_build.mjs';
import { NOW, scope, sessionDoc } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const { EventApplier, HOST0, MemoryStorage, WriteBehind } = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const now = () => NOW;
/** Two physical machines. HOST0 is the real constant; the second is a plain id. */
const HOST_A = HOST0;
const HOST_B = /** @type {any} */ ('host1');

const frame = (seq, type, data, session = 'ses_1') => ({
  v: 1,
  seq,
  ts: NOW,
  type,
  session,
  data,
});
const sessionRow = (overrides = {}) => ({
  session: { id: 'ses_1', title: 'hello', status: 'idle', updated_at: NOW, ...overrides },
});
const messageRow = (id, title) => ({
  message: { id, session: 'ses_1', role: 'user', title, created_at: NOW },
});
const hello = (serverId, bootId) => ({
  v: 1,
  seq: 0,
  type: 'server.hello',
  data: { server_id: serverId, boot_id: bootId },
});
const put = (store, key, doc) => ({ store, key, op: 'put', doc });

function newApplier(host, options = {}) {
  return new EventApplier({
    host,
    accountId: 'acc_1',
    serverId: host === HOST_A ? 'srv_a' : 'srv_b',
    epoch: host === HOST_A ? 'srv_a:boot_1' : 'srv_b:boot_1',
    now,
    ...options,
  });
}

async function openTwoHosts() {
  const base = new MemoryStorage({ now });
  await base.open(scope);
  return base;
}

/* ------------------------------------------------------------------ ISO-1 */

test('ISO-1: two hosts at the same seq both land — no shared buffer key', async () => {
  const base = await openTwoHosts();
  const a = newApplier(HOST_A, { appliedSeq: 100 });
  const b = newApplier(HOST_B, { appliedSeq: 100 });
  assert.equal(a.host, HOST_A);
  assert.equal(b.host, HOST_B);

  // Both open a gap and buffer the *same* seq with different content.
  const aBuffered = a.push(frame(103, 'message.created', messageRow('msg_1', 'from-a')));
  const bBuffered = b.push(frame(103, 'message.created', messageRow('msg_1', 'from-b')));
  assert.equal(aBuffered.kind, 'buffered');
  assert.equal(bBuffered.kind, 'buffered');
  assert.equal(a.stats.buffer_size, 1);
  assert.equal(b.stats.buffer_size, 1);

  const aMuts = [];
  const bMuts = [];
  // A closes its gap: the drained 103 must be A's own frame.
  aMuts.push(...a.push(frame(101, 'session.updated', sessionRow())).mutations);
  const aDrained = a.push(frame(102, 'session.updated', sessionRow()));
  aMuts.push(...aDrained.mutations);
  assert.deepEqual(aDrained.drained, [103]);
  assert.equal(aDrained.mutations.find((m) => m.store === 'messages')?.doc.title, 'from-a');
  assert.equal(b.stats.buffer_size, 1, "A's drain never touches B's buffer");
  assert.equal(b.cursor.applied_seq, 100, "and never moves B's applied_seq");

  // B closes its own gap: same seq, different content, both survive.
  bMuts.push(...b.push(frame(101, 'session.updated', sessionRow())).mutations);
  const bDrained = b.push(frame(102, 'session.updated', sessionRow()));
  bMuts.push(...bDrained.mutations);
  assert.deepEqual(bDrained.drained, [103]);
  assert.equal(bDrained.mutations.find((m) => m.store === 'messages')?.doc.title, 'from-b');

  await base.for(HOST_A).commitEvents(aMuts, aDrained.applied_seq);
  await base.for(HOST_B).commitEvents(bMuts, bDrained.applied_seq);
  assert.equal((await base.for(HOST_A).get('messages', 'msg_1')).title, 'from-a');
  assert.equal((await base.for(HOST_B).get('messages', 'msg_1')).title, 'from-b');

  // Negative control: the old "one applier for every machine" wiring keeps only
  // the first frame at a seq — the second daemon's event is silently lost. This
  // is exactly the data loss that instance-bound hosts remove.
  const shared = newApplier(HOST_A, { appliedSeq: 100 });
  shared.push(frame(103, 'message.created', messageRow('msg_shared', 'from-a')));
  shared.push(frame(103, 'message.created', messageRow('msg_shared', 'from-b')));
  assert.equal(shared.stats.buffer_size, 1, 'the seq-keyed buffer can only hold one of them');
  shared.push(frame(101, 'session.updated', sessionRow()));
  const sharedDrained = shared.push(frame(102, 'session.updated', sessionRow()));
  assert.equal(
    sharedDrained.mutations.find((m) => m.store === 'messages')?.doc.title,
    'from-a',
    'the second host’s seq=103 frame is gone — hence one applier per host',
  );
});

test('ISO-1b: host is required at construction — a shared instance is not expressible', () => {
  assert.throws(() => new EventApplier({ accountId: 'acc_1', now }), /host is required/);
});

/* ------------------------------------------------------------------ ISO-2 */

test("ISO-2: B's hello neither rebuilds A nor clears A's dedupe table", () => {
  const a = newApplier(HOST_A);
  const b = newApplier(HOST_B);

  assert.equal(a.push(hello('srv_a', 'boot_1')).rebuild_required, false);
  assert.equal(a.push(frame(1, 'session.created', sessionRow())).kind, 'applied');
  const aDedupe = a.stats.dedupe_size;
  const aEpoch = a.cursor.rebuild_epoch;

  const bHello = b.push(hello('srv_b', 'boot_1'));
  assert.equal(bHello.kind, 'hello');
  assert.equal(bHello.epoch, 'srv_b:boot_1');
  assert.equal(bHello.rebuild_required, false, "B's first hello is B's own bootstrap");
  assert.equal(a.stats.dedupe_size, aDedupe, 'A keeps its dedupe table');
  assert.equal(a.cursor.rebuild_epoch, aEpoch);
  assert.equal(a.cursor.mode, 'live');
  assert.equal(a.cursor.server_id, 'srv_a');
  assert.equal(b.cursor.server_id, 'srv_b');

  // B's daemon restart demands a rebuild for B *only*.
  const bRestart = b.push(hello('srv_b', 'boot_2'));
  assert.equal(bRestart.rebuild_required, true);
  assert.equal(a.cursor.rebuild_epoch, aEpoch, "B's epoch change cannot bump A's rebuild_epoch");
  assert.equal(a.stats.dedupe_size, aDedupe, 'and cannot clear A’s dedupe table');
  // A keeps applying live frames; B's rebuild signal did not pause A.
  assert.equal(a.push(frame(2, 'session.updated', sessionRow({ title: 'a-two' }))).kind, 'applied');
});

/* ------------------------------------------------------------------ ISO-3 */

test("ISO-3: resync(A) leaves B's dedupe table and gap buffer intact", () => {
  const a = newApplier(HOST_A);
  const b = newApplier(HOST_B);

  b.push(frame(1, 'session.created', sessionRow()));
  assert.equal(b.push(frame(5, 'message.created', messageRow('msg_5', 'b-five'))).kind, 'buffered');
  const bDedupe = b.stats.dedupe_size;
  const bBuffer = b.stats.buffer_size;
  const bMode = b.cursor.mode;
  assert.equal(bDedupe, 1);
  assert.equal(bBuffer, 1);
  assert.equal(bMode, 'recovering');

  // Exactly what a `resync.required` on A does to A's applier (§5.4 B step 1).
  a.startRebuild(0);
  assert.equal(a.cursor.mode, 'rebuilding');
  assert.equal(a.stats.rebuilds, 1);

  assert.equal(b.stats.dedupe_size, bDedupe, "A's rebuild cannot clear B's dedupe table");
  assert.equal(b.stats.buffer_size, bBuffer, "nor B's gap buffer");
  assert.equal(b.cursor.mode, bMode, "nor pause B's apply");

  // B's buffered frame still lands once its gap fills.
  b.push(frame(2, 'session.updated', sessionRow()));
  b.push(frame(3, 'session.updated', sessionRow()));
  const drained = b.push(frame(4, 'session.updated', sessionRow()));
  assert.deepEqual(drained.drained, [5]);
  assert.equal(b.cursor.applied_seq, 5);
  assert.equal(b.cursor.mode, 'live');
});

/* ------------------------------------------------------------------ ISO-4 */

test('ISO-4: A at 500 never lifts B past its own 200 (durability watermark)', async () => {
  const base = await openTwoHosts();
  const a = new WriteBehind({ storage: base.for(HOST_A) });
  const b = new WriteBehind({ storage: base.for(HOST_B) });
  assert.equal(a.host, HOST_A);
  assert.equal(b.host, HOST_B);

  a.enqueue([put('sessions', 'ses_1', sessionDoc(1))], 500);
  assert.equal((await a.flushNow()).up_to, 500);
  assert.equal(a.stats.persisted_seq, 500);

  b.enqueue([put('sessions', 'ses_1', sessionDoc(2, { title: 'b' }))], 200);
  assert.equal((await b.flushNow()).up_to, 200);
  assert.equal(b.stats.persisted_seq, 200, "B's watermark is its own 200, not A's 500");

  assert.equal((await base.for(HOST_A).getCursor()).persisted_seq, 500);
  assert.equal((await base.for(HOST_B).getCursor()).persisted_seq, 200);

  // A restart of B resumes at 200 → the 201..500 range is not skipped.
  const resumed = new WriteBehind({ storage: base.for(HOST_B) });
  assert.equal(resumed.stats.persisted_seq, 0, 'a fresh instance starts at its own 0');
  const cursor = await base.for(HOST_B).getCursor();
  assert.equal(cursor.persisted_seq, 200, 'the durable watermark B resumes from');

  // Not a host view → refuse at construction instead of writing to a default.
  assert.throws(() => new WriteBehind({ storage: {} }), /HostStorage/);
});

/* ------------------------------------------------------------------ ISO-5 */

test('ISO-5: a frame stamped for another host throws — neither applied nor ignored', () => {
  const a = newApplier(HOST_A);
  assert.throws(
    () => a.push({ ...frame(1, 'session.created', sessionRow()), host: HOST_B }),
    /host1/,
  );
  assert.equal(a.cursor.applied_seq, 0, 'a rejected frame never moves the cursor');
  assert.equal(a.stats.applied, 0);
  assert.equal(a.stats.quarantined, 0, 'it is a wiring bug, not a malformed frame');

  const ok = a.push({ ...frame(1, 'session.created', sessionRow()), host: HOST_A });
  assert.equal(ok.kind, 'applied', 'its own host stamp is accepted');

  const bad = a.push({ ...frame(2, 'session.updated', sessionRow()), host: 42 });
  assert.equal(bad.kind, 'quarantined', 'an unroutable host claim is quarantined, not guessed');
  assert.equal(bad.reason, 'bad-host');
});

/* ------------------------------------------------------------------ ISO-6 */

test('ISO-6: hosts() is [] on a fresh scope and the event path never writes it', async () => {
  const base = await openTwoHosts();
  assert.deepEqual(await base.hosts(), []);

  const a = newApplier(HOST_A);
  const applied = a.push(frame(1, 'session.created', sessionRow()));
  assert.equal(applied.kind, 'applied');
  await base.for(HOST_A).commitEvents(applied.mutations, applied.applied_seq);
  assert.deepEqual(
    await base.hosts(),
    [],
    'the registry is written once by the composition root after open(), never inside commitEvents',
  );
});
