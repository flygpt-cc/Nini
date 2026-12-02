#!/usr/bin/env node
/**
 * `@nini/sdk-ts` transport tests (node:test, no extra dependencies).
 *
 *   node packages/nini-sdk-ts/scripts/test.mjs
 *
 * Compiles the real `src/*.ts` to a temp dir with the workspace `tsc`, then
 * exercises the shipped code against:
 *   - a fake HTTP service (REST + `/ws`) for direct mode;
 *   - a fake relay (route / frame / base64 / rpc.result) for relay mode.
 *
 * Covered: RPC id matching under concurrency, 30s-style timeout, disconnect
 * rejection + recovery, resume handshake timing, fatal pairing codes, and the
 * direct/relay interface parity.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import WS from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
const sdkRoot = path.resolve(here, '..');
const repoRoot = path.resolve(sdkRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-sdk-test-'));
process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

const srcDir = path.join(sdkRoot, 'src');
const sourceFiles = readdirSync(srcDir)
  .filter((name) => name.endsWith('.ts'))
  .map((name) => path.join(srcDir, name));

console.log(`[build] tsc -> ${outDir}`);
execFileSync(
  tscBin,
  [
    '--outDir',
    outDir,
    '--rootDir',
    srcDir,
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
    ...sourceFiles,
  ],
  { stdio: 'inherit' },
);

const require = createRequire(import.meta.url);
const { NiniClient, NiniApiError, RPC_TIMEOUT_MS } = require(path.join(outDir, 'index.js'));
const { utf8ToBase64, base64ToUtf8 } = require(path.join(outDir, 'util.js'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const server = new WS.Server({ port: 0, host: '127.0.0.1' });
  const sockets = new Set();
  const frames = [];
  const timeline = [];
  const resumes = [];
  let connections = 0;

  server.on('connection', (ws) => {
    connections += 1;
    const opened = Date.now();
    sockets.add(ws);
    timeline.push({ kind: 'open', at: opened });
    ws.on('close', () => sockets.delete(ws));
    ws.send(JSON.stringify({ t: 'route', machine: 'mac-fake', ch: 'ch_fake' }));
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
      if (inner.type === 'resume') {
        resumes.push({ since: inner.since, latencyMs: Date.now() - opened });
      }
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
        resumes,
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

const relayClient = (relay, options = {}) =>
  NiniClient.relay({ relayUrl: relay.url, code: '123456', clientKind: 'mobile', ...options });

/* ------------------------------------------------------------------ fake HTTP */

async function startFakeHttp() {
  const requests = [];
  const wsRequests = [];
  let sockets = new Set();

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://local');
    requests.push({ method: req.method, path: url.pathname, auth: req.headers.authorization });
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/health') return json(200, { ok: true, name: 'fake', version: '1' });
    if (req.headers.authorization !== 'Bearer secret') {
      return json(401, { code: 'unauthorized', message: 'bad token' });
    }
    if (url.pathname === '/api/info') {
      return json(200, {
        server_id: 'srv',
        version: '1',
        protocol: 1,
        workspace: '/tmp',
        capabilities: [],
      });
    }
    if (url.pathname === '/api/sessions') {
      return json(200, {
        items: [
          {
            id: 'ses_1',
            title: 'one',
            cwd: null,
            model: null,
            status: 'idle',
            created_at: '',
            updated_at: '',
          },
        ],
      });
    }
    return json(404, { code: 'not_found', message: 'nope' });
  });

  const wss = new WS.Server({ server, path: '/ws' });
  wss.on('connection', (socket, req) => {
    const url = new URL(req.url || '/ws', 'http://local');
    wsRequests.push({
      since: Number(url.searchParams.get('since') || '0'),
      token: url.searchParams.get('token') || '',
    });
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (message.type === 'ping') socket.send(JSON.stringify({ type: 'pong', seq: 7 }));
    });
    socket.send(
      JSON.stringify({
        v: 1,
        seq: 0,
        ts: '',
        type: 'server.hello',
        session: null,
        data: { server_id: 'srv', name: 'fake', version: '1', protocol: 1, workspace: '/tmp' },
      }),
    );
    socket.send(
      JSON.stringify({
        v: 1,
        seq: 7,
        ts: '',
        type: 'server.heartbeat',
        session: null,
        data: { uptime_s: 1 },
      }),
    );
    // Force a reconnect so `since` replay can be observed.
    setTimeout(() => socket.close(), 120);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    wsRequests,
    close() {
      for (const socket of sockets) socket.terminate();
      wss.close();
      server.close();
    },
  };
}

/* ------------------------------------------------------------------- tests */

