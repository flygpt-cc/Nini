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
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import WS from 'ws';

import { FakeE2EServer } from './fake-e2e.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sdkRoot = path.resolve(here, '..');
const repoRoot = path.resolve(sdkRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-sdk-test-'));
// The compiled output requires `@noble/*` from node_modules; a temp dir has no
// ancestor that has it, so link the workspace install in instead of copying.
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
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
    // TS >= 6 refuses to mix a discovered tsconfig.json with explicit files.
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
    ...sourceFiles,
  ],
  { stdio: 'inherit' },
);

const require = createRequire(import.meta.url);
const {
  NiniClient,
  NiniApiError,
  RPC_TIMEOUT_MS,
  RETRY_POLICY,
  isRetrySafe,
  isTimeoutLike,
  newRequestId,
  retryOnTimeout,
} = require(path.join(outDir, 'index.js'));
const { utf8ToBase64, base64ToUtf8 } = require(path.join(outDir, 'util.js'));
const { relayClientUrl, RelayTransport } = require(path.join(outDir, 'relay-transport.js'));
const { normalizePairingCode } = require(path.join(outDir, 'e2e.js'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (predicate, timeout = 4000, label = 'condition') => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
};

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
function startFakeRelay(behaviour, options = {}) {
  const code = options.code ?? '123456';
  const tokenToIssue = options.clientToken ?? null;
  const earlyBusiness = options.earlyBusiness === true;
  const server = new WS.Server({ port: 0, host: '127.0.0.1' });
  const sockets = new Set();
  const frames = [];
  const rawPayloads = [];
  const timeline = [];
  const resumes = [];
  const urls = [];
  /** §18: `pty.open` frames seen, plus a way to push service events back. */
  const ptyOpens = [];
  const senders = [];
  let connections = 0;
  const ptyOpen = options.ptyOpen;

  const helloEvent = {
    v: 1,
    seq: 1,
    ts: '2026-12-02T00:00:00.000Z',
    type: 'server.hello',
    session: null,
    data: { server_id: 'fake', name: 'fake', version: '0.0.1', protocol: 1, workspace: '/tmp' },
  };

  server.on('connection', (ws, req) => {
    connections += 1;
    const opened = Date.now();
    const url = new URL(String(req?.url ?? '/'), 'http://local');
    urls.push(url.toString());
    sockets.add(ws);
    timeline.push({ kind: 'open', at: opened });
    ws.on('close', () => sockets.delete(ws));
    const ch = 'ch_fake';
    const e2e = new FakeE2EServer(code);
    let handshakeDone = false;
    let helloDelivered = false;

    const sendRawPayload = (buffer, plaintext) => {
      const payload = Buffer.isBuffer(buffer) ? buffer.toString('base64') : utf8ToBase64(buffer);
      ws.send(JSON.stringify({ t: 'frame', ch, payload }));
      rawPayloads.push({ payload, plaintext });
    };
    const sendSealed = (message) => sendRawPayload(e2e.sealJson(message, ch), false);
    senders.push((message) => {
      if (!handshakeDone) return;
      sendSealed(message);
    });
    const deliverHello = () => {
      if (helloDelivered) return;
      helloDelivered = true;
      sendSealed(helloEvent);
    };

    const route = { t: 'route', machine: 'mac-fake', ch };
    if (tokenToIssue && connections === 1) route.client_token = tokenToIssue;
    ws.send(JSON.stringify(route));
    if (earlyBusiness) {
      // A business frame ahead of `e2e.hello` — the client must buffer it, not drop it.
      sendRawPayload(Buffer.from(JSON.stringify(helloEvent), 'utf8'), true);
      helloDelivered = true;
    }
    sendRawPayload(e2e.hello(), true);

    ws.on('message', (raw) => {
      let outer;
      try {
        outer = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (outer.t !== 'frame' || typeof outer.payload !== 'string') return;
      const buffer = Buffer.from(outer.payload, 'base64');
      rawPayloads.push({ payload: outer.payload, plaintext: false, from: 'client' });
      if (!handshakeDone) {
        const reply = e2e.control(buffer.toString('utf8'));
        if (reply) {
          sendRawPayload(reply, true);
          handshakeDone = true;
          deliverHello();
        }
        return;
      }
      const text = e2e.openText(buffer, ch);
      if (text === null) return;
      const inner = JSON.parse(text);
      frames.push(inner);
      timeline.push({ kind: 'frame', at: Date.now(), inner });
      if (inner.type === 'resume') {
        resumes.push({ since: inner.since, latencyMs: Date.now() - opened });
        return;
      }
      if (inner.type === 'pty.open') {
        // Contract §18: reply with the service-side `pty_id` (or a refusal).
        ptyOpens.push(inner);
        const decision = ptyOpen ? ptyOpen(inner) : null;
        if (decision?.error) {
          sendSealed({ type: 'error', id: inner.id, ...decision.error });
        } else {
          sendSealed({
            type: 'pty.opened',
            id: inner.id,
            pty_id: decision?.pty_id ?? `pty_fake_${ptyOpens.length}`,
          });
        }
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
        timeline,
        resumes,
        urls,
        rawPayloads,
        ptyOpens,
        /** Push a service event (e.g. `pty.data`) to every sealed channel. */
        emit(message) {
          for (const send of senders) send(message);
        },
        get connections() {
          return connections;
        },
        hangUp() {
          for (const ws of [...sockets]) {
            try {
              ws.close(1000, 'fake bridge drop');
            } catch {
              // ignore
            }
          }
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

const sessionRow = (id) => ({
  id,
  title: id,
  cwd: null,
  model: null,
  status: 'idle',
  created_at: '',
  updated_at: '',
});

async function startFakeHttp(options = {}) {
  const requests = [];
  const wsRequests = [];
  let sockets = new Set();

  const handle = (req, res, url, body) => {
    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    requests.push({
      method: req.method,
      path: url.pathname,
      query: url.search,
      auth: req.headers.authorization,
      body,
    });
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
    // Contract §32: POST pins, DELETE unpins; both answer `{ok, session}`.
    const pinMatch = /^\/api\/sessions\/([^/]+)\/pin$/.exec(url.pathname);
    if (pinMatch) {
      if (req.method !== 'POST' && req.method !== 'DELETE') return json(405, { code: 'method' });
      return json(200, {
        ok: true,
        session: {
          ...sessionRow(pinMatch[1]),
          pinned_at: req.method === 'POST' ? '2026-12-04T00:00:00.000Z' : null,
        },
      });
    }
    // Contract §35: PATCH renames, answering `{session}` like `GET /api/sessions/{id}`.
    const renameMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
    if (renameMatch && req.method === 'PATCH') {
      const parsed = body ? JSON.parse(body) : {};
      return json(200, { session: { ...sessionRow(renameMatch[1]), title: parsed.title } });
    }
    // `GET /api/uploads/{id}/preview` — JSON base64 preview for relay clients.
    const previewMatch = /^\/api\/uploads\/([^/]+)\/preview$/.exec(url.pathname);
    if (previewMatch) {
      if (req.method !== 'GET') return json(405, { code: 'method_not_allowed' });
      const kind = options.preview ?? 'ok';
      if (kind === 'missing') return json(404, { code: 'upload_not_found' });
      if (kind === 'unsupported') return json(404, { code: 'not_found', message: 'no route' });
      if (kind === 'not-preview') return json(200, { id: previewMatch[1], note: 'old daemon' });
      if (kind === 'forbidden') return json(403, { code: 'denied', message: 'guest denied' });
      return json(200, {
        id: previewMatch[1],
        mime: 'image/png',
        size: 8,
        sha256: 'a'.repeat(64),
        encoding: 'base64',
        content: 'iVBORw0KGgo=',
      });
    }
    if (url.pathname === '/api/sessions') {
      // Contract §27 paging: `before` resumes, `next_before` is null on the last page.
      // Contract §32 is additive: `sessionsPinned` lets a test model a degraded
      // service that omits the key, versus one that explicitly reports `[]`.
      const page = url.searchParams.get('before')
        ? { items: [sessionRow('ses_0')], has_more: false, next_before: null }
        : {
            items: [sessionRow('ses_1')],
            has_more: true,
            next_before: 'CURSOR1',
            limit: url.searchParams.get('limit'),
          };
      if ('sessionsPinned' in options) page.pinned = options.sessionsPinned;
      return json(200, page);
    }
    if (url.pathname === '/api/search') {
      // `GET /api/search?q=&limit=[&cursor=]`: `nothing` yields an empty page,
      // `searchExtras` models a newer daemon's additive fields.
      if (url.searchParams.get('q') === 'nothing') {
        return json(200, { items: [], hasMore: false, degraded: false });
      }
      const page = {
        items: [
          {
            sessionId: 'ses_1',
            messageId: 'msg_1',
            snippet: '…deploy the gateway…',
            score: 0.5,
          },
        ],
        hasMore: url.searchParams.get('cursor') ? false : true,
        degraded: false,
      };
      if (options.searchExtras) Object.assign(page, options.searchExtras);
      return json(200, page);
    }
    return json(404, { code: 'not_found', message: 'nope' });
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://local');
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
      handle(req, res, url, body);
    });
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

test('listSessions returns items + hasMore + opaque nextBefore (contract §27)', async () => {
  const http = await startFakeHttp();
  const client = NiniClient.direct({ baseUrl: http.baseUrl, token: 'secret' });
  try {
    const first = await client.listSessions({ limit: 30 });
    assert.equal(first.length, 1, 'the page is still the item array');
    assert.equal(first[0].id, 'ses_1');
    assert.equal(first.items, first, 'items aliases the array');
    assert.equal(first.hasMore, true);
    assert.equal(first.nextBefore, 'CURSOR1');
    const firstQuery = http.requests.filter((r) => r.path === '/api/sessions').at(-1).query;
    assert.match(firstQuery, /limit=30/);
    assert.doesNotMatch(firstQuery, /before=/);

    const second = await client.listSessions({ limit: 30, before: first.nextBefore });
    assert.equal(second.hasMore, false);
    assert.equal(second.nextBefore, null);
    assert.deepEqual([...second], second.items);
    const secondQuery = http.requests.filter((r) => r.path === '/api/sessions').at(-1).query;
    assert.match(secondQuery, /before=CURSOR1/);

    // Pre-cursor positional callers keep working: (limit, before, requestOptions).
    await client.listSessions(7, 'CURSOR1');
    const positional = http.requests.filter((r) => r.path === '/api/sessions').at(-1).query;
    assert.match(positional, /limit=7/);
    assert.match(positional, /before=CURSOR1/);
    // …and the array still serialises as the plain array it always was.
    assert.equal(JSON.stringify(first), JSON.stringify([first[0]]));
  } finally {
    client.close();
    http.close();
  }
});

test('a page without a pinned key reports undefined, an explicit [] stays [] (§32 additive)', async () => {
  // A service whose pin lookup failed omits `pinned`; absence is "unknown", so
  // the client must not turn it into an empty block (that is what made a stale
  // page clear the console's pin list).
  const missing = await startFakeHttp();
  const missingClient = NiniClient.direct({ baseUrl: missing.baseUrl, token: 'secret' });
  try {
    const page = await missingClient.listSessions({ limit: 30 });
    assert.equal('pinned' in page, false, 'the key stays absent');
    assert.equal(page.pinned, undefined);
    assert.deepEqual([...page], page.items, 'the array part is unchanged');
  } finally {
    missingClient.close();
    missing.close();
  }

  // An explicit empty block is real information and is preserved verbatim.
  const empty = await startFakeHttp({ sessionsPinned: [] });
  const emptyClient = NiniClient.direct({ baseUrl: empty.baseUrl, token: 'secret' });
  try {
    const page = await emptyClient.listSessions({ limit: 30 });
    assert.equal('pinned' in page, true);
    assert.deepEqual(page.pinned, []);
  } finally {
    emptyClient.close();
    empty.close();
  }
});

test('search sends q/limit and returns the contract shape (GET /api/search)', async () => {
  const http = await startFakeHttp();
  const client = NiniClient.direct({ baseUrl: http.baseUrl, token: 'secret' });
  try {
    const result = await client.search('  deploy gateway  ', { limit: 25 });
    assert.equal(result.items.length, 1);
    const hit = result.items[0];
    assert.deepEqual(
      { sessionId: hit.sessionId, messageId: hit.messageId, score: hit.score },
      { sessionId: 'ses_1', messageId: 'msg_1', score: 0.5 },
    );
    assert.equal(typeof hit.snippet, 'string');
    assert.equal(result.hasMore, true);
    assert.equal(result.degraded, false);
    // Optional fields stay *absent* — a daemon that predates cursors answered.
    assert.equal('cursor' in result, false);
    assert.equal('restarted' in result, false);
    assert.equal('degradedReason' in result, false);

    const query = http.requests.filter((r) => r.path === '/api/search').at(-1).query;
    assert.match(query, /q=deploy\+gateway/, 'the keyword is trimmed before it goes out');
    assert.match(query, /limit=25/);
    assert.doesNotMatch(query, /cursor=/, 'no cursor is invented for the first page');

    // An empty page is a successful answer with an empty item array.
    const empty = await client.search('nothing');
    assert.deepEqual(empty.items, []);
    assert.equal(empty.hasMore, false);
    const emptyQuery = http.requests.filter((r) => r.path === '/api/search').at(-1).query;
    assert.doesNotMatch(emptyQuery, /limit=/, 'limit is omitted, the service picks its default');
  } finally {
    client.close();
    http.close();
  }
});

test('search passes cursor through and keeps the additive fields it is given (v-next)', async () => {
  // The newer daemon: `cursor` / `restarted` / `restartReason` / `degradedReason`
  // on the wire.
  const http = await startFakeHttp({
    searchExtras: {
      cursor: 'CURSOR2',
      restarted: true,
      restartReason: 'cursor_unreadable',
      degradedReason: 'like-scan',
    },
  });
  const client = NiniClient.direct({ baseUrl: http.baseUrl, token: 'secret' });
  try {
    const first = await client.search('deploy', { limit: 1 });
    assert.equal(first.cursor, 'CURSOR2');
    assert.equal(first.restarted, true);
    assert.equal(first.restartReason, 'cursor_unreadable');
    assert.equal(first.degradedReason, 'like-scan');

    const second = await client.search('deploy', { limit: 1, cursor: first.cursor });
    assert.equal(second.hasMore, false, 'the last page says so');
    const query = http.requests.filter((r) => r.path === '/api/search').at(-1).query;
    assert.match(query, /cursor=CURSOR2/, 'the opaque cursor is sent back verbatim');

    // An explicit `cursor: null` is the last page, and the key stays present so
    // a caller can tell "cannot page" from "nothing more to page".
    const last = await startFakeHttp({ searchExtras: { cursor: null } });
    const lastClient = NiniClient.direct({ baseUrl: last.baseUrl, token: 'secret' });
    try {
      const page = await lastClient.search('deploy');
      assert.equal('cursor' in page, true);
      assert.equal(page.cursor, null);
    } finally {
      lastClient.close();
      last.close();
    }

    // A degraded answer is a successful answer, not an error.
    const degraded = await startFakeHttp({ searchExtras: { degraded: true } });
    const degradedClient = NiniClient.direct({ baseUrl: degraded.baseUrl, token: 'secret' });
    try {
      const page = await degradedClient.search('deploy');
      assert.equal(page.degraded, true);
      assert.equal(page.items.length, 1);
    } finally {
      degradedClient.close();
      degraded.close();
    }
  } finally {
    client.close();
    http.close();
  }
});

test('search refuses an empty keyword before any request is sent', async () => {
  const http = await startFakeHttp();
  const client = NiniClient.direct({ baseUrl: http.baseUrl, token: 'secret' });
  try {
    for (const q of ['', '   ']) {
      await assert.rejects(client.search(q), (error) => {
        assert.ok(error instanceof NiniApiError);
        assert.equal(error.code, 'invalid_query');
        return true;
      });
    }
    assert.equal(
      http.requests.filter((r) => r.path === '/api/search').length,
      0,
      'the route would answer 400 invalid_query; the SDK does not spend a round trip',
    );
  } finally {
    client.close();
    http.close();
  }
});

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

test('updateSession PATCHes only the title and setPin toggles POST/DELETE (§35/§32)', async () => {
  const http = await startFakeHttp();
  const client = NiniClient.direct({ baseUrl: http.baseUrl, token: 'secret' });
  try {
    const renamed = await client.updateSession('ses_1', { title: '新名字' });
    assert.equal(renamed.id, 'ses_1');
    assert.equal(renamed.title, '新名字');
    const patch = http.requests.filter((r) => r.method === 'PATCH').at(-1);
    assert.equal(patch.path, '/api/sessions/ses_1');
    assert.deepEqual(JSON.parse(patch.body), { title: '新名字' });

    const pinned = await client.setPin('ses_1', true);
    assert.equal(pinned.pinned_at, '2026-12-04T00:00:00.000Z');
    const pinRequest = http.requests.filter((r) => r.path === '/api/sessions/ses_1/pin').at(-1);
    assert.equal(pinRequest.method, 'POST');

    const unpinned = await client.setPin('ses_1', false);
    assert.equal(unpinned.pinned_at, null);
    const unpinRequest = http.requests.filter((r) => r.path === '/api/sessions/ses_1/pin').at(-1);
    assert.equal(unpinRequest.method, 'DELETE');
  } finally {
    client.close();
    http.close();
  }
});

test('relay forwards PATCH / pin verbs verbatim, it does not unwrap them (§35/§15)', async () => {
  const relay = await startFakeRelay((frame) => ({
    status: 200,
    body: frame.path.endsWith('/pin')
      ? { ok: true, session: { ...sessionRow('ses_r'), pinned_at: 'p' } }
      : { session: { ...sessionRow('ses_r'), title: 'renamed' } },
  }));
  const client = relayClient(relay);
  try {
    const renamed = await client.updateSession('ses_r', { title: 'renamed' });
    assert.equal(renamed.title, 'renamed');
    const patch = relay.frames.filter((f) => f.type === 'rpc').at(-1);
    // Contract §15 speaks the REST verb over the bridge; the service dispatches
    // it into its own ASGI app, which is what makes PATCH work behind a relay.
    assert.equal(patch.method, 'PATCH');
    assert.equal(patch.path, '/api/sessions/ses_r');
    assert.deepEqual(patch.body, { title: 'renamed' });

    await client.setPin('ses_r', true);
    const pin = relay.frames.filter((f) => f.type === 'rpc').at(-1);
    assert.equal(pin.method, 'POST');
    assert.equal(pin.path, '/api/sessions/ses_r/pin');
  } finally {
    client.close();
    relay.close();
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
      'search',
      'createSession',
      'getSession',
      'updateSession',
      'setPin',
      'deleteSession',
      'listMessages',
      'snapshot',
      'prompt',
      'abort',
      'resolvePermission',
      'fileTree',
      'fileContent',
      'fileLinkPreview',
      'fileLinkMedia',
      'uploadPreview',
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

/* --------------------------------------------- relay close codes (reconnect) */

/**
 * A fake `WebSocket` that never touches the network. Tests drive `open` /
 * `message` / `close` by hand, so a close *code* can be replayed exactly and the
 * scheduled backoff inspected with node:test's mock timers.
 */
function fakeWebSocketClass() {
  const instances = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0; // CONNECTING
      this.sent = [];
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      this._closeDelivered = false;
      instances.push(this);
    }
    send(data) {
      this.sent.push(data);
    }
    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      // A real socket fires `close` asynchronously; the transport nulls its own
      // reference first, so a `close()` it initiates is correctly ignored.
      queueMicrotask(() => {
        if (this._closeDelivered) return;
        this._closeDelivered = true;
        this.onclose?.({ code, reason, wasClean: code === 1000 });
      });
    }
    fireOpen() {
      this.readyState = 1;
      this.onopen?.({});
    }
    fireClose(code, reason = '') {
      if (this._closeDelivered) return;
      this.readyState = 3;
      this._closeDelivered = true;
      this.onclose?.({ code, reason, wasClean: code === 1000 });
    }
    fireMessage(obj) {
      this.onmessage?.({ data: typeof obj === 'string' ? obj : JSON.stringify(obj) });
    }
    fireError(event = {}) {
      this.onerror?.(event);
    }
  }
  return { FakeWebSocket, instances };
}

/** Build a `RelayTransport` wired to the fake socket and capture its callbacks. */
function relayHarness(options = {}) {
  const { FakeWebSocket, instances } = fakeWebSocketClass();
  const statuses = [];
  const fatals = [];
  const errors = [];
  const transport = new RelayTransport({
    relayUrl: 'ws://127.0.0.1:1',
    code: '123456',
    WebSocket: FakeWebSocket,
    ...options,
  });
  transport.events(0, {
    onStatus: (status, detail) => statuses.push({ status, detail }),
    onFatal: (message) => fatals.push(message),
    onError: (error) => errors.push(error),
  });
  return { transport, instances, statuses, fatals, errors };
}

test('4403 schedules a reconnect instead of failing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances, statuses, fatals } = relayHarness();
  // A daemon restart closes the bridge with "machine offline"; that heals.
  instances[0].fireClose(4403, 'machine offline');
  assert.equal(fatals.length, 0, 'onFatal must not fire for 4403');
  assert.ok(
    statuses.some((entry) => entry.status === 'reconnecting'),
    'the UI is told it is reconnecting',
  );
  assert.equal(instances.length, 1, 'no immediate redial — it waits out the backoff');
  t.mock.timers.tick(1000); // first backoff: 1s
  assert.equal(instances.length, 2, 'a new socket is dialled after the first backoff');
  transport.close();
});

for (const code of [4409, 4411]) {
  test(`${code} also reconnects instead of failing`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { transport, instances, statuses, fatals } = relayHarness();
    instances[0].fireClose(code, 'machine gone');
    assert.equal(fatals.length, 0, `${code} must not be fatal`);
    assert.ok(statuses.some((entry) => entry.status === 'reconnecting'));
    t.mock.timers.tick(1000);
    assert.equal(instances.length, 2, `${code} redialled`);
    transport.close();
  });
}

test('4429 backs off and retries (not fatal)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances, statuses, fatals } = relayHarness();
  instances[0].fireClose(4429, 'rate limited');
  assert.equal(fatals.length, 0, 'rate limiting is retried, not fatal');
  assert.ok(statuses.some((entry) => entry.status === 'reconnecting'));
  t.mock.timers.tick(1000);
  assert.equal(instances.length, 2, 'retried after the backoff');
  transport.close();
});

test('4404 is fatal (bad pairing code) and never reconnects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances, statuses, fatals } = relayHarness();
  instances[0].fireClose(4404, 'invalid code');
  assert.equal(fatals.length, 1, 'onFatal fires exactly once');
  assert.match(fatals[0], /4404/);
  assert.ok(statuses.some((entry) => entry.status === 'error'));
  t.mock.timers.tick(120_000);
  assert.equal(instances.length, 1, 'a fatal close never schedules a reconnect');
  transport.close();
});

test('4405 is fatal (revoked reconnect token) and never reconnects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let tokenCleared = 0;
  // Before this fix 4405 was missing from the fatal set: the client retried a
  // dead token forever. Now it is fatal *and* asks the app to drop the token.
  const { transport, instances, statuses, fatals } = relayHarness({
    onInvalidToken: () => {
      tokenCleared += 1;
    },
  });
  instances[0].fireClose(4405, 'invalid token');
  assert.equal(fatals.length, 1, 'a dead token is fatal');
  assert.match(fatals[0], /4405|配对凭据/);
  assert.equal(tokenCleared, 1, 'the app is told to drop the dead token');
  assert.ok(statuses.some((entry) => entry.status === 'error'));
  t.mock.timers.tick(120_000);
  assert.equal(instances.length, 1, 'no reconnect with a revoked token');
  transport.close();
});

test("the relay's machine_offline error frame (then 4403 close) reconnects", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances, statuses, fatals } = relayHarness();
  // The real relay sends this error frame *then* closes 4403 — the frame alone
  // used to call fail() and freeze the client. It must not anymore.
  instances[0].fireMessage({
    t: 'error',
    code: 'machine_offline',
    message: 'machine is not connected',
  });
  assert.equal(fatals.length, 0, 'a machine_offline error frame is not fatal');
  instances[0].fireClose(4403, 'machine offline');
  assert.ok(statuses.some((entry) => entry.status === 'reconnecting'));
  t.mock.timers.tick(1000);
  assert.equal(instances.length, 2, 'the client redials after the restart');
  transport.close();
});

test('a restart-shaped sequence (two 4403s then a route) recovers and resets attempt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances, statuses } = relayHarness({ e2e: 'off' });
  // Restart #1: the daemon goes away…
  instances[0].fireClose(4403, 'machine restart');
  t.mock.timers.tick(1000);
  assert.equal(instances.length, 2);
  // …and comes back but drops us again before routing completes.
  instances[1].fireClose(4403, 'machine restart');
  t.mock.timers.tick(2000); // attempt is now 1 → 2s backoff
  assert.equal(instances.length, 3);
  // Third try sticks: route arrives, the bridge is up.
  instances[2].fireOpen();
  instances[2].fireMessage({ t: 'route', machine: 'mac-1', ch: 'ch_1' });
  assert.equal(transport.attempt, 0, 'a successful route resets the backoff counter');
  assert.equal(statuses.at(-1).status, 'connected');
  transport.close();
});

test('the offline backoff is capped at 30s even when a larger max is configured', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  // Record the delay `scheduleReconnect` asks for, then hand off to the mock.
  const delays = [];
  const mockSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    return mockSetTimeout(fn, ms, ...args);
  };
  try {
    // The caller allowed a slow 120s reconnect elsewhere; 4403 must still cap at 30s.
    const { transport, instances } = relayHarness({ maxReconnectDelayMs: 120_000 });
    // T1416: `connect()` also arms a connect budget via setTimeout; record only
    // the single timer armed inside `fireClose()` → `scheduleReconnect`.
    const backoff = [];
    for (let i = 0; i < 7; i += 1) {
      const before = delays.length;
      instances.at(-1).fireClose(4403, 'machine offline');
      assert.equal(delays.length - before, 1, 'a close schedules exactly one reconnect timer');
      backoff.push(delays.at(-1));
      t.mock.timers.tick(delays.at(-1));
    }
    assert.equal(backoff.length, 7);
    assert.ok(
      backoff.every((ms) => ms <= 30_000),
      `every offline delay must be ≤ 30000ms, got [${backoff.join(', ')}]`,
    );
    assert.equal(Math.max(...backoff), 30_000, 'the 120s max is clamped to the 30s offline cap');
    transport.close();
  } finally {
    globalThis.setTimeout = mockSetTimeout;
  }
});

