#!/usr/bin/env node
/**
 * event-apply invariants (design §5) on the real `src/*.ts`:
 *
 *   node packages/nini-client-data/scripts/events.test.mjs
 *
 * Covered, one test per rule:
 *   I1  a single global `applied_seq` decides expected / gap / duplicate
 *   I2  business events dedupe on (server_id, epoch, rebuild_epoch, seq, type)
 *   I4  a snapshot waterline only silences its own session
 *   N4  `rebuild_epoch++` clears the dedupe table (old entries never swallow)
 *   §5.2 shared frames are delivered every time, never move the cursor
 *   §5.1 unknown types / malformed frames never block the stream
 *   I7  `commitEvents` is atomic and a replay from `persisted_seq` reconstructs
 *       the same documents after a crash
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackage, loadPackage } from './_build.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const {
  EventApplier,
  HOST0,
  MemoryStorage,
  classifySeq,
  dedupeKey,
  projectEvent,
} = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const NOW = '2026-12-10T00:00:00.000Z';
const now = () => NOW;
const scope = { server_id: 'srv_1', user_id: 'usr_1', account_key: 'abc123' };
const SESSION = 'ses_1';

const frame = (seq, type, data, session = SESSION) => ({
  v: 1,
  seq,
  ts: NOW,
  type,
  session,
  data,
});

const sessionRow = (overrides = {}) => ({
  session: {
    id: SESSION,
    title: 'hello',
    status: 'idle',
    updated_at: '2026-12-10T00:00:00.000Z',
    ...overrides,
  },
});

const messageRow = (id = 'msg_1', session = SESSION) => ({
  message: {
    id,
    session,
    role: 'user',
    created_at: '2026-12-10T00:00:00.000Z',
  },
});

const newApplier = (options = {}) =>
  new EventApplier({
    host: HOST0,
    accountId: 'acc_1',
    serverId: 'srv_1',
    epoch: 'srv_1:boot_1',
    now,
    ...options,
  });

const hello = (serverId, bootId) => ({
  v: 1,
  seq: 0,
  type: 'server.hello',
  data: { server_id: serverId, boot_id: bootId },
});

/* -------------------------------------------------------- cursor arithmetic */

test('I1: expected / gap / stale is decided by applied_seq alone', () => {
  assert.equal(classifySeq(3, 3), 'stale');
  assert.equal(classifySeq(3, 4), 'expected');
  assert.equal(classifySeq(3, 5), 'gap');
  assert.equal(classifySeq(0, 1), 'expected');
});

test('I2: the dedupe key includes rebuild_epoch so a new epoch is a new event', () => {
  const base = { serverId: 'srv_1', epoch: 'boot_1', rebuildEpoch: 0, seq: 7, type: 'message.created' };
  assert.equal(dedupeKey(base), dedupeKey({ ...base }));
  assert.notEqual(dedupeKey(base), dedupeKey({ ...base, rebuildEpoch: 1 }));
  assert.notEqual(dedupeKey(base), dedupeKey({ ...base, type: 'message.updated' }));
  assert.notEqual(dedupeKey(base), dedupeKey({ ...base, epoch: 'boot_2' }));
});

/* --------------------------------------------------------------- ordering */

test('ordered business events advance one global cursor and project documents', () => {
  const applier = newApplier();
  const first = applier.push(frame(1, 'session.created', sessionRow()));
  assert.equal(first.kind, 'applied');
  assert.equal(first.applied_seq, 1);
  const sessionMutation = first.mutations[0];
  assert.equal(sessionMutation.store, 'sessions');
  assert.equal(sessionMutation.key, SESSION);
  assert.equal(sessionMutation.doc.account_id, 'acc_1');
  assert.equal(sessionMutation.doc.server_seq, 1);
  assert.equal(sessionMutation.doc.deleted, 0);

  const second = applier.push(frame(2, 'message.created', messageRow()));
  assert.equal(second.kind, 'applied');
  assert.equal(second.mutations[0].doc.session_id, SESSION);
  assert.equal(applier.cursor.applied_seq, 2);
  assert.equal(applier.cursor.mode, 'live');
});

