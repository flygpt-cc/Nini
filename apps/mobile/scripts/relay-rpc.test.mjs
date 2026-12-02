#!/usr/bin/env node
/**
 * relay WS RPC tests (contract v1.2 §15) — no test framework, no new deps.
 *
 *   node apps/mobile/scripts/relay-rpc.test.mjs
 *
 * What it does:
 *  1. compiles the real `src/api/*.ts` to a temp dir with the workspace `tsc`
 *     (the test exercises the shipped code, not a copy);
 *  2. starts a fake relay + fake service on one WebSocket server that speaks the
 *     relay wire format (`route` / `frame` + base64 payloads) and answers `rpc`
 *     frames with `rpc.result`;
 *  3. drives the real `NiniSocket` + `RpcClient` + `NiniHttpClient` over it.
 *
 * Covered:
 *  - request id matching (out-of-order replies do not cross);
 *  - 3 concurrent requests never mix up their results;
 *  - 30s-style timeout surfaces a retryable `rpc_timeout`;
 *  - dropping the link rejects every in-flight request (`rpc_disconnected`);
 *  - `rpc.result` frames never reach the event reducer;
 *  - `/api/pty` and non-`/api/` paths are refused client-side.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-rpc-'));
process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

console.log(`[build] tsc -> ${outDir}`);
execFileSync(
  tscBin,
  [
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src', 'api'),
    '--module',
    'commonjs',
    '--moduleResolution',
    'node',
    '--ignoreDeprecations',
    '6.0',
    '--target',
    'es2022',
    '--lib',
    'es2022,dom',
    '--strict',
    '--skipLibCheck',
    '--esModuleInterop',
    '--noEmit',
    'false',
    path.join(appRoot, 'src', 'api', 'client.ts'),
    path.join(appRoot, 'src', 'api', 'rpc.ts'),
    path.join(appRoot, 'src', 'api', 'ws.ts'),
    path.join(appRoot, 'src', 'api', 'base64.ts'),
    path.join(appRoot, 'src', 'api', 'types.ts'),
  ],
  { stdio: 'inherit' },
);

const require = createRequire(import.meta.url);
const { NiniHttpClient, ApiError } = require(path.join(outDir, 'client.js'));
const { RpcClient, RelayTransport, RPC_TIMEOUT_MS } = require(path.join(outDir, 'rpc.js'));
const { NiniSocket } = require(path.join(outDir, 'ws.js'));
const { base64ToUtf8, utf8ToBase64 } = require(path.join(outDir, 'base64.js'));

const wsModule = require('ws');
const WebSocketServer = wsModule.WebSocketServer ?? wsModule.Server;

/* ------------------------------------------------------------------ fake relay */

/**
 * One WS server that plays relay *and* service:
 *  - relay: sends `route`, wraps/unwraps base64 `frame`s;
 *  - service: answers `rpc` frames with `rpc.result`, streams one event.
 *
 * `behaviour(frame, ctx)` may return:
 *   { status, body, delayMs }  -> reply
 *   { close: true }            -> drop the connection instead of replying
 *   null                       -> never reply (for timeout tests)
 */