test('a normal abnormal close (1006) still reconnects (regression)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances, statuses, fatals } = relayHarness();
  instances[0].fireClose(1006, 'abnormal closure');
  assert.equal(fatals.length, 0);
  assert.ok(statuses.some((entry) => entry.status === 'reconnecting'));
  t.mock.timers.tick(1000);
  assert.equal(instances.length, 2, 'a plain dropped link still reconnects');
  transport.close();
});

/* ------------------------------------------- T1416: stalled connect / route */

// On a mobile network switch / TUN / weak link the WebSocket can sit in
// CONNECTING forever (no `close` ever fires), or open without the relay's
// `route` frame. Before the connect budget the transport never retried, so the
// phone showed "重连中" with zero new `channel.opened` on the relay.

test('a socket stuck in CONNECTING is closed and retried after readyTimeoutMs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances, statuses, fatals } = relayHarness(); // default 20s budget
  assert.equal(instances.length, 1);
  assert.equal(instances[0].readyState, 0, 'CONNECTING');
  t.mock.timers.tick(19_999);
  assert.equal(instances[0].readyState, 0, 'not killed inside the budget');
  assert.equal(instances.length, 1);
  t.mock.timers.tick(1);
  assert.equal(instances[0].readyState, 3, 'the stuck socket is closed at the budget');
  assert.equal(fatals.length, 0, 'a weak-network stall is never fatal');
  const reconnect = statuses.find((entry) => entry.status === 'reconnecting');
  assert.ok(reconnect, 'the UI is told it is reconnecting');
  assert.match(reconnect.detail ?? '', /超时/);
  assert.match(reconnect.detail ?? '', /20s/);
  assert.match(reconnect.detail ?? '', /未收到路由/);
  assert.equal(instances.length, 1, 'backoff first — no immediate redial');
  // Let the fake socket's queued async `close` microtask run: it must be ignored
  // (the transport already nulled its socket), so only ONE reconnect is queued.
  await Promise.resolve();
  t.mock.timers.tick(1000); // first backoff: 1s
  assert.equal(instances.length, 2, 'a second socket is dialled after the first backoff');
  transport.close();
});

