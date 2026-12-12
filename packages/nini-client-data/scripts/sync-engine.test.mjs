#!/usr/bin/env node
/**
 * sync-engine (§5.3, §5.4, §5.8) on the real `src/*.ts`:
 *
 *   node packages/nini-client-data/scripts/sync-engine.test.mjs
 *
 * Covered, one test per rule:
 *   §5.8  `start()` resumes at `persisted_seq` (nothing re-applied, nothing skipped)
 *   §5.4A a gap of ≤ 200 seqs is healed with `events(since=applied_seq)`
 *   §5.4A' a replay that leaves the stream non-contiguous escalates to B
 *   §5.4B a gap > 200 / `resync.required` / epoch change → global rebuild, with
 *         `anchor = max(resync.latest, snapshot.last_seq)` and the list +
 *         snapshot + cursor committed together; missing sessions are tombstoned
 *   §5.4B7 frames that arrive during a rebuild are re-applied afterwards and
 *         only those above the anchor survive
 *   §5.2  shared frames never move the cursor
 *   §5.4C backfill grows history through `loadOlder` without moving the cursor
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { hostFacade } from './_host.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { NOW, scope, sessionDoc } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const { EventApplier, HOST0, MemoryStorage, SyncEngine, WriteBehind } = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const now = () => NOW;
const SESSION = 'ses_1';
const put = (store, key, doc) => ({ store, key, op: 'put', doc });

const frame = (seq, type, data, session = SESSION) => ({
  v: 1,
  seq,
  ts: NOW,
  type,
  session,
  data,
});
const sessionRow = (overrides = {}) => ({
  session: { id: SESSION, title: 'hello', status: 'idle', updated_at: NOW, ...overrides },
});
const messageRow = (id = 'msg_1', session = SESSION) => ({
  message: { id, session, role: 'user', created_at: NOW },
});
const hello = (serverId, bootId) => ({
  v: 1,
  seq: 0,
  type: 'server.hello',
  data: { server_id: serverId, boot_id: bootId },
});
const emptyRebuild = () => ({ sessions: [], snapshot: null, latest: 0 });

async function openStorage() {
  const base = new MemoryStorage({ now });
  await base.open(scope);
  return hostFacade(base, HOST0);
}

async function makeEngine(options = {}) {
  const storage = options.storage ?? (await openStorage());
  const writeBehind = new WriteBehind({ storage });
  const clock = { ms: 1000 };
  const calls = { replay: [], rebuild: [], loadOlder: [] };

  const engine = new SyncEngine({
    accountId: 'acc_1',
    store: storage,
    sink: writeBehind,
    createApplier: (init) =>
      new EventApplier({
        host: HOST0,
        accountId: 'acc_1',
        now,
        ...(options.applierOptions ?? {}),
        ...init,
      }),
    ...(options.replay === null
      ? {}
      : {
          replay: async (request) => {
            calls.replay.push(request);
            return options.replay ? options.replay(request, clock) : [];
          },
        }),
    rebuild: async (request) => {
      calls.rebuild.push(request);
      return options.rebuild ? options.rebuild(request, clock) : emptyRebuild();
    },
    loadOlder: async (sessionId, cursor) => {
      calls.loadOlder.push({ sessionId, cursor });
      return options.page ? options.page(sessionId, cursor) : null;
    },
    now: () => clock.ms,
    nowIso: () => NOW,
    // T729: a rebuild without a directory is refused, so every engine here is
    // handed one. Empty `nonCore` = "this install has no agent profiles", which
    // is the single-agent case the pre-T729 tombstone behaviour assumed.
    ...(options.agentClasses === 'omit'
      ? {}
      : { agentClasses: options.agentClasses ?? (() => ({ nonCore: new Set() })) }),
    ...(options.replayMax === undefined ? {} : { replayMax: options.replayMax }),
  });

  return { engine, storage, writeBehind, clock, calls };
}

/* ------------------------------------------------------------------ start */

test('start() resumes at persisted_seq, so nothing is re-applied and nothing skipped', async () => {
  const storage = await openStorage();
  await storage.commitEvents([put('sessions', SESSION, sessionDoc(5))], 5);
  const { engine } = await makeEngine({ storage });

  const started = await engine.start();
  assert.equal(started.applied_seq, 5, 'applied_seq := persisted_seq (§5.8)');
  assert.equal(started.persisted_seq, 5);
  assert.equal(started.rebuild_epoch, 0);
  assert.equal(engine.mode, 'live');

  const replayed = await engine.feed(frame(5, 'session.updated', sessionRow({ title: 'again' })));
  assert.equal(replayed, 'duplicate', 'seq 5 is already on disk');

  const next = await engine.feed(frame(6, 'session.updated', sessionRow({ title: 'new' })));
  assert.equal(next, 'applied');
  assert.equal(engine.applier.cursor.applied_seq, 6);
});

