#!/usr/bin/env node
/**
 * Real-WebSocket end-to-end (§3.2 + §5.4 B), not a fake socket:
 *
 *   node packages/nini-client-data/scripts/ws-e2e.test.mjs
 *
 * A real `ws` server on an ephemeral port speaks to the real
 * `WebSocketTransport`, whose frames drive a real `SyncEngine` through
 * `attachTransport`. Timings are real (25ms backoff, a few ms between frames)
 * and the whole file finishes in well under two seconds.
 *
 * Covered:
 *   live stream     consecutive global `seq` → `applied_seq` advances, each
 *                   frame applied exactly once
 *   server drop     the socket is closed server-side → transport backs off and
 *                   reconnects with `?since=applied_seq` → only 4,5 are sent
 *   resync          `resync.required { since, latest }` → global rebuild:
 *                   `rebuild_epoch++`, list upserted + tombstones, anchor = latest
 *   dropped frames  bad JSON / oversize frames on a real socket never move the
 *                   cursor (the transport drops them before decode)
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';
import ws from 'ws';

import { hostFacade } from './_host.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { NOW, scope } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const { Server: WsServer } = ws;

const outDir = buildPackage();
const {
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, { timeout = 3000, step = 5 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('until(): condition not met in time');
    await sleep(step);
  }
}

function sessionFrame(seq, id = 'ses_1', title = `t${seq}`) {
  return {
    v: 1,
    seq,
    ts: NOW,
    type: 'session.updated',
    session: id,
    data: { session: { id, title, status: 'idle', updated_at: NOW } },
  };
}

/**
 * A `ws` server that behaves like a real event stream:
 *   - a connection is answered with the backlog strictly after its `?since=`;
 *   - `push()` appends to history and fans out to every live connection;
 *   - `dropClients()` closes the sockets (the reconnect is the client's job).
 */
function startServer() {
  const history = [];
  const connections = [];
  const sockets = new Set();
  const server = new WsServer({ port: 0 });
  let port = 0;

  server.on('connection', (socket, request) => {
    const since =
      Number(new URL(request.url ?? '/', 'http://localhost').searchParams.get('since') ?? 0) || 0;
    connections.push(since);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    for (const frame of history) {
      if (frame.seq > since) socket.send(JSON.stringify(frame));
    }
  });

  function sendRaw(text) {
    for (const socket of sockets) socket.send(text);
  }

  return new Promise((resolve) => {
    server.once('listening', () => {
      port = server.address().port;
      resolve({
        server,
        history,
        connections,
        url: (since) => `ws://127.0.0.1:${port}/stream?since=${since}`,
        pushMany(frames) {
          for (const frame of frames) {
            history.push(frame);
            sendRaw(JSON.stringify(frame));
          }
        },
        broadcastRaw: (text) => sendRaw(text),
        dropClients() {
          for (const socket of sockets) socket.close(4001, 'server drop');
          sockets.clear();
        },
        get clientCount() {
          return sockets.size;
        },
        // T629: drop any socket the client did not close before closing the
        // server, so a throw during setup (before `client` exists) can never
        // leave a live connection that makes `server.close()` wait forever.
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.terminate();
            sockets.clear();
            server.close(done);
          }),
      });
    });
  });
}