test('a socket that opens but never receives a route is closed and retried', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances, statuses, fatals } = relayHarness({ readyTimeoutMs: 100 });
  instances[0].fireOpen();
  assert.equal(instances[0].readyState, 1);
  t.mock.timers.tick(100);
  assert.equal(instances[0].readyState, 3, 'the OPEN-but-unrouted socket is closed');
  assert.equal(fatals.length, 0);
  const reconnect = statuses.find((entry) => entry.status === 'reconnecting');
  assert.ok(reconnect);
  assert.match(reconnect.detail ?? '', /未收到路由/);
  await Promise.resolve();
  t.mock.timers.tick(1000);
  assert.equal(instances.length, 2, 'retried after the backoff');
  transport.close();
});

test('a routed connection is not killed by the connect timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances, statuses, fatals } = relayHarness({
    e2e: 'off',
    readyTimeoutMs: 100,
  });
  instances[0].fireOpen();
  instances[0].fireMessage({ t: 'route', machine: 'mac-1', ch: 'ch_1' });
  assert.equal(statuses.at(-1).status, 'connected');
  t.mock.timers.tick(1000); // 10x the connect budget
  assert.equal(instances.length, 1, 'no extra connection for a healthy bridge');
  assert.equal(instances[0].readyState, 1, 'the routed socket stays open');
  assert.equal(fatals.length, 0);
  assert.equal(statuses.at(-1).status, 'connected', 'status never flips to reconnecting');
  transport.close();
});