test('start() on a fresh install anchors at 0', async () => {
  const { engine } = await makeEngine();
  const started = await engine.start();
  assert.equal(started.applied_seq, 0);
  assert.equal(started.persisted_seq, 0);
});

/* ------------------------------------------------------------- strategy A */

test('a gap of at most 200 seqs is healed by events(since=applied_seq)', async () => {
  const { engine, storage, writeBehind, clock, calls } = await makeEngine({
    replay: async (request) => {
      assert.equal(request.since, 1, 'replay starts strictly after applied_seq');
      clock.ms += 25;
      return [
        frame(2, 'message.created', messageRow('msg_2')),
        frame(3, 'message.created', messageRow('msg_3')),
      ];
    },
  });
  await engine.start();
  await engine.feed(frame(1, 'session.created', sessionRow()));

  const outcome = await engine.feed(frame(4, 'message.created', messageRow('msg_4')));
  assert.equal(outcome, 'recovered');
  assert.deepEqual(calls.replay, [{ since: 1, reason: 'gap' }]);
  assert.deepEqual(calls.rebuild, [], 'strategy A never touches the session list');

  assert.equal(engine.applier.cursor.applied_seq, 4);
  assert.equal(engine.mode, 'live');
  assert.equal(engine.stats.gap_count, 1);
  assert.equal(engine.stats.strategy, 'replay');
  assert.equal(engine.stats.recovery_ms, 25);

  await writeBehind.flushNow();
  assert.equal((await storage.getCursor()).persisted_seq, 4);
  assert.deepEqual((await storage.scan('messages')).map((row) => row.id).sort(), [
    'msg_2',
    'msg_3',
    'msg_4',
  ]);
});

test('a replay that does not close the gap escalates to a global rebuild', async () => {
  const { engine, calls } = await makeEngine({
    replay: async () => [],
    rebuild: async () => ({
      sessions: [{ id: SESSION, title: 'hello', updated_at: NOW }],
      snapshot: { session_id: SESSION, last_seq: 10, messages: [], parts: [] },
      latest: 10,
    }),
  });
  await engine.start();
  await engine.feed(frame(1, 'session.created', sessionRow()));

  const outcome = await engine.feed(frame(5, 'message.created', messageRow('msg_5')));
  assert.equal(outcome, 'rebuild');
  assert.deepEqual(
    calls.rebuild.map((request) => request.reason),
    ['replay_incomplete'],
  );
  assert.equal(engine.applier.cursor.applied_seq, 10);
});

/* ------------------------------------------------------------- strategy B */

test('a gap > 200 seqs becomes a global rebuild anchored at max(resync.latest, snapshot.last_seq)', async () => {
  const { engine, storage, writeBehind, clock, calls } = await makeEngine({
    rebuild: async () => {
      clock.ms += 40;
      return {
        sessions: [{ id: SESSION, title: 'hello', updated_at: NOW }],
        snapshot: {
          session_id: SESSION,
          last_seq: 300,
          session: { id: SESSION, title: 'hello', updated_at: NOW },
          messages: [{ id: 'msg_300', session_id: SESSION, role: 'assistant', created_at: NOW }],
          parts: [],
        },
        latest: 290,
      };
    },
  });
  await engine.start();
  await engine.feed(frame(1, 'session.created', sessionRow()));

  // seq 2..297 are missing: past the replay window.
  const outcome = await engine.feed(frame(298, 'message.created', messageRow('msg_298')));
  assert.equal(outcome, 'rebuild');
  assert.deepEqual(
    calls.rebuild.map((request) => request.reason),
    ['gap_too_large'],
  );

  const cursor = engine.applier.cursor;
  assert.equal(cursor.rebuild_epoch, 1, 'N4: a rebuild bumps the epoch');
  assert.equal(cursor.applied_seq, 300, 'anchor = max(290, 300)');
  assert.equal(cursor.mode, 'live');
  assert.equal(engine.stats.strategy, 'global_rebuild');
  assert.equal(engine.stats.recovery_ms, 40);

  // §5.4 B step 6: the list, the snapshot and the cursor anchor share one commit.
  const stored = await storage.getCursor();
  assert.equal(stored.applied_seq, 300);
  assert.equal(stored.persisted_seq, 300);
  assert.deepEqual(
    (await storage.scan('messages')).map((row) => row.id),
    ['msg_300'],
  );
  assert.equal((await storage.loadSession(SESSION)).messages.length, 1);

  // The frame that triggered the rebuild was below the anchor: it must not dupe.
  await writeBehind.flushNow();
  assert.equal(await storage.count('messages'), 1);
});