/** The real transport + real SyncEngine, wired by `attachTransport`. */
async function openClient(server, options = {}) {
  const base = new MemoryStorage({ now: () => NOW });
  await base.open(scope);
  const storage = hostFacade(base, HOST0);
  if (options.seed) await options.seed(storage);

  const writeBehind = new WriteBehind({
    storage,
    // §5: `persisted_seq` only moves once the batch is durable (I5).
    onPersisted: (seq) => engine?.applier?.markPersisted(seq),
  });
  const engine = new SyncEngine({
    accountId: 'acc_1',
    store: storage,
    sink: writeBehind,
    createApplier: (init) =>
      new EventApplier({ host: HOST0, accountId: 'acc_1', now: () => NOW, ...init }),
    // Only used if a gap ever opens; the reconnect path resumes via `?since=`.
    replay: async ({ since }) => server.history.filter((frame) => frame.seq > since),
    // Strategy B, driven by a real `resync.required` frame below.
    rebuild: async (request) => ({
      sessions: [
        { id: 'ses_1', title: 'rebuilt', status: 'idle', updated_at: NOW },
        { id: 'ses_new', title: 'fresh', status: 'running', updated_at: NOW },
      ],
      snapshot: {
        session_id: 'ses_new',
        last_seq: 8,
        session: { id: 'ses_new', title: 'fresh', status: 'running', updated_at: NOW },
        messages: [],
        parts: [],
      },
      latest: request.resync?.latest ?? 0,
    }),
    now: () => 1000,
    nowIso: () => NOW,
    // T729: the resync path below is a real rebuild, and a rebuild without a
    // directory is refused. No agent profiles in this server ⇒ all core rows.
    agentClasses: () => ({ nonCore: new Set() }),
  });
  await engine.start();
  writeBehind.start();

  // Record every feed outcome *and* the applied_seq it left behind, so
  // monotonicity / "applied exactly once" are measured, not assumed.
  const outcomes = [];
  const feed = engine.feed.bind(engine);
  engine.feed = async (frame) => {
    const outcome = await feed(frame);
    outcomes.push({ seq: frame?.seq, outcome, applied_seq: engine.applier.cursor.applied_seq });
    return outcome;
  };

  const states = [];
  const transport = new WebSocketTransport({
    socketFactory: () => new WebSocket(server.url(engine.applier?.cursor.applied_seq ?? 0)),
    label: 'ws-e2e',
    backoff: { baseMs: 25, maxMs: 100 },
    maxFrameBytes: options.maxFrameBytes ?? 2 * 1024 * 1024,
  });
  const bridge = attachTransport({
    transport,
    sync: engine,
    onState: (state) => states.push(state),
  });
  await bridge.start();

  return {
    storage,
    writeBehind,
    engine,
    transport,
    bridge,
    outcomes,
    states,
    async close() {
      await bridge.stop();
      writeBehind.stop();
      await storage.close();
    },
  };
}

/* -------------------------------------------------- stream / drop / reconnect */