test('a routed E2E connection is not killed by the connect timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances, fatals } = relayHarness({ readyTimeoutMs: 100 });
  instances[0].fireOpen();
  // Route in, handshake still pending: the connect budget must be disarmed (the
  // separate e2eTimer owns the handshake budget from here).
  instances[0].fireMessage({ t: 'route', machine: 'mac-1', ch: 'ch_1' });
  t.mock.timers.tick(1000);
  assert.equal(instances.length, 1, 'no reconnect while the handshake is pending');
  assert.equal(instances[0].readyState, 1);
  assert.equal(fatals.length, 0);
  transport.close();
});

test('close() clears the connect timeout (no stray reconnect)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances } = relayHarness({ e2e: 'off', readyTimeoutMs: 100 });
  transport.close();
  await Promise.resolve();
  t.mock.timers.tick(60_000);
  assert.equal(instances.length, 1, 'close() must not leave a timer that redials');
});

test('suspend() clears the connect timeout (no stray reconnect)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances } = relayHarness({ e2e: 'off', readyTimeoutMs: 100 });
  transport.suspend();
  await Promise.resolve();
  t.mock.timers.tick(60_000);
  assert.equal(instances.length, 1, 'suspend() must not leave a timer that redials');
  transport.close();
});

test('a peer channel-close frame reconnects even if onclose never fires', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances, statuses, fatals } = relayHarness({ e2e: 'off' });
  instances[0].fireOpen();
  instances[0].fireMessage({ t: 'route', machine: 'mac-1', ch: 'ch_1' });
  assert.equal(statuses.at(-1).status, 'connected');
  instances[0].fireMessage({ t: 'close' });
  assert.equal(instances[0].readyState, 3, 'the bridge socket is closed');
  assert.equal(fatals.length, 0);
  assert.ok(
    statuses.some(
      (entry) => entry.status === 'reconnecting' && /通道已被对端关闭/.test(entry.detail ?? ''),
    ),
  );
  await Promise.resolve();
  t.mock.timers.tick(1000);
  assert.equal(instances.length, 2, 'a new socket is dialled after the channel close');
  transport.close();
});