test('a replayed event is dropped by the dedupe key, not re-projected', () => {
  const applier = newApplier();
  applier.push(frame(1, 'session.created', sessionRow()));
  const replay = applier.push(frame(1, 'session.created', sessionRow()));
  assert.equal(replay.kind, 'duplicate');
  assert.equal(replay.reason, 'dedupe');
  assert.equal(applier.cursor.applied_seq, 1);
  assert.equal(applier.stats.applied, 1);

  // Same seq but a different type: not the dedupe key, still stale by cursor.
  const stale = applier.push(frame(1, 'session.updated', sessionRow()));
  assert.equal(stale.kind, 'duplicate');
  assert.equal(stale.reason, 'cursor');
});

test('an out-of-order event waits in the buffer until the gap fills', () => {
  const applier = newApplier();
  applier.push(frame(1, 'session.created', sessionRow()));

  const buffered = applier.push(frame(4, 'message.created', messageRow('msg_4')));
  assert.equal(buffered.kind, 'buffered');
  assert.deepEqual(buffered.gap, { from: 2, to: 3 });
  assert.equal(applier.cursor.applied_seq, 1);
  assert.equal(applier.cursor.mode, 'recovering');

  const two = applier.push(frame(2, 'message.created', messageRow('msg_2')));
  assert.equal(two.kind, 'applied');
  assert.deepEqual(two.drained, [], 'seq 3 is still missing');
  assert.equal(two.applied_seq, 2);

  const three = applier.push(frame(3, 'message.created', messageRow('msg_3')));
  assert.equal(three.applied_seq, 4);
  assert.deepEqual(three.drained, [4]);
  assert.equal(three.mutations.length, 2, 'seq 3 and the buffered seq 4 both land');
  assert.equal(applier.cursor.mode, 'live');
  assert.equal(applier.stats.gaps, 1);
});

test('a buffer overflow escalates to a global rebuild instead of growing forever', () => {
  const applier = newApplier({ bufferLimit: 2 });
  applier.push(frame(1, 'session.created', sessionRow()));
  applier.push(frame(3, 'message.created', messageRow('msg_3')));
  applier.push(frame(4, 'message.created', messageRow('msg_4')));
  const overflow = applier.push(frame(5, 'message.created', messageRow('msg_5')));
  assert.equal(overflow.kind, 'rebuild-required');
  assert.equal(overflow.reason, 'buffer-overflow');
  assert.equal(applier.cursor.mode, 'rebuilding');
  assert.equal(applier.stats.buffer_size, 0);
});

/* ----------------------------------------------------------- shared frames */

test('shared frames are delivered every time and never move the cursor', () => {
  const applier = newApplier();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = applier.push({ v: 1, seq: 9, type: 'server.heartbeat', data: {} });
    assert.equal(result.kind, 'shared', 'every delivery must reach the caller');
    assert.equal(result.seq, 9);
  }
  const ack = applier.push({ v: 1, seq: 9, type: 'ack', data: { ok: true } });
  assert.equal(ack.kind, 'shared');
  const error = applier.push({ v: 1, seq: 9, type: 'error', data: { code: 'x' } });
  assert.equal(error.kind, 'shared');

  assert.equal(applier.cursor.applied_seq, 0, 'shared frames must not advance the cursor');
  assert.equal(applier.stats.dedupe_size, 0, 'and must not enter the dedupe table');
  assert.equal(applier.stats.shared, 5);
});

test('a shared frame ahead of the cursor does not create a gap', () => {
  const applier = newApplier();
  applier.push({ v: 1, seq: 50, type: 'server.heartbeat', data: {} });
  const business = applier.push(frame(1, 'session.created', sessionRow()));
  assert.equal(business.kind, 'applied');
  assert.equal(applier.stats.gaps, 0);
});