test('real ws: seq streams in, server drop reconnects at since=applied without duplicates', async () => {
  // T629: declare handles outside the try, create them inside it, and close via
  // the finally — so an assertion *or* a throw during setup still frees the
  // listening socket and the process can exit.
  let server;
  let client;
  try {
    server = await startServer();
    client = await openClient(server);
    // ---- live: 3 consecutive frames, pushed with real gaps in between -------
    server.pushMany([1, 2, 3].map((seq) => sessionFrame(seq)));
    await until(() => client.engine.applier.cursor.applied_seq === 3);

    assert.equal(client.engine.applier.cursor.applied_seq, 3);
    assert.equal(client.engine.stats.applied, 3, 'each frame applied once');
    assert.equal(client.engine.stats.duplicates, 0);
    assert.equal(client.engine.stats.gap_count, 0, 'contiguous seq never opens a gap');
    assert.equal(client.transport.state, 'live');
    assert.deepEqual(server.connections, [0], 'the first connection asked for since=0');

    // ---- server drops the client: reconnect must resume from applied_seq ----
    server.dropClients();
    await until(() => server.connections.length === 2);
    assert.equal(server.connections[1], 3, 'the reconnect URL carries since=applied_seq');

    await until(() => client.transport.state === 'live');
    server.pushMany([4, 5].map((seq) => sessionFrame(seq)));
    await until(() => client.engine.applier.cursor.applied_seq === 5);
    await client.writeBehind.flushNow();

    assert.equal(client.engine.applier.cursor.applied_seq, 5);
    assert.equal(client.engine.applier.cursor.persisted_seq, 5);
    assert.equal(client.engine.stats.applied, 5, 'nothing was applied twice across the drop');
    assert.equal(client.engine.stats.duplicates, 0);
    assert.equal(
      client.engine.stats.replays,
      0,
      'resume came from the server backlog, not a replay',
    );
    assert.equal(client.bridge.frames, 5);
    assert.equal(client.transport.stats.reconnects, 1);
    assert.equal(client.transport.stats.opens, 2);
    assert.ok(client.states.includes('offline'), 'the transport reported the drop');

    // Monotonic applied_seq, one applied outcome per seq 1..5.
    const applied = client.outcomes.map((row) => row.applied_seq);
    assert.deepEqual(applied, [1, 2, 3, 4, 5]);
    assert.deepEqual(
      client.outcomes.map((row) => row.seq),
      [1, 2, 3, 4, 5],
    );

    // ---- resync.required → global rebuild, list replaced atomically ---------
    await client.storage.commitEvents(
      [
        {
          store: 'sessions',
          key: 'ses_gone',
          op: 'put',
          doc: {
            id: 'ses_gone',
            title: 'local only',
            status: 'idle',
            updated_at: NOW,
            account_id: 'acc_1',
            rev: 1,
            server_seq: 1,
            deleted: 0,
          },
        },
      ],
      5,
    );

    server.broadcastRaw(
      JSON.stringify({
        v: 1,
        seq: 10,
        ts: NOW,
        type: 'resync.required',
        session: null,
        data: { since: 5, latest: 10 },
      }),
    );
    await until(() => client.engine.stats.rebuilds === 1);
    await client.writeBehind.flushNow();

    assert.equal(client.bridge.resyncs, 1);
    assert.equal(client.bridge.frames, 5, 'the resync control frame is not a business frame');
    assert.equal(client.engine.applier.cursor.rebuild_epoch, 1, 'N4: the rebuild epoch bumps');
    assert.equal(client.engine.applier.cursor.applied_seq, 10, 'anchor = resync.latest');
    assert.equal(client.engine.stats.strategy, 'global_rebuild');

    const sessions = new Map(
      (await client.storage.scan('sessions', { includeDeleted: true })).map((row) => [row.id, row]),
    );
    assert.equal(sessions.get('ses_1').title, 'rebuilt', 'the list is the new source of truth');
    assert.equal(sessions.get('ses_new').status, 'running');
    assert.equal(
      sessions.get('ses_gone').deleted,
      1,
      'a local session absent from the list is tombstoned',
    );
    assert.equal(
      sessions.get('ses_1').server_seq,
      10,
      'list rows land at the anchor in one commit',
    );
  } finally {
    await client?.close();
    await server?.close();
  }
});

/* -------------------------------------------------------- dropped-frame path */

test('real ws: bad JSON and oversize frames are dropped and never move the cursor', async () => {
  let server;
  let client;
  try {
    server = await startServer();
    client = await openClient(server, { maxFrameBytes: 1024 });
    server.pushMany([sessionFrame(1)]);
    await until(() => client.engine.applier.cursor.applied_seq === 1);

    server.broadcastRaw('{not json');
    server.broadcastRaw(JSON.stringify({ ...sessionFrame(2), pad: 'x'.repeat(2048) }));
    await until(() => client.transport.stats.dropped === 2);

    assert.equal(client.transport.state, 'live');
    assert.equal(
      client.engine.applier.cursor.applied_seq,
      1,
      'a dropped frame is not a cursor event',
    );
    assert.equal(client.engine.stats.gap_count, 0, 'dropping before decode is not a stream gap');
    assert.equal(client.bridge.frames, 1);

    // The stream is still usable afterwards: valid frames land normally.
    server.pushMany([sessionFrame(2), sessionFrame(3)]);
    await until(() => client.engine.applier.cursor.applied_seq === 3);
    await client.writeBehind.flushNow();
    assert.equal(client.engine.applier.cursor.persisted_seq, 3);
  } finally {
    await client?.close();
    await server?.close();
  }
});