test('onerror on a stuck socket nudges it closed so the reconnect runs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { transport, instances, statuses, fatals } = relayHarness({ e2e: 'off' });
  instances[0].fireError({ type: 'error' });
  assert.equal(instances[0].readyState, 3, 'the errored socket is closed');
  await Promise.resolve(); // fake close() delivers onclose asynchronously
  assert.equal(fatals.length, 0);
  assert.ok(statuses.some((entry) => entry.status === 'reconnecting'));
  t.mock.timers.tick(1000);
  assert.equal(instances.length, 2, 'a new socket is dialled');
  transport.close();
});

/* ------------------------------------------------------------- §17 E2E tests */

/**
 * A minimal relay+service that runs the real handshake and then delegates every
 * decrypted business frame to `handlers.frame(inner, ctx)`. `handlers.ready` runs
 * once the client is sealed (so it can push events / corrupt proofs / etc).
 */
async function startSealedRelay(handlers = {}, options = {}) {
  const code = options.code ?? '123456';
  const server = new WS.Server({ port: 0, host: '127.0.0.1' });
  const sockets = new Set();
  const received = [];
  let connections = 0;

  server.on('connection', (ws, req) => {
    connections += 1;
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    const ch = 'ch_fake';
    const e2e = new FakeE2EServer(code);
    const url = new URL(String(req?.url ?? '/'), 'http://local');
    const send = (payload) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(JSON.stringify({ t: 'frame', ch, payload }));
    };
    const sendPlain = (text) => send(Buffer.from(text, 'utf8').toString('base64'));
    const sendSealed = (value) => send(Buffer.from(e2e.sealJson(value, ch)).toString('base64'));

    ws.send(JSON.stringify({ t: 'route', machine: 'mac-fake', ch }));
    if (options.hello !== false) sendPlain(e2e.hello());
    if (options.routeOnly) return;

    let sealed = false;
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
        if (options.corruptOk === true) {
          const tampered = JSON.parse(reply);
          tampered.proof = Buffer.alloc(32, 7).toString('base64');
          sendPlain(JSON.stringify(tampered));
        } else if (options.okDelayMs) {
          setTimeout(() => sendPlain(reply), options.okDelayMs);
        } else {
          sendPlain(reply);
        }
        handlers.ready?.({
          ch,
          e2e,
          sendSealed,
          sendPlain,
          send,
          sendRaw: (buffer) => send(Buffer.from(buffer).toString('base64')),
        });
        return;
      }
      const inner = e2e.openJson(buffer, ch);
      if (inner === null) {
        received.push({ undecryptable: buffer.toString('hex') });
        return;
      }
      received.push(inner);
      handlers.frame?.(inner, { ch, e2e, sendSealed, sendPlain, send, url });
    });
  });

  await new Promise((resolve) => server.on('listening', resolve));
  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    received,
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
  };
}

test('§17: the bridge is sealed — no business frame leaves as plaintext', async () => {
  const relay = await startFakeRelay(() => ({ status: 200, body: { items: [] } }));
  const client = relayClient(relay);
  try {
    await client.listSessions();
    const mine = relay.rawPayloads.filter((entry) => entry.from === 'client');
    const texts = mine.map((entry) => Buffer.from(entry.payload, 'base64'));
    assert.deepEqual(
      texts.slice(0, 2).map((buffer) => JSON.parse(buffer.toString('utf8')).t),
      ['e2e.init', 'e2e.ready'],
      'only the handshake is plaintext',
    );
    for (const buffer of texts.slice(2)) {
      const text = buffer.toString('utf8');
      assert.equal(text.includes('"type":"rpc"'), false, 'rpc must be sealed');
      assert.equal(text.includes('/api/sessions'), false, 'path must be sealed');
      assert.throws(() => JSON.parse(text), 'ciphertext must not parse as JSON');
    }
    // …and what comes back is sealed too (the fake relay flags it).
    assert.ok(
      relay.rawPayloads.some((entry) => entry.from !== 'client' && entry.plaintext === false),
      'the service-side payloads on the wire are ciphertext',
    );
  } finally {
    client.close();
    relay.close();
  }
});

test('§17: a tampered service frame is fatal and never downgrades', async () => {
  const server = new WS.Server({ port: 0, host: '127.0.0.1' });
  let connections = 0;
  server.on('connection', (ws) => {
    connections += 1;
    const ch = 'ch_fake';
    const e2e = new FakeE2EServer('123456');
    const send = (payload) => ws.send(JSON.stringify({ t: 'frame', ch, payload }));
    ws.send(JSON.stringify({ t: 'route', machine: 'mac-fake', ch }));
    send(Buffer.from(e2e.hello(), 'utf8').toString('base64'));
    let sealed = false;
    ws.on('message', (raw) => {
      const outer = JSON.parse(String(raw));
      if (outer.t !== 'frame') return;
      const buffer = Buffer.from(outer.payload, 'base64');
      if (sealed) return;
      const reply = e2e.control(buffer.toString('utf8'));
      if (!reply) return;
      sealed = true;
      send(Buffer.from(reply, 'utf8').toString('base64'));
      const good = e2e.sealJson(
        {
          v: 1,
          seq: 1,
          ts: '',
          type: 'server.hello',
          session: null,
          data: { server_id: 'evil', name: 'evil', version: '1', protocol: 1, workspace: '/' },
        },
        ch,
      );
      good[16] ^= 0x01; // flip one ciphertext byte
      send(Buffer.from(good).toString('base64'));
    });
  });
  await new Promise((resolve) => server.on('listening', resolve));
  const fatal = [];
  const client = NiniClient.relay({
    relayUrl: `ws://127.0.0.1:${server.address().port}`,
    code: '123456',
    clientKind: 'web',
  });
  const pump = (async () => {
    // Drain until the fatal closes the queue.
    for await (const event of client.events(0, {
      onFatal: (message) => fatal.push(message),
    })) {
      void event;
    }
  })();
  try {
    await pump;
    assert.equal(fatal.length, 1, 'one fatal');
    assert.match(fatal[0], /解密失败|E2E/);
    await sleep(1200);
    assert.equal(connections, 1, 'a failed E2E must not reconnect');
  } finally {
    client.close();
    server.close();
  }
});

test('§17: a wrong server proof is fatal instead of accepted', async () => {
  const relay = await startSealedRelay({}, { corruptOk: true });
  const fatal = [];
  const client = NiniClient.relay({ relayUrl: relay.url, code: '123456', clientKind: 'web' });
  try {
    await client.events(0, { onFatal: (message) => fatal.push(message) }).next?.();
  } catch {
    // ignore — the fatal callback is what we assert on
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && fatal.length === 0) await sleep(50);
  try {
    assert.equal(fatal.length, 1);
    assert.match(fatal[0], /握手证明|E2E/);
    await sleep(1200);
    assert.equal(relay.connections, 1);
  } finally {
    client.close();
    relay.close();
  }
});

test('§17: a service that never sends e2e.hello times out instead of going plaintext', async () => {
  const relay = await startSealedRelay({}, { routeOnly: true });
  const client = NiniClient.relay({
    relayUrl: relay.url,
    code: '123456',
    clientKind: 'web',
    e2eTimeoutMs: 150,
    readyTimeoutMs: 5000,
  });
  try {
    await assert.rejects(
      () => client.listSessions(),
      (error) => {
        assert.ok(['relay_fatal', 'e2e_timeout', 'e2e_failed'].includes(error.code), error.code);
        assert.match(error.message, /握手|E2E/);
        return true;
      },
    );
    await sleep(400);
    assert.equal(relay.connections, 1, 'timeouts are fatal, not retried');
  } finally {
    client.close();
    relay.close();
  }
});

test('§17: frames that arrive before the handshake are buffered, not dropped', async () => {
  const relay = await startFakeRelay(() => ({ status: 200, body: { items: [] } }), {
    earlyBusiness: true,
  });
  const client = relayClient(relay);
  const hellos = [];
  const fatals = [];
  try {
    const iterable = client.events(0, {
      onHello: (hello) => hellos.push(hello),
      onFatal: (message) => fatals.push(message),
    });
    const pump = (async () => {
      for await (const event of iterable) {
        if (event.type === 'server.hello') break;
      }
    })();
    await pump;
    assert.equal(
      hellos.length,
      1,
      `the early server.hello survived the handshake (fatals: ${JSON.stringify(fatals)})`,
    );
    assert.equal(hellos[0].server_id, 'fake');
  } finally {
    client.close();
    relay.close();
  }
});

