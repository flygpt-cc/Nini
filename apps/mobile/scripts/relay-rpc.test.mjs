#!/usr/bin/env node
/**
 * relay WS RPC tests for the mobile client (contract v1.2 §15).
 *
 *   node apps/mobile/scripts/relay-rpc.test.mjs
 *
 * The phone no longer ships its own transport: this test compiles the real
 * `@nini/sdk-ts` sources (the exact code the app consumes) and drives
 * `NiniClient` through a fake relay + fake direct service.
 *
 * Covered: REST-over-RPC, `by=mobile` permission attribution, id matching under
 * concurrency, 30s-style timeout, disconnect rejection + recovery, resume
 * handshake timing, and the direct/relay parity the app relies on.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import WS from 'ws';

import { FakeE2EServer } from '../../../packages/nini-sdk-ts/scripts/fake-e2e.mjs';

import { installWatchdog } from './_watchdog.mjs';

// T633: bound every test run. This file is the only entry in the package that
// opens real listening sockets (`http` + `ws`, `listen(0)`), so it is the only
// place a leaked handle can silently keep the event loop alive forever.
installWatchdog();

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const sdkSrc = path.join(repoRoot, 'packages', 'nini-sdk-ts', 'src');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-rpc-'));
// The compiled SDK requires `@noble/*`; a temp dir has no node_modules ancestor.
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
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
    sdkSrc,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
    '--target',
    'es2022',
    '--lib',
    'es2022,dom',
    '--strict',
    '--skipLibCheck',
    '--esModuleInterop',
    '--noEmit',
    'false',
    ...readdirSync(sdkSrc)
      .filter((name) => name.endsWith('.ts'))
      .map((name) => path.join(sdkSrc, name)),
  ],
  { stdio: 'inherit' },
);

const require = createRequire(import.meta.url);
const { NiniClient, NiniApiError, RPC_TIMEOUT_MS } = require(path.join(outDir, 'index.js'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ fake relay */