/* ------------------------------------------------------- unknown / invalid */

test('unknown event types advance the cursor without blocking the stream', () => {
  const applier = newApplier();
  const unknown = applier.push(frame(1, 'future.feature', { anything: true }));
  assert.equal(unknown.kind, 'applied');
  assert.deepEqual(unknown.mutations, []);
  assert.equal(applier.cursor.applied_seq, 1);
  assert.equal(applier.unknownEvents.length, 1);
  assert.equal(applier.unknownEvents[0].type, 'future.feature');

  const next = applier.push(frame(2, 'session.created', sessionRow()));
  assert.equal(next.kind, 'applied', 'the stream keeps flowing after an unknown type');
});

test('malformed frames are quarantined and never move the cursor', () => {
  const applier = newApplier();
  assert.equal(applier.push(null).reason, 'not-object');
  assert.equal(applier.push({ v: 1, seq: 1, type: 'message.created', data: 5 }).reason, 'bad-data');
  assert.equal(applier.push({ v: 1, seq: 0, type: 'message.created', data: {} }).reason, 'bad-seq');
  assert.equal(applier.push({ v: 2, seq: 1, type: 'message.created', data: {} }).reason, 'bad-version');
  assert.equal(applier.cursor.applied_seq, 0);
  assert.equal(applier.stats.quarantined, 4);
  assert.equal(applier.quarantinedFrames.length, 4);
});

/* ------------------------------------------------------- snapshot waterline */

test('I4: a snapshot waterline only silences its own session', () => {
  const applier = newApplier();
  applier.noteSnapshot(SESSION, 5);

  const covered = applier.push(frame(1, 'session.updated', sessionRow()));
  assert.equal(covered.kind, 'applied');
  assert.deepEqual(covered.mutations, [], 'the snapshot already holds seq <= 5 for this session');
  assert.equal(applier.cursor.applied_seq, 1, 'but the global cursor still advances');

  const other = applier.push(frame(2, 'message.created', messageRow('msg_x', 'ses_2'), 'ses_2'));
  assert.equal(other.mutations.length, 1, 'other sessions are unaffected by the waterline');
});

/* ----------------------------------------------------------------- rebuild */

test('N4: a new rebuild epoch clears the dedupe table but keeps buffering off', () => {
  const applier = newApplier();
  applier.push(frame(1, 'session.created', sessionRow()));
  applier.startRebuild(0);
  assert.equal(applier.cursor.rebuild_epoch, 1);
  assert.equal(applier.cursor.mode, 'rebuilding');
  assert.equal(applier.cursor.applied_seq, 0);
  assert.equal(applier.stats.dedupe_size, 0);

  const deferred = applier.push(frame(1, 'session.created', sessionRow()));
  assert.equal(deferred.kind, 'deferred', 'business events pause during a rebuild');

  applier.finishRebuild(0);
  const replayed = applier.push(frame(1, 'session.created', sessionRow()));
  assert.equal(replayed.kind, 'applied', 'the old epoch entry must not swallow the new event');
  assert.equal(applier.cursor.rebuild_epoch, 1);
  assert.equal(applier.cursor.mode, 'live');
});

test('server.hello derives the epoch and demands a rebuild when it changes', () => {
  const applier = new EventApplier({ host: HOST0, accountId: 'acc_1', now });
  const first = applier.push(hello('srv_1', 'boot_1'));
  assert.equal(first.kind, 'hello');
  assert.equal(first.epoch, 'srv_1:boot_1');
  assert.equal(first.rebuild_required, false, 'the first hello is a bootstrap, not a rebuild');
  assert.equal(applier.cursor.applied_seq, 0);

  applier.push(frame(1, 'session.created', sessionRow()));
  const restarted = applier.push(hello('srv_1', 'boot_2'));
  assert.equal(restarted.rebuild_required, true, 'a new daemon boot changes the epoch');
  assert.equal(applier.cursor.applied_seq, 1, 'hello never moves the cursor');

  const moved = applier.push(hello('srv_2', 'boot_1'));
  assert.equal(moved.rebuild_required, true, 'a different server always rebuilds');
});