function startFakeRelay(behaviour) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const sockets = new Set();
  const frames = [];
  const timeline = [];
  let connections = 0;

  server.on('connection', (ws) => {
    connections += 1;
    sockets.add(ws);
    timeline.push({ kind: 'open', at: Date.now() });
    ws.on('close', () => sockets.delete(ws));
    ws.send(JSON.stringify({ t: 'route', machine: 'mac-fake', ch: 'ch_fake' }));
    // server.hello as a normal event: must reach onEvent, not the RPC layer.
    ws.send(
      JSON.stringify({
        t: 'frame',
        ch: 'ch_fake',
        payload: utf8ToBase64(
          JSON.stringify({
            v: 1,
            seq: 1,
            ts: '2026-12-02T00:00:00.000Z',
            type: 'server.hello',
            session: null,
            data: {
              server_id: 'fake',
              name: 'fake',
              version: '0.0.1',
              protocol: 1,
              workspace: '/tmp',
            },
          }),
        ),
      }),
    );

    ws.on('message', (raw) => {
      let outer;
      try {
        outer = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (outer.t !== 'frame' || typeof outer.payload !== 'string') return;
      const inner = JSON.parse(base64ToUtf8(outer.payload));
      frames.push(inner);
      timeline.push({ kind: 'frame', at: Date.now(), inner });
      if (inner.type !== 'rpc') return;
      const decision = behaviour(inner, { ws, connections });
      if (!decision) return;
      if (decision.close) {
        ws.close(1000, 'fake relay drop');
        return;
      }
      const send = () =>
        ws.send(
          JSON.stringify({
            t: 'frame',
            ch: 'ch_fake',
            payload: utf8ToBase64(
              JSON.stringify({
                type: 'rpc.result',
                id: inner.id,
                status: decision.status,
                body: decision.body,
              }),
            ),
          }),
        );
      if (decision.delayMs) setTimeout(send, decision.delayMs);
      else send();
    });
  });

  return new Promise((resolve) => {
    server.on('listening', () => {
      const { port } = server.address();
      resolve({
        url: `ws://127.0.0.1:${port}`,
        frames,
        timeline,
        get connections() {
          return connections;
        },
        close() {
          for (const ws of sockets) {
            try {
              ws.terminate();
            } catch {
              // ignore
            }
          }
          server.close();
        },
      });
    });
  });
}

/** Resolve once the socket reports `online` (relay route received). */
function whenOnline(socket, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket never became online')), timeoutMs);
    const tick = setInterval(() => {
      if (socket.isReady()) {
        clearTimeout(timer);
        clearInterval(tick);
        resolve();
      }
    }, 10);
  });
}

async function wait(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function makeClient(url, socketBox, options = {}) {
  const rpc = new RpcClient({
    send: (frame) => socketBox.socket?.sendServiceFrame(frame) ?? false,
    ...options,
  });
  const client = new NiniHttpClient({ transport: new RelayTransport(rpc) });
  return { rpc, client };
}

const relayConfig = (url, code = '123456') => ({ mode: 'relay', relayUrl: url, code });

/* ------------------------------------------------------------------ pure units */

test('rpc rejects paths the contract forbids', async () => {
  const rpc = new RpcClient({ send: () => true, timeoutMs: 1000 });
  await assert.rejects(
    () => rpc.request('POST', '/health', {}),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.code, 'bad_rpc_path');
      return true;
    },
  );
  await assert.rejects(
    () => rpc.request('POST', '/api/pty/pty_1', {}),
    (error) => {
      assert.equal(error.code, 'pty_over_rpc');
      return true;
    },
  );
  // Nothing was sent: the pending map must be empty.
  assert.equal(rpc.pendingCount, 0);
});

test('rpc rejects bodies above the 8 MiB cap', async () => {
  const rpc = new RpcClient({ send: () => true, timeoutMs: 1000 });
  const big = 'x'.repeat(8 * 1024 * 1024 + 10);
  await assert.rejects(
    () => rpc.request('POST', '/api/sessions/s1/prompt', { text: big }),
    (error) => {
      assert.equal(error.status, 413);
      assert.equal(error.code, 'payload_too_large');
      return true;
    },
  );
  assert.equal(rpc.pendingCount, 0);
});

test('default RPC timeout is the contract 30s', () => {
  assert.equal(RPC_TIMEOUT_MS, 30000);
});

/* ------------------------------------------------------------------ id matching */