test('resync.required is a re-fetch-the-world, never a per-session patch', async () => {
  const { engine, calls } = await makeEngine({
    rebuild: async () => ({
      sessions: [],
      snapshot: { session_id: SESSION, last_seq: 60, messages: [], parts: [] },
      latest: 50,
    }),
  });
  await engine.start();

  assert.equal(await engine.resync({ since: 3, latest: 50 }), 'rebuild');
  assert.deepEqual(calls.rebuild, [{ reason: 'resync', resync: { since: 3, latest: 50 } }]);
  assert.equal(engine.applier.cursor.applied_seq, 60, 'anchor = max(latest=50, snapshot=60)');
});

test('a server.hello with a new epoch forces a global rebuild', async () => {
  const { engine, calls } = await makeEngine({ rebuild: async () => emptyRebuild() });
  await engine.start();

  assert.equal(await engine.feed(hello('srv_1', 'boot_1')), 'hello');
  assert.equal(calls.rebuild.length, 0, 'the first hello is a bootstrap, not a rebuild');

  await engine.feed(frame(1, 'session.created', sessionRow()));
  assert.equal(await engine.feed(hello('srv_1', 'boot_2')), 'rebuild');
  assert.deepEqual(
    calls.rebuild.map((request) => request.reason),
    ['epoch_changed'],
  );
  assert.equal(engine.applier.cursor.rebuild_epoch, 1);
});

test('a rebuild tombstones local sessions the server no longer lists', async () => {
  const storage = await openStorage();
  await storage.commitEvents(
    [
      put('sessions', 'ses_gone', sessionDoc(1, { id: 'ses_gone' })),
      put('sessions', 'ses_keep', sessionDoc(1, { id: 'ses_keep' })),
    ],
    1,
  );
  const { engine } = await makeEngine({
    storage,
    rebuild: async () => ({
      sessions: [{ id: 'ses_keep', title: 'keep', updated_at: NOW }],
      snapshot: null,
      latest: 9,
    }),
  });
  await engine.start();
  await engine.resync({ since: 1, latest: 9 });

  const live = await storage.scan('sessions');
  assert.deepEqual(
    live.map((row) => row.id),
    ['ses_keep'],
  );
  const all = await storage.scan('sessions', { includeDeleted: true });
  const gone = all.find((row) => row.id === 'ses_gone');
  assert.equal(gone.deleted, 1, 'a session missing from the list is soft-deleted');
  assert.equal(engine.applier.cursor.applied_seq, 9);
});

test('frames that arrive during a rebuild are re-applied afterwards; only those above the anchor survive', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { engine, storage, writeBehind, calls } = await makeEngine({
    rebuild: async () => {
      await gate;
      return {
        sessions: [{ id: SESSION, title: 'hello', updated_at: NOW }],
        snapshot: {
          session_id: SESSION,
          last_seq: 301,
          session: { id: SESSION, title: 'hello', updated_at: NOW },
          messages: [{ id: 'msg_301', session_id: SESSION, role: 'assistant', created_at: NOW }],
          parts: [],
        },
        latest: 300,
      };
    },
  });
  await engine.start();
  await engine.feed(frame(1, 'session.created', sessionRow()));

  const triggering = engine.feed(frame(298, 'message.created', messageRow('msg_298')));
  assert.equal(engine.mode, 'rebuilding', 'the rebuild starts synchronously');
  assert.equal(calls.rebuild.length, 1);

  // §5.3: business events pause while rebuilding and are parked, not dropped.
  assert.equal(await engine.feed(frame(301, 'message.created', messageRow('msg_301'))), 'deferred');
  assert.equal(await engine.feed(frame(302, 'message.created', messageRow('msg_302'))), 'deferred');
  assert.equal(engine.stats.deferred, 2);

  release();
  assert.equal(await triggering, 'rebuild');
  await writeBehind.flushNow();

  assert.equal(engine.applier.cursor.applied_seq, 302, 'anchor 301, then the deferred 302');
  assert.equal(engine.applier.cursor.mode, 'live');
  assert.deepEqual(
    (await storage.scan('messages')).map((row) => row.id).sort(),
    ['msg_301', 'msg_302'],
    '301 came with the snapshot; the duplicated delivery must not double it',
  );
});