test('§17: a request issued after `route` but before `e2e.ok` waits for the key', async () => {
  const relay = await startSealedRelay(
    {
      frame: (inner, { sendSealed }) => {
        if (inner.type !== 'rpc') return;
        sendSealed({ type: 'rpc.result', id: inner.id, status: 200, body: { items: [] } });
      },
    },
    { okDelayMs: 250 },
  );
  const client = NiniClient.relay({ relayUrl: relay.url, code: '123456', clientKind: 'web' });
  try {
    // Route + hello are already in, the handshake is still 250ms away.
    await sleep(60);
    const started = Date.now();
    const sessions = await client.listSessions();
    assert.deepEqual(sessions, []);
    const waited = Date.now() - started;
    assert.ok(waited < 5000, `waited ${waited}ms — must not stall on a second route`);
  } finally {
    client.close();
    relay.close();
  }
});

test('§22: the relay client_token is captured and used for the next reconnect', async () => {
  const relay = await startFakeRelay(() => ({ status: 200, body: { items: [] } }), {
    clientToken: 'tok_abc123',
  });
  const tokens = [];
  const client = relayClient(relay, { onClientToken: (token) => tokens.push(token) });
  try {
    await client.listSessions();
    assert.deepEqual(tokens, ['tok_abc123']);
    const first = new URL(relay.urls[0]);
    assert.ok(first.searchParams.get('h'), 'the first connect uses the code hash');
    relay.hangUp();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && relay.urls.length < 2) await sleep(50);
    assert.ok(relay.urls.length >= 2, 'the client reconnected');
    const second = new URL(relay.urls[relay.urls.length - 1]);
    assert.equal(second.searchParams.get('ct'), 'tok_abc123');
    assert.equal(second.searchParams.get('h'), null, 'no pairing code on a token reconnect');
    await client.listSessions();
  } finally {
    client.close();
    relay.close();
  }
});

test('§16/§22: codes are canonicalised before hashing', async () => {
  const canonical = 'ABCDEFGHJK';
  const hashed = relayClientUrl('wss://relay.example', 'abcde-fghjk');
  const expected = createHash('sha256').update(canonical, 'utf8').digest('base64url');
  assert.equal(new URL(hashed).searchParams.get('h'), expected);
  assert.equal(relayClientUrl('wss://relay.example', 'ABCDE FGHJK'), hashed);
  assert.equal(relayClientUrl('wss://relay.example', 'ABCDEFGHJK'), hashed);
  // Crockford confusions fold: I/L -> 1, O -> 0.
  assert.equal(normalizePairingCode('il0o-abcde'), '1100ABCDE');
  assert.equal(
    relayClientUrl('wss://relay.example', 'IL0O-ABCDE'),
    relayClientUrl('wss://relay.example', '1100ABCDE'),
  );
  // v1.2 six-digit codes stay valid.
  const legacy = relayClientUrl('wss://relay.example', '123456');
  assert.equal(
    new URL(legacy).searchParams.get('h'),
    createHash('sha256').update('123456', 'utf8').digest('base64url'),
  );
  // A token always wins over a code.
  const tokenised = relayClientUrl('wss://relay.example', 'ABCDEFGHJK', 'tok_x');
  assert.equal(new URL(tokenised).searchParams.get('ct'), 'tok_x');
  assert.equal(new URL(tokenised).searchParams.get('h'), null);
});

test('T1333: relayClientUrl normalizes agent/client URLs to the client path', () => {
  const expectedCode = relayClientUrl('wss://relay.example', 'ABCDEFGHJK');
  for (const input of [
    'wss://relay.example',
    'wss://relay.example/',
    'wss://relay.example/v1/client',
    'wss://relay.example/v1/client/',
    'wss://relay.example/v1/agent',
    'wss://relay.example/v1/agent/',
    'https://relay.example/v1/agent',
    'wss://relay.example/v1/agent?machine=x#frag',
  ]) {
    assert.equal(relayClientUrl(input, 'ABCDEFGHJK'), expectedCode, input);
  }
  // A path prefix in front of /v1/agent is kept on the client URL.
  const prefixed = relayClientUrl('wss://relay.example/prefix/v1/agent', 'ABCDEFGHJK');
  assert.equal(new URL(prefixed).pathname, '/prefix/v1/client');
  assert.equal(
    new URL(prefixed).searchParams.get('h'),
    new URL(expectedCode).searchParams.get('h'),
  );
  assert.equal(relayClientUrl('wss://relay.example/prefix/v1/agent/', 'ABCDEFGHJK'), prefixed);
  assert.equal(relayClientUrl('wss://relay.example/prefix/v1/client', 'ABCDEFGHJK'), prefixed);
  // The reconnect-token form takes the same normalization and drops `h`.
  const prefixedToken = relayClientUrl(
    'wss://relay.example/prefix/v1/agent',
    'ABCDEFGHJK',
    'tok_x',
  );
  assert.equal(new URL(prefixedToken).pathname, '/prefix/v1/client');
  assert.equal(new URL(prefixedToken).searchParams.get('ct'), 'tok_x');
  assert.equal(new URL(prefixedToken).searchParams.get('h'), null);
  assert.equal(
    relayClientUrl('wss://relay.example/v1/agent', undefined, 'tok_x'),
    relayClientUrl('wss://relay.example', 'ABCDEFGHJK', 'tok_x'),
  );
  // Only the exact /v1/agent or /v1/client suffix is stripped.
  assert.equal(
    new URL(relayClientUrl('wss://relay.example/v1/agentfoo', 'ABCDEFGHJK')).pathname,
    '/v1/agentfoo/v1/client',
  );
});

test('§17: a runtime without crypto.getRandomValues fails loudly (RN polyfill needed)', () => {
  const { E2ESession } = require(path.join(outDir, 'e2e.js'));
  const real = globalThis.crypto;
  try {
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
    assert.throws(
      () => new E2ESession('ABCDE-FGHJK'),
      (error) => {
        assert.equal(error.code, 'e2e_failed');
        assert.match(error.message, /getRandomValues/);
        return true;
      },
    );
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: real, configurable: true });
  }
});

test("§17: `e2e: 'off'` is an explicit fixture escape hatch, never a fallback", async () => {
  const server = new WS.Server({ port: 0, host: '127.0.0.1' });
  server.on('connection', (ws) => {
    const ch = 'ch_plain';
    const reply = (value) =>
      ws.send(
        JSON.stringify({
          t: 'frame',
          ch,
          payload: utf8ToBase64(JSON.stringify(value)),
        }),
      );
    ws.send(JSON.stringify({ t: 'route', machine: 'mac-plain', ch }));
    reply({
      v: 1,
      seq: 1,
      ts: '',
      type: 'server.hello',
      session: null,
      data: { server_id: 'plain', name: 'plain', version: '1', protocol: 1, workspace: '/' },
    });
    ws.on('message', (raw) => {
      const outer = JSON.parse(String(raw));
      if (outer.t !== 'frame') return;
      const inner = JSON.parse(base64ToUtf8(outer.payload));
      if (inner.type === 'rpc') {
        reply({ type: 'rpc.result', id: inner.id, status: 200, body: { items: [] } });
      }
    });
  });
  await new Promise((resolve) => server.on('listening', resolve));
  const client = NiniClient.relay({
    relayUrl: `ws://127.0.0.1:${server.address().port}`,
    code: '123456',
    clientKind: 'web',
    e2e: 'off',
  });
  try {
    const sessions = await client.listSessions();
    assert.deepEqual(sessions, []);
  } finally {
    client.close();
    server.close();
  }
});

/* ---------------------------------------------------------------- §18: PTY */