function startFakeRelay(behaviour) {
  const server = new WS.Server({ port: 0, host: '127.0.0.1' });
  const sockets = new Set();
  const frames = [];
  const openedAt = new Map();
  const resumes = [];
  let connections = 0;

  server.on('connection', (ws) => {
    connections += 1;
    const ch = 'ch_fake';
    const e2e = new FakeE2EServer('123456');
    let sealed = false;
    sockets.add(ws);
    openedAt.set(ch, Date.now());
    ws.on('close', () => sockets.delete(ws));

    const send = (payload) => ws.send(JSON.stringify({ t: 'frame', ch, payload }));
    const sendPlain = (text) => send(Buffer.from(text, 'utf8').toString('base64'));
    const sendSealed = (value) => send(Buffer.from(e2e.sealJson(value, ch)).toString('base64'));

    ws.send(JSON.stringify({ t: 'route', machine: 'mac-fake', ch }));
    sendPlain(e2e.hello());

    const helloEvent = {
      v: 1,
      seq: 1,
      ts: '2026-12-02T00:00:00.000Z',
      type: 'server.hello',
      session: null,
      data: { server_id: 'fake', name: 'fake', version: '0.0.1', protocol: 1, workspace: '/tmp' },
    };

    ws.on('message', (raw) => {
      let outer;
      try {
        outer = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (outer.t !== 'frame' || typeof outer.payload !== 'string') return;
      const buffer = Buffer.from(outer.payload, 'base64');
      if (!sealed) {
        const reply = e2e.control(buffer.toString('utf8'));
        if (!reply) return;
        sealed = true;
        sendPlain(reply);
        // §17: the service only starts talking once the handshake is proven.
        sendSealed(helloEvent);
        return;
      }
      const inner = e2e.openJson(buffer, ch);
      if (inner === null) return;
      frames.push(inner);
      if (inner.type === 'resume') {
        resumes.push({
          since: inner.since,
          latencyMs: Date.now() - (openedAt.get(ch) ?? Date.now()),
        });
        return;
      }
      if (inner.type !== 'rpc') return;
      const decision = behaviour(inner, { ws, connections });
      if (!decision) return;
      if (decision.close) {
        ws.close(1000, 'fake relay drop');
        return;
      }
      const reply = {
        type: 'rpc.result',
        id: inner.id,
        status: decision.status,
        body: decision.body,
      };
      if (decision.delayMs) setTimeout(() => sendSealed(reply), decision.delayMs);
      else sendSealed(reply);
    });
  });

  return new Promise((resolve) => {
    server.on('listening', () => {
      const { port } = server.address();
      resolve({
        url: `ws://127.0.0.1:${port}`,
        frames,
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

async function startFakeHttp() {
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://local');
    requests.push({ path: url.pathname, auth: req.headers.authorization });
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/health')
      return json(200, { ok: true, name: 'nini-service', version: '1' });
    if (req.headers.authorization !== 'Bearer phone-token') {
      return json(401, { code: 'unauthorized', message: 'bad token' });
    }
    if (url.pathname === '/api/sessions') {
      return json(200, {
        items: [
          {
            id: 'ses_phone',
            title: 'phone',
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
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => server.close(),
  };
}

/* ------------------------------------------------------------------- tests */

test('direct client sends the token and unwraps the session list', async () => {
  const http = await startFakeHttp();
  const client = NiniClient.direct({
    baseUrl: http.baseUrl,
    token: 'phone-token',
    clientKind: 'mobile',
  });
  try {
    const sessions = await client.listSessions(50);
    assert.equal(sessions[0].id, 'ses_phone');
    assert.ok(http.requests.some((item) => item.auth === 'Bearer phone-token'));
  } finally {
    client.close();
    http.close();
  }
});

test('relay business calls travel as RPC and approvals say by=mobile', async () => {
  let permissionBody = null;
  const relay = await startFakeRelay((frame) => {
    if (frame.path.startsWith('/api/sessions') && frame.path.endsWith('/snapshot')) {
      return {
        status: 200,
        body: {
          session: {
            id: 'ses_relay',
            title: 'relay',
            cwd: null,
            model: null,
            status: 'idle',
            created_at: '',
            updated_at: '',
          },
          messages: [],
          last_seq: 3,
        },
      };
    }
    if (frame.path.startsWith('/api/permissions/')) {
      permissionBody = frame.body;
      return { status: 200, body: { ok: true } };
    }
    return { status: 200, body: {} };
  });
  const client = relayClient(relay);
  try {
    const snapshot = await client.snapshot('ses_relay');
    assert.equal(snapshot.last_seq, 3);
    await client.resolvePermission('perm_1', 'allow');
    assert.deepEqual(permissionBody, { decision: 'allow', by: 'mobile' });
    assert.ok(relay.frames.some((frame) => frame.type === 'rpc'));
    // server.hello must never be mistaken for an RPC reply / event loop bug.
    assert.ok(relay.frames.every((frame) => frame.type !== 'server.hello'));
  } finally {
    client.close();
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
    assert.deepEqual([a.session.id, b.session.id, c.session.id], ['ses_a', 'ses_b', 'ses_c']);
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

test('relay resume handshake respects the 100ms window', async () => {
  const relay = await startFakeRelay(() => ({ status: 200, body: {} }));
  try {
    const first = relayClient(relay, { lastSeq: 0 });
    first.events(0, {});
    await sleep(180);
    assert.equal(relay.resumes.length, 0, 'first connect must not resume');
    first.close();
    await sleep(80);

    const second = relayClient(relay, { lastSeq: 42 });
    second.events(42, {});
    await sleep(180);
    assert.equal(relay.resumes.length, 1);
    assert.equal(relay.resumes[0].since, 42);
    assert.ok(relay.resumes[0].latencyMs < 100, `resume took ${relay.resumes[0].latencyMs}ms`);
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
