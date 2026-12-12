#!/usr/bin/env node
/**
 * transport port + controllable/websocket transports (§3.2, §5.4 B, §16.3):
 *
 *   node packages/nini-client-data/scripts/transport.test.mjs
 *
 * Covered, one test per rule:
 *   state machine   connect/disconnect/reconnect + `state` subscribers
 *   loss            `dropNext` loses frames; the applier sees a real gap and
 *                   `sync-engine` heals it with `events(since)` (strategy A)
 *   duplicate       `duplicateNext` delivers the same seq twice (dedupe, I2)
 *   delay            delayed frames only arrive when the injected timer fires
 *   reorder         held frames released in reverse arrive out of order
 *   corrupt         a non-object payload is delivered (applier quarantines it)
 *   resync          `resync.required` reaches `SyncEngine.resync()` and performs
 *                   a **global rebuild** (anchor, epoch bump, list replace,
 *                   tombstones) instead of a per-session patch
 *   ws skeleton     socket factory injected by the app: open/message/oversize/
 *                   bad-json/close+backoff/explicit disconnect
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { hostFacade } from './_host.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { NOW, scope } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const {
  ControllableTransport,
  EventApplier,
  HOST0,
  MemoryStorage,
  SyncEngine,
  WebSocketTransport,
  WriteBehind,
  attachTransport,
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

const frame = (seq, type, data, session = 'ses_1') => ({
  v: 1,
  seq,
  ts: NOW,
  type,
  session,
  data,
});
const sessionRow = (overrides = {}) => ({
  id: 'ses_1',
  title: 'hello',
  status: 'idle',
  updated_at: NOW,
  ...overrides,
});
const put = (store, key, doc) => ({ store, key, op: 'put', doc });

async function openStorage() {
  const base = new MemoryStorage({ now: () => NOW });
  await base.open(scope);
  return hostFacade(base, HOST0);
}

async function makeEngine({ storage, rebuild, replay } = {}) {
  const store = storage ?? (await openStorage());
  const writeBehind = new WriteBehind({ storage: store });
  const calls = { replay: [], rebuild: [] };
  const engine = new SyncEngine({
    accountId: 'acc_1',
    store,
    sink: writeBehind,
    createApplier: (init) =>
      new EventApplier({ host: HOST0, accountId: 'acc_1', now: () => NOW, ...init }),
    replay: async (request) => {
      calls.replay.push(request);
      return replay ? replay(request) : [];
    },
    rebuild: async (request) => {
      calls.rebuild.push(request);
      return rebuild ? rebuild(request) : { sessions: [], snapshot: null, latest: 0 };
    },
    now: () => 1000,
    nowIso: () => NOW,
    // T729: a rebuild without a directory is refused; this install has no
    // agent profiles, so every local session here is a core row.
    agentClasses: () => ({ nonCore: new Set() }),
  });
  await engine.start();
  return { engine, storage: store, writeBehind, calls };
}

/* ------------------------------------------------------------ state machine */

test('transport state: connect → live, disconnect → offline, subscribers notified', async () => {
  const transport = new ControllableTransport();
  const states = [];
  transport.subscribe({ onFrame() {}, onState: (state) => states.push(state) });

  assert.equal(transport.state, 'idle');
  await transport.connect();
  assert.equal(transport.state, 'live');
  await transport.disconnect();
  assert.equal(transport.state, 'offline');
  await transport.reconnect();
  assert.equal(transport.state, 'live');
  assert.deepEqual(states, ['connecting', 'live', 'offline', 'connecting', 'live']);
  assert.equal(transport.stats.connects, 2);
  assert.equal(transport.stats.disconnects, 1);
});

/* --------------------------------------------------------------- loss / gap */

test('a dropped frame becomes a real gap that sync-engine heals with events(since)', async () => {
  const transport = new ControllableTransport();
  const { engine, writeBehind, calls } = await makeEngine({
    replay: () => [frame(2, 'session.updated', { session: sessionRow({ title: 'two' }) })],
  });
  const bridge = attachTransport({ transport, sync: engine, onFrame: () => undefined });
  await bridge.start();

  transport.emit(frame(1, 'session.updated', { session: sessionRow({ title: 'one' }) }));
  transport.dropNext(1); // seq 2 is lost on the wire
  transport.emit(frame(2, 'session.updated', { session: sessionRow({ title: 'two' }) }));
  transport.emit(frame(3, 'session.updated', { session: sessionRow({ title: 'three' }) }));
  await bridge.idle();
  await writeBehind.flushNow();

  const stats = engine.stats;
  assert.equal(stats.gap_count, 1, 'the missing seq 2 opened exactly one gap episode');
  assert.equal(stats.replays, 1, 'strategy A replayed from applied_seq');
  assert.deepEqual(calls.replay, [{ since: 1, reason: 'gap' }]);
  assert.equal(engine.applier.cursor.applied_seq, 3);
  assert.equal(transport.stats.dropped, 1, 'exactly the frame we told the wire to lose');
  assert.equal(bridge.frames, 2, 'the dropped frame never reached the bridge');
});