test('§18: relay openPty drives pty.* frames on the bridged WS', async () => {
  const relay = await startFakeRelay(() => ({ status: 200, body: {} }));
  const client = relayClient(relay);
  try {
    const handle = await client.openPty({ cols: 100, rows: 30, cwd: '.' });
    assert.equal(handle.id, 'pty_fake_1');
    assert.equal(relay.ptyOpens.length, 1);
    const opened = relay.ptyOpens[0];
    // No RPC: the control frame itself carries cwd/cols/rows (§18).
    assert.equal(opened.type, 'pty.open');
    assert.equal(opened.cols, 100);
    assert.equal(opened.rows, 30);
    assert.equal(opened.cwd, '.');
    assert.ok(!relay.frames.some((frame) => frame.type === 'rpc'), 'PTY must not use RPC');

    handle.write('ls\r');
    handle.resize(132, 43);
    handle.close();
    await waitFor(
      () => relay.frames.filter((frame) => String(frame.type).startsWith('pty.')).length >= 4,
      4000,
      'pty.input/resize/close',
    );
    const sent = relay.frames.filter((frame) => String(frame.type).startsWith('pty.'));
    assert.deepEqual(
      sent.map((frame) => frame.type),
      ['pty.open', 'pty.input', 'pty.resize', 'pty.close'],
    );
    // Every later frame speaks the same client handle the open used.
    assert.ok(sent.every((frame) => frame.id === opened.id));
    assert.equal(sent[1].data, 'ls\r');
    assert.deepEqual([sent[2].cols, sent[2].rows], [132, 43]);
  } finally {
    client.close();
    relay.close();
  }
});

test('§18: pty.data and pty.exit reach the handle that opened the PTY', async () => {
  const relay = await startFakeRelay(() => ({ status: 200, body: {} }));
  const client = relayClient(relay);
  try {
    const handle = await client.openPty({ cols: 80, rows: 24 });
    const data = [];
    const exits = [];
    const statuses = [];
    handle.onData((chunk) => data.push(chunk));
    handle.onExit((code) => exits.push(code));
    handle.onStatus((status) => statuses.push(status));

    // Output that arrived before `pty.opened` was buffered by pty_id and must
    // be flushed to the first listener.
    relay.emit({
      v: 1,
      seq: 2,
      ts: '',
      type: 'pty.data',
      session: null,
      data: { pty_id: handle.id, data: utf8ToBase64('early-') },
    });
    relay.emit({
      v: 1,
      seq: 3,
      ts: '',
      type: 'pty.data',
      session: null,
      data: { pty_id: handle.id, data: utf8ToBase64('nini-pty-ok') },
    });
    await waitFor(() => data.join('') === 'early-nini-pty-ok', 4000, 'pty.data dispatch');
    // Frames for somebody else's pty never leak into this handle.
    relay.emit({
      v: 1,
      seq: 4,
      ts: '',
      type: 'pty.data',
      session: null,
      data: { pty_id: 'pty_someone_else', data: utf8ToBase64('STRAY') },
    });
    await sleep(60);
    assert.equal(data.join(''), 'early-nini-pty-ok');

    relay.emit({
      v: 1,
      seq: 5,
      ts: '',
      type: 'pty.exit',
      session: null,
      data: { pty_id: handle.id, code: 0 },
    });
    await waitFor(() => exits.length === 1, 4000, 'pty.exit');
    assert.deepEqual(exits, [0]);
    assert.equal(statuses.at(-1), 'disconnected');
  } finally {
    client.close();
    relay.close();
  }
});

test('§18: a refused pty.open rejects instead of hanging', async () => {
  let refuse = true;
  const relay = await startFakeRelay(() => ({ status: 200, body: {} }), {
    ptyOpen: () =>
      refuse ? { error: { code: 'pty_limit_reached', message: 'at most 4 PTYs per socket' } } : {},
  });
  const client = relayClient(relay);
  try {
    await assert.rejects(
      () => client.openPty({ cols: 80, rows: 24 }),
      (error) => {
        assert.equal(error.code, 'pty_limit_reached');
        assert.equal(error.status, 409);
        return true;
      },
    );
    refuse = false;
    const handle = await client.openPty({ cols: 80, rows: 24 });
    assert.ok(handle.id);
  } finally {
    client.close();
    relay.close();
  }
});

test('§18: a dropped bridge marks open PTYs disconnected (the service killed them)', async () => {
  const relay = await startFakeRelay(() => ({ status: 200, body: {} }));
  const client = relayClient(relay);
  try {
    const handle = await client.openPty({ cols: 80, rows: 24 });
    const statuses = [];
    handle.onStatus((status, detail) => statuses.push({ status, detail }));
    relay.hangUp();
    await waitFor(() => statuses.some((item) => item.status === 'disconnected'), 5000, 'status');
    assert.match(statuses.at(-1).detail ?? '', /断开|释放/);
    // Writing after the drop is a no-op, never a throw.
    handle.write('ignored');
  } finally {
    client.close();
    relay.close();
  }
});

/* --------------------------------------------------- idempotency & dedupe (P0) */

/**
 * A service that answers `POST …/prompt` but drops the first `failures`
 * connections (a timeout) and records every body it saw.
 */
async function startFakePromptService({ failures = 1, status = 200 } = {}) {
  const requests = [];
  let remaining = failures;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body;
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      } catch {
        body = null;
      }
      requests.push({ method: req.method, path: req.url, body });
      if (remaining > 0 && req.method === 'POST' && String(req.url).includes('/prompt')) {
        remaining -= 1;
        req.socket.destroy(); // the client sees `network_error`, not a response
        return;
      }
      if (status !== 200) {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'conflict', message: 'nope' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ session: 'ses_1', message_id: 'msg_same' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    close() {
      server.close();
    },
  };
}

test('retry policy: only idempotent calls are retryable', () => {
  assert.equal(RETRY_POLICY.maxAttempts, 2);
  // Reads are always safe.
  assert.equal(isRetrySafe('GET', '/api/sessions'), true);
  assert.equal(isRetrySafe('HEAD', '/api/info'), true);
  // Writes are not — a timeout cannot tell you whether they landed.
  assert.equal(isRetrySafe('POST', '/api/sessions'), false);
  assert.equal(isRetrySafe('DELETE', '/api/sessions/s1'), false);
  assert.equal(isRetrySafe('PUT', '/api/files/content'), false);
  // Except the two the server makes idempotent.
  assert.equal(isRetrySafe('POST', '/api/sessions/s1/prompt', { text: 'hi' }), false);
  assert.equal(
    isRetrySafe('POST', '/api/sessions/s1/prompt', { text: 'hi', client_request_id: 'k' }),
    true,
  );
  assert.equal(isRetrySafe('POST', '/api/permissions/p1', { decision: 'allow' }), true);
  // Abort is server-side idempotent but not on the contract's safe list.
  assert.equal(isRetrySafe('POST', '/api/sessions/s1/abort'), false);
  // `isTimeoutLike` only treats "we do not know" as retryable.
  assert.equal(isTimeoutLike(new NiniApiError(0, 'network_error', 'down')), true);
  assert.equal(isTimeoutLike(new NiniApiError(409, 'conflict', 'no')), false);
});

test('a timed-out prompt is retried with the same client_request_id', async () => {
  const service = await startFakePromptService({ failures: 1 });
  const client = NiniClient.direct({ baseUrl: service.baseUrl, token: 'x' });
  try {
    const result = await client.prompt('ses_1', 'hello');
    assert.equal(result.message_id, 'msg_same');
    assert.equal(service.requests.length, 2, 'one retry');
    const keys = service.requests.map((item) => item.body.client_request_id);
    assert.ok(keys[0], 'the first attempt carries a key');
    assert.equal(keys[0], keys[1], 'the retry must reuse the key, not mint a new one');
  } finally {
    client.close();
    service.close();
  }
});

test('a rejected prompt is never retried', async () => {
  const service = await startFakePromptService({ failures: 0, status: 409 });
  const client = NiniClient.direct({ baseUrl: service.baseUrl, token: 'x' });
  try {
    await assert.rejects(
      () => client.prompt('ses_1', 'hello'),
      (error) => {
        assert.equal(error.status, 409);
        return true;
      },
    );
    assert.equal(service.requests.length, 1, '409 is final, not retryable');
  } finally {
    client.close();
    service.close();
  }
});