test('a buffer overflow during a slow replay escalates to a global rebuild', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { engine, calls } = await makeEngine({
    applierOptions: { bufferLimit: 1 },
    replay: async () => {
      await gate;
      return [];
    },
    rebuild: async () => ({
      sessions: [{ id: SESSION, title: 'hello', updated_at: NOW }],
      snapshot: { session_id: SESSION, last_seq: 4, messages: [], parts: [] },
      latest: 4,
    }),
  });
  await engine.start();
  await engine.feed(frame(1, 'session.created', sessionRow()));

  const slow = engine.feed(frame(3, 'message.created', messageRow('msg_3')));
  const overflow = await engine.feed(frame(4, 'message.created', messageRow('msg_4')));
  assert.equal(overflow, 'rebuild');
  assert.deepEqual(
    calls.rebuild.map((request) => request.reason),
    ['buffer_overflow'],
  );

  release();
  await slow;

  assert.equal(engine.applier.cursor.applied_seq, 4);
  assert.equal(engine.stats.strategy, 'global_rebuild', 'the nested rebuild owns the strategy');
});

/* -------------------------------------------------------------- shared */

test('shared frames never advance the cursor', async () => {
  const { engine, storage, writeBehind } = await makeEngine();
  await engine.start();

  assert.equal(await engine.feed({ v: 1, seq: 9, type: 'ack', data: { ok: true } }), 'shared');
  assert.equal(await engine.feed({ v: 1, seq: 9, type: 'server.heartbeat', data: {} }), 'shared');
  assert.equal(engine.applier.cursor.applied_seq, 0);

  await writeBehind.flushNow();
  assert.equal(await storage.getCursor(), undefined, 'and never persist a cursor move');
});

test('duplicate deliveries are dropped without touching the cursor or storage', async () => {
  const { engine, writeBehind } = await makeEngine();
  await engine.start();
  await engine.feed(frame(1, 'session.created', sessionRow()));
  await writeBehind.flushNow();

  assert.equal(await engine.feed(frame(1, 'session.created', sessionRow())), 'duplicate');
  assert.equal(engine.applier.cursor.applied_seq, 1);
  assert.equal(engine.stats.duplicates, 1);
});

/* ------------------------------------------------------------ strategy C */

test('backfill grows history via loadOlder and never moves the cursor', async () => {
  const page = {
    session_id: SESSION,
    messages: [
      {
        id: 'msg_old',
        session_id: SESSION,
        role: 'user',
        created_at: '2026-12-01T00:00:00.000Z',
        seq: 3,
      },
    ],
    parts: [
      {
        id: 'prt_old',
        message_id: 'msg_old',
        session_id: SESSION,
        ordinal: 0,
        type: 'text',
        text: 'hi',
      },
    ],
    has_more: true,
    oldest_seq: 3,
  };
  const { engine, storage, calls } = await makeEngine({ page: () => page });
  await engine.start();
  await engine.feed(frame(1, 'session.created', sessionRow()));
  await engine.feed(frame(2, 'message.created', messageRow('msg_2')));
  const before = engine.applier.cursor.applied_seq;
  assert.equal(before, 2);

  const result = await engine.backfill(SESSION, 'cursor-1');
  assert.deepEqual(calls.loadOlder, [{ sessionId: SESSION, cursor: 'cursor-1' }]);
  assert.equal(result.written, 3, 'one message + one part + the history watermark');
  assert.equal(result.has_more, true);
  assert.equal(engine.stats.backfills, 1);

  assert.equal(
    engine.applier.cursor.applied_seq,
    before,
    '§5.4 C: backfill is not a cursor repair',
  );
  const stored = await storage.getCursor();
  assert.equal(stored.persisted_seq, before);
  assert.equal((await storage.scan('messages')).length, 2);
  const history = await storage.get('history', SESSION);
  assert.equal(history.oldest_seq, 3);
  assert.equal(history.has_more, 1);
});

test('a gap with no transport at all goes straight to a global rebuild', async () => {
  const { engine, calls } = await makeEngine({
    replay: null,
    rebuild: async () => ({
      sessions: [{ id: SESSION, title: 'hello', updated_at: NOW }],
      snapshot: { session_id: SESSION, last_seq: 3, messages: [], parts: [] },
      latest: 3,
    }),
  });
  await engine.start();
  await engine.feed(frame(1, 'session.created', sessionRow()));

  assert.equal(await engine.feed(frame(3, 'message.created', messageRow('msg_3'))), 'rebuild');
  assert.deepEqual(calls.replay, []);
  assert.deepEqual(
    calls.rebuild.map((request) => request.reason),
    ['gap_unrecoverable'],
  );
});