test('a duplicate delivery is absorbed by the cursor (no double mutation)', async () => {
  const transport = new ControllableTransport();
  const { engine, storage, writeBehind } = await makeEngine();
  const bridge = attachTransport({ transport, sync: engine });
  await bridge.start();

  transport.duplicateNext(1);
  transport.emit(frame(1, 'session.updated', { session: sessionRow({ title: 'once' }) }));
  await bridge.idle();
  await writeBehind.flushNow();

  assert.equal(transport.stats.duplicated, 1);
  assert.equal(engine.applier.stats.duplicates, 1);
  assert.equal((await storage.get('sessions', 'ses_1')).title, 'once');
});

/* ------------------------------------------------------------ delay / reorder */

test('delayed frames are only delivered when the injected timer fires', async () => {
  const timer = manualTimer();
  const transport = new ControllableTransport({ timer });
  const delivered = [];
  transport.subscribe({ onFrame: (row) => delivered.push(row.seq) });
  await transport.connect();

  transport.delayNext(500, 2);
  transport.emit(frame(1, 'session.updated', {}));
  transport.emit(frame(2, 'session.updated', {}));
  transport.emit(frame(3, 'session.updated', {}));

  assert.deepEqual(delivered, [3], 'the immediate frame overtakes the delayed ones');
  assert.equal(transport.stats.pending_delays, 2);

  await timer.advance(500);
  assert.deepEqual(delivered.sort(), [1, 2, 3]);
  assert.equal(transport.stats.pending_delays, 0);
});

test('held frames released in reverse reproduce an out-of-order burst', async () => {
  const transport = new ControllableTransport();
  const delivered = [];
  transport.subscribe({ onFrame: (row) => delivered.push(row.seq) });
  await transport.connect();

  transport.holdNext(3);
  transport.emit(frame(1, 'session.updated', {}));
  transport.emit(frame(2, 'session.updated', {}));
  transport.emit(frame(3, 'session.updated', {}));
  assert.deepEqual(delivered, []);
  assert.equal(transport.stats.held, 3);

  transport.releaseHeld({ reverse: true });
  assert.deepEqual(delivered, [3, 2, 1]);
});

test('an out-of-order burst is applied in cursor order, not arrival order', async () => {
  const transport = new ControllableTransport();
  const { engine, storage, writeBehind } = await makeEngine({
    replay: () => [frame(2, 'session.updated', { session: sessionRow({ title: 'two' }) })],
  });
  const bridge = attachTransport({ transport, sync: engine });
  await bridge.start();

  transport.emit(frame(1, 'session.updated', { session: sessionRow({ title: 'one' }) }));
  transport.holdNext(1); // seq 2 arrives late
  transport.emit(frame(2, 'session.updated', { session: sessionRow({ title: 'two' }) }));
  transport.emit(frame(3, 'session.updated', { session: sessionRow({ title: 'three' }) }));
  await bridge.idle();
  await writeBehind.flushNow();

  assert.equal(engine.stats.gap_count, 1, 'seq 3 without seq 2 opened a gap');
  assert.equal(engine.applier.cursor.applied_seq, 3, 'replay closed the gap and drained seq 3');
  assert.equal((await storage.get('sessions', 'ses_1')).title, 'three');

  const duplicatesBefore = engine.applier.stats.duplicates;
  transport.releaseHeld(); // the held seq 2 finally shows up
  await bridge.idle();
  assert.equal(engine.applier.stats.duplicates, duplicatesBefore + 1);
  assert.equal(engine.applier.cursor.applied_seq, 3, 'the late frame never re-opens a gap');
});

/* ------------------------------------------------------------------- corrupt */

test('a corrupt payload is delivered as-is so the applier can quarantine it', async () => {
  const transport = new ControllableTransport();
  const seen = [];
  transport.subscribe({ onFrame: (row) => seen.push(row) });
  await transport.connect();

  transport.corruptNext(1);
  transport.emit(frame(1, 'session.updated', {}));
  assert.deepEqual(seen, ['<<corrupt-frame>>']);
  assert.equal(transport.stats.corrupted, 1);
});

/* -------------------------------------------------------------------- resync */