test('replies are matched by id, not by arrival order', async () => {
  const relay = await startFakeRelay((frame) => {
    const sessionId = frame.path.split('/')[3];
    return {
      status: 200,
      body: {
        session: {
          id: sessionId,
          title: sessionId,
          status: 'idle',
          created_at: '',
          updated_at: '',
        },
        messages: [],
        last_seq: 1,
      },
      // reply out of order: a is slowest, c is fastest
      delayMs: sessionId === 'ses_a' ? 70 : sessionId === 'ses_b' ? 35 : 5,
    };
  });
  const socketBox = { socket: null };
  const seen = [];
  const socket = new NiniSocket(relayConfig(relay.url), {
    getSince: () => 0,
    onEvent: (event) => seen.push(event.type),
    onPhase: () => {},
    onServiceFrame: (frame) => socketBox.rpc?.handleFrame(frame),
    onLinkLost: (detail) => socketBox.rpc?.failAll(detail),
  });
  socketBox.socket = socket;
  const { rpc, client } = makeClient(relay.url, socketBox);
  socketBox.rpc = rpc;
  try {
    socket.start();
    await whenOnline(socket);
    // server.hello must reach the reducer path, not the RPC path.
    await wait(30);
    assert.deepEqual(seen, ['server.hello']);

    const [a, b, c] = await Promise.all([
      client.snapshot('ses_a'),
      client.snapshot('ses_b'),
      client.snapshot('ses_c'),
    ]);
    // Each promise got the reply for its own id, even though c answered first.
    assert.equal(a.session.id, 'ses_a');
    assert.equal(b.session.id, 'ses_b');
    assert.equal(c.session.id, 'ses_c');
    const rpcFrames = relay.frames.filter((frame) => frame.type === 'rpc');
    assert.equal(rpcFrames.length, 3);
    assert.equal(new Set(rpcFrames.map((frame) => frame.id)).size, 3);
    // rpc.result never turned into an event.
    assert.deepEqual(seen, ['server.hello']);
  } finally {
    socket.stop();
    relay.close();
  }
});

/* ------------------------------------------------------------------ concurrency */

test('3 concurrent prompts stay in their own reply (no crossing)', async () => {
  const relay = await startFakeRelay((frame) => {
    const session = frame.path.split('/')[3];
    return {
      status: 200,
      body: { session, message_id: `msg_${session}` },
      delayMs: session === 'ses_1' ? 45 : session === 'ses_2' ? 15 : 30,
    };
  });
  const socketBox = { socket: null };
  const socket = new NiniSocket(relayConfig(relay.url), {
    getSince: () => 0,
    onEvent: () => {},
    onPhase: () => {},
    onServiceFrame: (frame) => socketBox.rpc?.handleFrame(frame),
    onLinkLost: (detail) => socketBox.rpc?.failAll(detail),
  });
  socketBox.socket = socket;
  const { rpc, client } = makeClient(relay.url, socketBox);
  socketBox.rpc = rpc;
  try {
    socket.start();
    await whenOnline(socket);
    const results = await Promise.all([
      client.prompt('ses_1', 'one'),
      client.prompt('ses_2', 'two'),
      client.prompt('ses_3', 'three'),
    ]);
    assert.deepEqual(results, ['msg_ses_1', 'msg_ses_2', 'msg_ses_3']);
    assert.equal(rpc.pendingCount, 0);
  } finally {
    socket.stop();
    relay.close();
  }
});

/* ------------------------------------------------------------------ timeout */

test('a missing rpc.result times out with a retryable error', async () => {
  const relay = await startFakeRelay((frame) =>
    frame.path.includes('never') ? null : { status: 200, body: {} },
  );
  const socketBox = { socket: null };
  const socket = new NiniSocket(relayConfig(relay.url), {
    getSince: () => 0,
    onEvent: () => {},
    onPhase: () => {},
    onServiceFrame: (frame) => socketBox.rpc?.handleFrame(frame),
    onLinkLost: (detail) => socketBox.rpc?.failAll(detail),
  });
  socketBox.socket = socket;
  const { rpc, client } = makeClient(relay.url, socketBox, { timeoutMs: 120 });
  socketBox.rpc = rpc;
  try {
    socket.start();
    await whenOnline(socket);
    const started = Date.now();
    await assert.rejects(
      () => client.abort('ses_never'),
      (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 0);
        assert.equal(error.code, 'rpc_timeout');
        assert.equal(error.retryable, true);
        assert.match(error.message, /可重试/);
        return true;
      },
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 100 && elapsed < 2000, `timeout fired after ${elapsed}ms`);
    assert.equal(rpc.pendingCount, 0);
  } finally {
    socket.stop();
    relay.close();
  }
});

/* ------------------------------------------------------------------ file cap */