test('direct client sends the bearer token and unwraps {items}', async () => {
  const http = await startFakeHttp();
  const client = NiniClient.direct({ baseUrl: http.baseUrl, token: 'secret' });
  try {
    const sessions = await client.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, 'ses_1');
    assert.ok(
      http.requests.every((item) => item.path === '/health' || item.auth === 'Bearer secret'),
    );
  } finally {
    client.close();
    http.close();
  }
});

test('direct events resume from the highest seq after a drop', async () => {
  const http = await startFakeHttp();
  const client = NiniClient.direct({ baseUrl: http.baseUrl, token: 'secret' });
  try {
    const seen = [];
    const iterable = client.events(0, {
      onStatus: () => {},
    });
    const pump = (async () => {
      for await (const event of iterable) {
        seen.push(event.type);
        if (seen.length >= 2) break;
      }
    })();
    await pump;
    assert.deepEqual(seen, ['server.hello', 'server.heartbeat']);
    // first socket closes after 120ms; the channel must reconnect at seq 7.
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && http.wsRequests.length < 2) await sleep(20);
    assert.equal(http.wsRequests[0].token, 'secret');
    assert.equal(http.wsRequests[0].since, 0);
    assert.equal(http.wsRequests[1]?.since, 7);
  } finally {
    client.close();
    http.close();
  }
});

test('direct and relay clients expose the same business surface', async () => {
  const relay = await startFakeRelay(() => ({
    status: 200,
    body: {
      session: {
        id: 's',
        title: 's',
        cwd: null,
        model: null,
        status: 'idle',
        created_at: '',
        updated_at: '',
      },
      messages: [],
      last_seq: 0,
    },
  }));
  const direct = NiniClient.direct({ baseUrl: 'http://127.0.0.1:1', token: 'x' });
  const viaRelay = relayClient(relay);
  try {
    const methods = [
      'health',
      'info',
      'listSessions',
      'createSession',
      'getSession',
      'deleteSession',
      'listMessages',
      'snapshot',
      'prompt',
      'abort',
      'resolvePermission',
      'fileTree',
      'fileContent',
      'writeFile',
      'fileDiff',
      'openPty',
      'events',
      'close',
    ];
    for (const method of methods) {
      assert.equal(typeof direct[method], 'function', `direct.${method}`);
      assert.equal(typeof viaRelay[method], 'function', `relay.${method}`);
    }
    assert.equal(direct.kind, 'direct');
    assert.equal(viaRelay.kind, 'relay');
    const snapshot = await viaRelay.snapshot('ses_same');
    assert.equal(snapshot.session.id, 's');
  } finally {
    direct.close();
    viaRelay.close();
    relay.close();
  }
});

test('relay rejects paths the contract forbids', async () => {
  const relay = await startFakeRelay(() => ({ status: 200, body: {} }));
  const client = relayClient(relay);
  try {
    await assert.rejects(
      () => client.transport.request('POST', '/health', {}),
      (error) => {
        assert.ok(error instanceof NiniApiError);
        assert.equal(error.code, 'bad_rpc_path');
        return true;
      },
    );
    await assert.rejects(
      () => client.transport.request('POST', '/api/pty/pty_1', {}),
      (error) => {
        assert.equal(error.code, 'pty_over_rpc');
        return true;
      },
    );
  } finally {
    client.close();
    relay.close();
  }
});

test('relay rejects bodies above the 8 MiB cap', async () => {
  const relay = await startFakeRelay(() => ({ status: 200, body: {} }));
  const client = relayClient(relay);
  try {
    await assert.rejects(
      () => client.prompt('s1', 'x'.repeat(8 * 1024 * 1024 + 10)),
      (error) => {
        assert.equal(error.status, 413);
        assert.equal(error.code, 'payload_too_large');
        return true;
      },
    );
  } finally {
    client.close();
    relay.close();
  }
});

test('replies are matched by id, not by arrival order', async () => {
  const relay = await startFakeRelay((frame) => {
    const sessionId = frame.path.split('/')[3];
    return {
      status: 200,
      body: {
        session: {
          id: sessionId,
          title: sessionId,
          cwd: null,
          model: null,
          status: 'idle',
          created_at: '',
          updated_at: '',
        },
        messages: [],
        last_seq: 1,
      },
      delayMs: sessionId === 'ses_a' ? 70 : sessionId === 'ses_b' ? 35 : 5,
    };
  });
  const client = relayClient(relay);
  try {
    const [a, b, c] = await Promise.all([
      client.snapshot('ses_a'),
      client.snapshot('ses_b'),
      client.snapshot('ses_c'),
    ]);
    assert.equal(a.session.id, 'ses_a');
    assert.equal(b.session.id, 'ses_b');
    assert.equal(c.session.id, 'ses_c');
    const rpcFrames = relay.frames.filter((frame) => frame.type === 'rpc');
    assert.equal(rpcFrames.length, 3);
    assert.equal(new Set(rpcFrames.map((frame) => frame.id)).size, 3);
  } finally {
    client.close();
    relay.close();
  }
});