/* ------------------------------------------------------- storage consistency */

test('I7: a crash mid-commit keeps cursor and data consistent, and replay rebuilds them', async () => {
  const base = new MemoryStorage({ now, failCommitAfter: 0 });
  await base.open(scope);
  const storage = base.for(HOST0);
  const applier = newApplier();
  const applied = applier.push(frame(1, 'session.created', sessionRow()));
  assert.equal(applied.kind, 'applied');
  const mutations = applied.mutations;

  await assert.rejects(storage.commitEvents(mutations, applied.applied_seq), /injected crash/);
  assert.equal(await storage.getCursor(), undefined);
  assert.deepEqual(await storage.scan('sessions'), []);

  // "Restart": `applied_seq := persisted_seq` (0), then replay seq 1.
  const restored = new EventApplier({
    host: HOST0,
    accountId: 'acc_1',
    serverId: 'srv_1',
    epoch: 'srv_1:boot_1',
    now,
  });
  const replay = restored.push(frame(1, 'session.created', sessionRow()));
  assert.equal(replay.kind, 'applied');
  await storage.commitEvents(replay.mutations, replay.applied_seq);
  restored.markPersisted(replay.applied_seq);

  const cursor = await storage.getCursor();
  assert.equal(cursor.persisted_seq, 1);
  assert.equal(cursor.applied_seq, 1);
  assert.equal(restored.cursor.persisted_seq, 1, 'markPersisted mirrors the durable watermark');
  const rows = await storage.scan('sessions');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, SESSION);
});

test('the persisted watermark never exceeds the applied one (I5)', async () => {
  const base = new MemoryStorage({ now });
  await base.open(scope);
  const storage = base.for(HOST0);
  await storage.commitEvents([], 5);
  await storage.commitEvents([], 2);
  const cursor = await storage.getCursor();
  assert.equal(cursor.persisted_seq, 5);
  assert.equal(cursor.applied_seq, 5);
});

/* ------------------------------------------------------------- projection */

test('part.delta merges into the current text and is idempotent per last_delta_seq', () => {
  const parts = new Map([
    ['prt_1', { id: 'prt_1', message_id: 'msg_1', session_id: SESSION, type: 'text', ordinal: 0, text: 'he', last_delta_seq: 4 }],
  ]);
  const applier = newApplier({
    appliedSeq: 4,
    resolveDoc: (store, key) => (store === 'parts' ? parts.get(key) : undefined),
  });
  const applied = applier.push(
    frame(5, 'part.delta', { message_id: 'msg_1', part_id: 'prt_1', delta: 'llo' }),
  );
  assert.equal(applied.mutations[0].doc.text, 'hello');
  assert.equal(applied.mutations[0].doc.last_delta_seq, 5);

  // I3: a delta at or below the part's watermark produces no write at all.
  const older = projectEvent({
    frame: frame(3, 'part.delta', { message_id: 'msg_1', part_id: 'prt_1', delta: '!!' }),
    accountId: 'acc_1',
    now,
    resolveDoc: (store, key) => (store === 'parts' ? parts.get(key) : undefined),
  });
  assert.deepEqual(older, []);
});

test('session.deleted becomes a tombstone that scans filter out', async () => {
  const applier = newApplier();
  const applied = applier.push(frame(1, 'session.deleted', { session_id: SESSION }));
  assert.equal(applied.mutations[0].doc.deleted, 1);

  const base = new MemoryStorage({ now });
  await base.open(scope);
  const storage = base.for(HOST0);
  await storage.commitEvents(applied.mutations, applied.applied_seq);
  assert.deepEqual(await storage.scan('sessions'), []);
  assert.equal((await storage.scan('sessions', { includeDeleted: true })).length, 1);
});