test('file preview above 1 MiB is refused locally', async () => {
  const relay = await startFakeRelay((frame) => {
    if (frame.path.includes('/files/content')) {
      const big = frame.path.includes('big');
      return {
        status: 200,
        body: {
          path: big ? 'big.log' : 'small.txt',
          content: big ? 'x'.repeat(1024 * 1024 + 1) : 'ok',
          hash: 'h',
        },
      };
    }
    return { status: 200, body: {} };
  });
  const box = { socket: null };
  const socket = new NiniSocket(relayConfig(relay.url), {
    getSince: () => 0,
    onEvent: () => {},
    onPhase: () => {},
    onServiceFrame: (frame) => box.rpc?.handleFrame(frame),
    onLinkLost: (detail) => box.rpc?.failAll(detail),
  });
  box.socket = socket;
  const { rpc, client } = makeClient(relay.url, box);
  box.rpc = rpc;
  try {
    socket.start();
    await whenOnline(socket);
    const small = await client.fileContent('small.txt');
    assert.equal(small.content, 'ok');
    await assert.rejects(
      () => client.fileContent('big.log'),
      (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 413);
        assert.equal(error.code, 'file_too_large');
        assert.match(error.message, /请用 CLI 查看/);
        return true;
      },
    );
  } finally {
    socket.stop();
    relay.close();
  }
});

/* ------------------------------------------------------------------ resume */

test('relay resume handshake respects the 100ms window', async () => {
  const relay = await startFakeRelay(() => ({ status: 200, body: {} }));
  const openSocket = (getSince) => {
    const box = { socket: null };
    const socket = new NiniSocket(relayConfig(relay.url), {
      getSince,
      onEvent: () => {},
      onPhase: () => {},
      onServiceFrame: (frame) => box.rpc?.handleFrame(frame),
      onLinkLost: (detail) => box.rpc?.failAll(detail),
    });
    box.socket = socket;
    socket.start();
    return { socket, box };
  };

  try {
    // First connection, no local cursor: the service keeps its full replay.
    const first = openSocket(() => 0);
    await whenOnline(first.socket);
    await wait(150);
    assert.equal(relay.frames.filter((frame) => frame.type === 'resume').length, 0);
    first.socket.stop();
    await wait(50);

    // Reconnect with a cursor: resume must be the first thing we say.
    const second = openSocket(() => 42);
    await whenOnline(second.socket);
    await wait(120);
    const resumes = relay.frames.filter((frame) => frame.type === 'resume');
    assert.equal(resumes.length, 1);
    assert.equal(resumes[0].since, 42);
    const opens = relay.timeline.filter((entry) => entry.kind === 'open');
    const openAt = opens[opens.length - 1].at;
    const resumeAt = relay.timeline
      .filter((entry) => entry.kind === 'frame' && entry.inner.type === 'resume')
      .pop().at;
    assert.ok(resumeAt - openAt < 100, `resume took ${resumeAt - openAt}ms (limit 100ms)`);
    second.socket.stop();
  } finally {
    relay.close();
  }
});

/* ------------------------------------------------------------------ disconnect */

test('dropping the link rejects every in-flight request and recovers', async () => {
  const relay = await startFakeRelay((frame, ctx) => {
    if (frame.path.includes('slow')) {
      // Kill the link while this call is in flight.
      setTimeout(() => ctx.ws.close(1000, 'machine gone'), 30);
      return null;
    }
    return { status: 200, body: { message_id: 'msg_after_reconnect' } };
  });
  const socketBox = { socket: null };
  const socket = new NiniSocket(relayConfig(relay.url), {
    getSince: () => 0,
    onEvent: () => {},
    onPhase: () => {},
    onServiceFrame: (frame) => socketBox.rpc?.handleFrame(frame),
    onLinkLost: (detail) => socketBox.rpc?.failAll(detail),
  });
  socketBox.socket = socket;
  const { rpc, client } = makeClient(relay.url, socketBox, { timeoutMs: 5000 });
  socketBox.rpc = rpc;
  try {
    socket.start();
    await whenOnline(socket);

    const pending = Promise.allSettled([client.prompt('ses_slow', 'x'), client.abort('ses_slow')]);
    const results = await pending;
    for (const result of results) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.code, 'rpc_disconnected');
      assert.equal(result.reason.retryable, true);
    }
    assert.equal(rpc.pendingCount, 0);

    // 1s backoff, then a fresh route: the same client must work again.
    await whenOnline(socket, 6000);
    await wait(200);
    const messageId = await client.prompt('ses_1', 'hello again');
    assert.equal(messageId, 'msg_after_reconnect');
    assert.ok(relay.connections >= 2, `expected a reconnect, saw ${relay.connections} connections`);
  } finally {
    socket.stop();
    relay.close();
  }
});