test('resync.required drives sync-engine global rebuild, never a per-session patch', async () => {
  const storage = await openStorage();
  // Local world: ses_1 at seq 5 plus ses_old which the server no longer lists.
  await storage.commitEvents(
    [
      put('sessions', 'ses_1', {
        id: 'ses_1',
        title: 'stale',
        status: 'idle',
        updated_at: NOW,
        account_id: 'acc_1',
        rev: 5,
        server_seq: 5,
        deleted: 0,
      }),
      put('sessions', 'ses_old', {
        id: 'ses_old',
        title: 'gone',
        status: 'idle',
        updated_at: NOW,
        account_id: 'acc_1',
        rev: 4,
        server_seq: 4,
        deleted: 0,
      }),
    ],
    5,
  );

  const { engine, calls, writeBehind } = await makeEngine({
    storage,
    rebuild: () => ({
      sessions: [
        { id: 'ses_1', title: 'fresh', status: 'idle', updated_at: NOW },
        { id: 'ses_2', title: 'new', status: 'running', updated_at: NOW },
      ],
      snapshot: {
        session_id: 'ses_1',
        last_seq: 30,
        session: { id: 'ses_1', title: 'fresh', status: 'idle', updated_at: NOW },
        messages: [{ id: 'msg_1', session_id: 'ses_1', role: 'user', created_at: NOW }],
        parts: [],
      },
      latest: 42,
    }),
  });

  const transport = new ControllableTransport();
  const bridge = attachTransport({ transport, sync: engine });
  assert.equal(await bridge.start(), 'live');

  transport.emitResync({ since: 5, latest: 42 });
  await bridge.idle();
  await writeBehind.flushNow();

  assert.equal(bridge.resyncs, 1);
  assert.equal(bridge.frames, 0, 'the resync frame is not fed as a business event');
  assert.deepEqual(calls.rebuild, [{ reason: 'resync', resync: { since: 5, latest: 42 } }]);
  assert.equal(engine.stats.rebuilds, 1);
  assert.equal(engine.stats.strategy, 'global_rebuild');
  assert.equal(engine.mode, 'live');
  assert.equal(engine.applier.cursor.rebuild_epoch, 1, 'N4: the rebuild epoch bumps');
  assert.equal(
    engine.applier.cursor.applied_seq,
    42,
    'anchor = max(resync.latest, snapshot.last_seq)',
  );

  const sessions = new Map(
    (await storage.scan('sessions', { includeDeleted: true })).map((row) => [row.id, row]),
  );
  assert.equal(sessions.get('ses_1').title, 'fresh');
  assert.equal(sessions.get('ses_2').status, 'running');
  assert.equal(
    sessions.get('ses_old').deleted,
    1,
    'sessions absent from the list are tombstoned (§5.4 B step 5)',
  );
  assert.ok(await storage.get('messages', 'msg_1'));
});

/* ------------------------------------------------------------ ws transport */

function fakeSocket() {
  const socket = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    closed: 0,
    close() {
      socket.closed += 1;
    },
    // Test helpers, not part of WebSocketLike:
    open() {
      socket.onopen?.({});
    },
    message(data) {
      socket.onmessage?.({ data });
    },
    drop() {
      socket.onclose?.({});
    },
    fail() {
      socket.onerror?.({});
    },
  };
  return socket;
}

test('websocket skeleton: open → frame → oversize/bad-json drop → close → backoff → reconnect', async () => {
  const timer = manualTimer();
  const sockets = [];
  const transport = new WebSocketTransport({
    socketFactory: () => {
      const socket = fakeSocket();
      sockets.push(socket);
      return socket;
    },
    timer,
    maxFrameBytes: 1024,
  });

  const frames = [];
  const drops = [];
  const resyncs = [];
  const states = [];
  transport.subscribe({
    onFrame: (row) => frames.push(row),
    onDrop: (info) => drops.push(info.reason),
    onResync: (signal) => resyncs.push(signal),
    onState: (state) => states.push(state),
  });

  await transport.connect();
  assert.equal(transport.state, 'connecting');
  sockets[0].open();
  assert.equal(transport.state, 'live');

  sockets[0].message(JSON.stringify(frame(1, 'session.updated', { session: sessionRow() })));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].seq, 1);

  sockets[0].message(JSON.stringify({ ...frame(2, 'session.updated', {}), pad: 'x'.repeat(2000) }));
  assert.deepEqual(drops, ['oversize'], 'the 2MB gate is enforced before JSON.parse');

  sockets[0].message('{not json');
  assert.deepEqual(drops, ['oversize', 'bad-json']);

  sockets[0].message(
    JSON.stringify({
      v: 1,
      seq: 9,
      type: 'resync.required',
      session: null,
      data: { since: 3, latest: 9 },
    }),
  );
  assert.deepEqual(resyncs, [{ since: 3, latest: 9 }]);
  assert.equal(transport.stats.resyncs, 1);

  sockets[0].drop();
  assert.equal(transport.state, 'offline');
  assert.equal(sockets.length, 1, 'no socket before the backoff elapses');
  await timer.advance(500);
  assert.equal(sockets.length, 2, 'the first retry is scheduled at 500ms');
  sockets[1].open();
  assert.equal(transport.state, 'live');
  assert.equal(transport.stats.reconnects, 1);

  await transport.disconnect();
  assert.equal(transport.state, 'closed');
  assert.equal(sockets[1].closed, 1);
  const attempts = transport.stats.attempts;
  await timer.advance(60_000);
  assert.equal(transport.stats.attempts, attempts, 'an explicit disconnect never reconnects');
  assert.deepEqual(states.slice(0, 4), ['connecting', 'live', 'offline', 'connecting']);
});