test('3 concurrent prompts stay in their own reply', async () => {
  const relay = await startFakeRelay((frame) => {
    const session = frame.path.split('/')[3];
    return {
      status: 200,
      body: { session, message_id: `msg_${session}` },
      delayMs: session === 'ses_1' ? 45 : session === 'ses_2' ? 15 : 30,
    };
  });
  const client = relayClient(relay);
  try {
    const results = await Promise.all([
      client.prompt('ses_1', 'one'),
      client.prompt('ses_2', 'two'),
      client.prompt('ses_3', 'three'),
    ]);
    assert.deepEqual(
      results.map((item) => item.message_id),
      ['msg_ses_1', 'msg_ses_2', 'msg_ses_3'],
    );
  } finally {
    client.close();
    relay.close();
  }
});

test('missing rpc.result times out with a retryable error', async () => {
  const relay = await startFakeRelay((frame) =>
    frame.path.includes('never') ? null : { status: 200, body: {} },
  );
  const client = relayClient(relay, { rpcTimeoutMs: 120 });
  try {
    const started = Date.now();
    await assert.rejects(
      () => client.abort('ses_never'),
      (error) => {
        assert.ok(error instanceof NiniApiError);
        assert.equal(error.code, 'rpc_timeout');
        assert.equal(error.retryable, true);
        assert.equal(RPC_TIMEOUT_MS, 30000);
        return true;
      },
    );
    assert.ok(Date.now() - started < 2000);
  } finally {
    client.close();
    relay.close();
  }
});

test('resume is only sent after routing with a cursor, within 100ms', async () => {
  const relay = await startFakeRelay(() => ({ status: 200, body: {} }));
  try {
    const first = relayClient(relay, { lastSeq: 0 });
    first.events(0, {});
    await sleep(200);
    assert.equal(relay.resumes.length, 0, 'fresh connect must not resume');
    first.close();
    await sleep(80);

    const second = relayClient(relay, { lastSeq: 42 });
    second.events(42, {});
    await sleep(200);
    assert.equal(relay.resumes.length, 1);
    assert.equal(relay.resumes[0].since, 42);
    assert.ok(relay.resumes[0].latencyMs <= 100, `resume took ${relay.resumes[0].latencyMs}ms`);
    second.close();
  } finally {
    relay.close();
  }
});

test('dropping the link rejects every in-flight request and recovers', async () => {
  const relay = await startFakeRelay((frame, ctx) => {
    if (frame.path.includes('slow')) {
      setTimeout(() => ctx.ws.close(1000, 'machine gone'), 30);
      return null;
    }
    return { status: 200, body: { message_id: 'msg_after_reconnect' } };
  });
  const client = relayClient(relay, { rpcTimeoutMs: 5000 });
  try {
    const results = await Promise.allSettled([
      client.prompt('ses_slow', 'x'),
      client.abort('ses_slow'),
    ]);
    for (const result of results) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.code, 'rpc_disconnected');
      assert.equal(result.reason.retryable, true);
    }
    await sleep(1200);
    const again = await client.prompt('ses_1', 'hello again');
    assert.equal(again.message_id, 'msg_after_reconnect');
    assert.ok(relay.connections >= 2);
  } finally {
    client.close();
    relay.close();
  }
});

test('fatal pairing codes are not retried', async () => {
  const server = new WS.Server({ port: 0, host: '127.0.0.1' });
  let connections = 0;
  server.on('connection', (socket) => {
    connections += 1;
    socket.send(JSON.stringify({ t: 'error', code: 'invalid_code' }));
    setTimeout(() => socket.close(4404, 'invalid'), 20);
  });
  await new Promise((resolve) => server.on('listening', resolve));
  const url = `ws://127.0.0.1:${server.address().port}`;
  const client = NiniClient.relay({ relayUrl: url, code: '000000', clientKind: 'web' });
  try {
    await assert.rejects(
      () => client.listSessions(),
      (error) => {
        assert.equal(error.code, 'relay_fatal');
        assert.match(error.message, /配对码无效或已过期/);
        return true;
      },
    );
    await sleep(1500);
    assert.equal(connections, 1, 'fatal errors must not reconnect');
  } finally {
    client.close();
    server.close();
  }
});