test('an explicit clientRequestId is what goes on the wire', async () => {
  const service = await startFakePromptService({ failures: 0 });
  const client = NiniClient.direct({ baseUrl: service.baseUrl, token: 'x' });
  try {
    await client.prompt('ses_1', { text: 'hi', clientRequestId: 'app-retry-42' });
    assert.equal(service.requests[0].body.client_request_id, 'app-retry-42');
    assert.ok(newRequestId('prompt').startsWith('prompt_'));
  } finally {
    client.close();
    service.close();
  }
});

test('relay prompts carry the idempotency key inside the rpc body', async () => {
  const relay = await startFakeRelay(() => ({
    status: 200,
    body: { session: 'ses_1', message_id: 'msg_relay' },
  }));
  const client = relayClient(relay);
  try {
    const result = await client.prompt('ses_1', { text: 'hi', clientRequestId: 'relay-k1' });
    assert.equal(result.message_id, 'msg_relay');
    const rpc = relay.frames.filter((frame) => frame.type === 'rpc');
    assert.equal(rpc.length, 1);
    assert.equal(rpc[0].body.client_request_id, 'relay-k1');
  } finally {
    client.close();
    relay.close();
  }
});

test('direct events drop duplicate and out-of-order seq', async () => {
  const server = new WS.Server({ port: 0, host: '127.0.0.1' });
  const frame = (seq, type) => ({
    v: 1,
    seq,
    ts: '2026-12-02T00:00:00.000Z',
    type,
    session: 'ses_1',
    data: { message_id: `m${seq}` },
  });
  server.on('connection', (socket) => {
    const frames = [
      frame(0, 'server.hello'),
      frame(1, 'message.created'),
      frame(1, 'message.created'), // reconnect raced the replay
      frame(3, 'part.updated'),
      frame(2, 'part.updated'), // late, already superseded
    ];
    frames.forEach((item, index) => setTimeout(() => socket.send(JSON.stringify(item)), 5 * index));
  });
  await new Promise((resolve) => server.on('listening', resolve));
  const client = NiniClient.direct({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'x',
  });
  try {
    const seen = [];
    const pump = (async () => {
      for await (const event of client.events(0, {})) {
        seen.push({ seq: event.seq, type: event.type });
        if (seen.length >= 3) break;
      }
    })();
    await pump;
    // Let the last (late, lower-seq) frame arrive before counting drops.
    await sleep(80);
    assert.deepEqual(
      seen.map((item) => item.seq),
      [0, 1, 3],
    );
    assert.equal(client.transport.duplicateEvents, 2);
  } finally {
    client.close();
    server.close();
  }
});

test('relay events drop a duplicate seq too', async () => {
  const relay = await startFakeRelay(() => ({ status: 200, body: {} }));
  const client = relayClient(relay);
  const seen = [];
  try {
    const pump = (async () => {
      for await (const event of client.events(0, {})) {
        seen.push({ seq: event.seq, type: event.type });
        if (seen.filter((item) => item.type === 'part.updated').length >= 2) break;
      }
    })();
    await waitFor(() => seen.some((item) => item.type === 'server.hello'), 4000, 'hello');
    const part = (seq) => ({
      v: 1,
      seq,
      ts: '2026-12-02T00:00:00.000Z',
      type: 'part.updated',
      session: 's1',
      data: { message_id: 'm1' },
    });
    relay.emit(part(2));
    relay.emit(part(2)); // a resume that raced the replay
    relay.emit(part(3));
    await pump;
    assert.deepEqual(
      seen.filter((item) => item.type === 'part.updated').map((item) => item.seq),
      [2, 3],
    );
  } finally {
    client.close();
    relay.close();
  }
});

test('retryOnTimeout does not multiply a non-timeout failure', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      retryOnTimeout(async () => {
        calls += 1;
        throw new NiniApiError(500, 'internal', 'boom');
      }),
    /boom/,
  );
  assert.equal(calls, 1);
  // …and retries exactly once for a timeout, then surfaces it.
  calls = 0;
  await assert.rejects(
    () =>
      retryOnTimeout(
        async () => {
          calls += 1;
          throw new NiniApiError(0, 'network_error', 'down');
        },
        { baseDelayMs: 1 },
      ),
    /down/,
  );
  assert.equal(calls, RETRY_POLICY.maxAttempts);
});

/* ------------------------------------------- uploadPreview (docs/UPLOADS.md) */

test('uploadPreview GETs /api/uploads/{id}/preview and parses the base64 body', async () => {
  const http = await startFakeHttp();
  const client = NiniClient.direct({ baseUrl: http.baseUrl, token: 'secret' });
  try {
    const preview = await client.uploadPreview('up_abc123');
    assert.deepEqual(preview, {
      id: 'up_abc123',
      mime: 'image/png',
      encoding: 'base64',
      content: 'iVBORw0KGgo=',
      size: 8,
      sha256: 'a'.repeat(64),
    });
    const request = http.requests.at(-1);
    assert.equal(request.method, 'GET');
    assert.equal(request.path, '/api/uploads/up_abc123/preview');
    assert.equal(request.auth, 'Bearer secret');

    // The id is one path segment: a slash / query cannot forge another route.
    await client.uploadPreview('up_a/b?x=1');
    const encoded = http.requests.at(-1);
    assert.equal(encoded.path, '/api/uploads/up_a%2Fb%3Fx%3D1/preview');
  } finally {
    client.close();
    http.close();
  }
});

test('uploadPreview degrades to null on an old daemon, throws on a real refusal', async () => {
  for (const preview of ['missing', 'unsupported', 'not-preview']) {
    const http = await startFakeHttp({ preview });
    const client = NiniClient.direct({ baseUrl: http.baseUrl, token: 'secret' });
    try {
      assert.equal(await client.uploadPreview('up_abc'), null, preview);
    } finally {
      client.close();
      http.close();
    }
  }
  // 403 is a refusal (guest policy), not "this daemon cannot preview": throw.
  const denied = await startFakeHttp({ preview: 'forbidden' });
  const client = NiniClient.direct({ baseUrl: denied.baseUrl, token: 'secret' });
  try {
    await assert.rejects(
      () => client.uploadPreview('up_abc'),
      (error) => {
        assert.ok(error instanceof NiniApiError);
        assert.equal(error.status, 403);
        assert.equal(error.code, 'denied');
        return true;
      },
    );
  } finally {
    client.close();
    denied.close();
  }
  // Wrong token is a 401, same as every other /api route.
  const anonymous = await startFakeHttp();
  const bad = NiniClient.direct({ baseUrl: anonymous.baseUrl, token: 'wrong' });
  try {
    await assert.rejects(
      () => bad.uploadPreview('up_abc'),
      (error) => {
        assert.ok(error instanceof NiniApiError);
        assert.equal(error.status, 401);
        assert.equal(error.code, 'unauthorized');
        return true;
      },
    );
  } finally {
    bad.close();
    anonymous.close();
  }
});

test('relay uploadPreview rides an rpc GET frame and parses the same shape', async () => {
  const relay = await startFakeRelay((frame) => {
    if (frame.path === '/api/uploads/up_abc/preview') {
      return {
        status: 200,
        body: {
          id: 'up_abc',
          mime: 'image/jpeg',
          size: 3,
          sha256: 'b'.repeat(64),
          encoding: 'base64',
          content: 'AAAA',
        },
      };
    }
    if (frame.path === '/api/uploads/up_gone/preview') {
      return { status: 404, body: { code: 'upload_not_found', message: 'unknown upload' } };
    }
    return { status: 404, body: { code: 'not_found' } };
  });
  const client = relayClient(relay);
  try {
    const preview = await client.uploadPreview('up_abc');
    assert.deepEqual(preview, {
      id: 'up_abc',
      mime: 'image/jpeg',
      encoding: 'base64',
      content: 'AAAA',
      size: 3,
      sha256: 'b'.repeat(64),
    });
    const rpc = relay.frames.filter((frame) => frame.type === 'rpc').at(-1);
    assert.equal(rpc.method, 'GET');
    assert.equal(rpc.path, '/api/uploads/up_abc/preview');
    // 404 (unknown upload or an older daemon) is a soft null, not a throw.
    assert.equal(await client.uploadPreview('up_gone'), null);
  } finally {
    client.close();
    relay.close();
  }
});
