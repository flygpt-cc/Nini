#!/usr/bin/env node
/**
 * App Review demo mode (Guideline 2.1).
 *
 *   node apps/mobile/scripts/demo-mode.test.mjs
 *
 * The demo must let a reviewer use the app with no network. This test:
 *
 *  1. compiles the real `@nini/sdk-ts` sources + `src/demo/*` (the exact code the
 *     app ships) and drives it through `NiniClient` — the same client the store
 *     builds — instead of calling the transport directly;
 *  2. walks the timeline with a fake clock and asserts the four event classes the
 *     demo promises: streamed assistant text, a `write` tool call that goes
 *     pending → completed with output, a reviewer-resolved permission, and a
 *     service-side timeout denial (contract §21);
 *  3. asserts the demo performs **zero** `fetch` / `WebSocket` calls (globals
 *     replaced with throwing counters) and that the demo sources contain no
 *     network calls or third-party model names;
 *  4. pins the App Store / Play config fields the demo depends on.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const sdkSrc = path.join(repoRoot, 'packages', 'nini-sdk-ts', 'src');
const demoDir = path.join(appRoot, 'src', 'demo');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ------------------------------------------------------------------ build */

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-demo-mode-'));
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

const tsconfigPath = path.join(outDir, 'tsconfig.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        outDir: path.join(outDir, 'build'),
        rootDir: repoRoot,
        module: 'commonjs',
        moduleResolution: 'node',
        target: 'es2022',
        lib: ['es2022', 'dom'],
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        ignoreDeprecations: '6.0',
        baseUrl: repoRoot,
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
      },
      files: [
        ...readdirSync(sdkSrc)
          .filter((name) => name.endsWith('.ts'))
          .map((name) => path.join(sdkSrc, name)),
        path.join(demoDir, 'timeline.ts'),
        path.join(demoDir, 'DemoTransport.ts'),
        path.join(appRoot, 'src', 'api', 'network-policy.ts'),
      ],
    },
    null,
    2,
  ),
);

console.log(`[build] tsc -> ${path.join(outDir, 'build')}`);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: 'inherit' });

const require = createRequire(import.meta.url);
const buildRoot = path.join(outDir, 'build');
const { NiniClient } = require(path.join(buildRoot, 'packages/nini-sdk-ts/src/index.js'));
const { DemoTransport } = require(path.join(buildRoot, 'apps/mobile/src/demo/DemoTransport.js'));

const { DEMO_SESSION_ID, DEMO_WRITE_PERMISSION_ID, DEMO_TIMEOUT_PERMISSION_ID } = require(
  path.join(buildRoot, 'apps/mobile/src/demo/timeline.js'),
);
const policy = require(path.join(buildRoot, 'apps/mobile/src/api/network-policy.js'));

/* ------------------------------------------------------------- fake clock */

class FakeClock {
  constructor() {
    this.now = 0;
    this.nextId = 1;
    this.timers = new Map();
  }

  setTimeout(callback, ms) {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { at: this.now + Math.max(0, ms), callback });
    return id;
  }

  clearTimeout(id) {
    this.timers.delete(id);
  }

  /** Run everything due within `ms`, in order, then leave the clock at +ms. */
  advance(ms) {
    const target = this.now + ms;
    for (;;) {
      let next = null;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (next === null || timer.at < next.timer.at)) {
          next = { id, timer };
        }
      }
      if (next === null) break;
      this.timers.delete(next.id);
      this.now = next.timer.at;
      next.timer.callback();
    }
    this.now = target;
  }
}

const flush = async () => {
  for (let i = 0; i < 30; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** Install throwing network globals; return the counters and a restorer. */
function blockNetwork() {
  const counters = { fetch: 0, websocket: 0 };
  const realFetch = globalThis.fetch;
  const realWebSocket = globalThis.WebSocket;
  globalThis.fetch = () => {
    counters.fetch += 1;
    throw new Error('demo-mode test: fetch() must not be called');
  };
  globalThis.WebSocket = class {
    constructor() {
      counters.websocket += 1;
      throw new Error('demo-mode test: WebSocket must not be constructed');
    }
  };
  return {
    counters,
    restore() {
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realWebSocket;
    },
  };
}

async function startDemo() {
  const clock = new FakeClock();
  const transport = new DemoTransport({ timer: clock });
  const client = NiniClient.fromTransport(transport, 'mobile');
  const events = [];
  const statuses = [];
  const iterable = client.events(0, {
    onStatus: (status, detail) => statuses.push({ status, detail }),
  });
  const consumer = (async () => {
    for await (const event of iterable) events.push(event);
  })();
  await flush();
  return { clock, transport, client, events, statuses, consumer };
}

/* ------------------------------------------------------------------- tests */

test('demo replays text, tool, approval and system timeout with zero network', async () => {
  const network = blockNetwork();
  try {
    const { clock, transport, client, events, statuses, consumer } = await startDemo();

    assert.deepEqual(statuses[0], { status: 'connected', detail: 'Demo · no service' });
    assert.equal(events[0].type, 'server.hello');
    assert.equal(events[0].data.name, 'Nini demo');

    // Sessions are local; the example model name is not a third-party model.
    const sessions = await client.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, DEMO_SESSION_ID);
    assert.equal(sessions[0].model, 'nini-echo');
    assert.ok(!/claude|gpt|openai/i.test(JSON.stringify(sessions)));

    // Cold start is empty, then the snapshot starts the scripted turn.
    const snapshot = await client.snapshot(DEMO_SESSION_ID);
    assert.equal(snapshot.messages.length, 0);

    clock.advance(6000);
    await flush();

    const types = new Set(events.map((event) => event.type));
    assert.ok(types.has('message.created'), 'user/assistant messages');
    assert.ok(types.has('part.delta'), 'streamed assistant text');
    assert.ok(types.has('part.updated'), 'tool card appears');
    assert.ok(types.has('permission.requested'), 'approval bar');

    const user = events.find(
      (event) => event.type === 'message.created' && event.data.message?.role === 'user',
    );
    assert.equal(user.data.message.parts[0].text, 'Add a retry to the upload function');

    const deltas = events.filter((event) => event.type === 'part.delta');
    assert.ok(deltas.length > 5, `expected a streamed reply, got ${deltas.length} deltas`);
    const streamed = deltas.map((event) => event.data.delta).join('');
    assert.ok(streamed.includes('exponential backoff'));

    const pendingTool = events.find(
      (event) =>
        event.type === 'part.updated' &&
        event.data.part?.id === 'part_demo_write' &&
        event.data.part?.state?.status === 'pending',
    );
    assert.ok(pendingTool, 'write tool must first appear pending');
    assert.equal(pendingTool.data.part.tool, 'write');

    const approval = events.find(
      (event) =>
        event.type === 'permission.requested' &&
        event.data.request?.id === DEMO_WRITE_PERMISSION_ID,
    );
    assert.ok(approval, 'write approval requested');
    assert.equal(approval.data.request.tool, 'write');

    // Reviewer taps Allow: same call path the UI uses.
    await client.resolvePermission(DEMO_WRITE_PERMISSION_ID, 'allow');
    clock.advance(20000);
    await flush();

    const allowed = events.find(
      (event) =>
        event.type === 'permission.resolved' &&
        event.data.request_id === DEMO_WRITE_PERMISSION_ID &&
        event.data.decision === 'allow',
    );
    assert.ok(allowed, 'allowing the write is streamed back into the conversation');
    assert.equal(allowed.data.by, 'mobile');

    const completed = events.find(
      (event) =>
        event.type === 'tool.result' &&
        event.data.part_id === 'part_demo_write' &&
        event.data.status === 'completed',
    );
    assert.ok(completed, 'tool call completes after approval');
    assert.ok(String(completed.data.output).includes('wrote src/upload.ts'));

    // Contract §21: the second permission is denied by the system, not a client.
    const timedOut = events.find(
      (event) =>
        event.type === 'permission.resolved' &&
        event.data.request_id === DEMO_TIMEOUT_PERMISSION_ID,
    );
    assert.ok(timedOut, 'timeout example must be present');
    assert.equal(timedOut.data.by, 'system');
    assert.equal(timedOut.data.reason, 'timeout');
    assert.equal(timedOut.data.decision, 'deny');

    // Fake files: one directory plus a previewable file.
    const tree = await client.fileTree({ path: '.', depth: 1 });
    assert.deepEqual(tree.children.map((node) => node.name).sort(), [
      'README.md',
      'package.json',
      'src',
    ]);
    const file = await client.fileContent('src/upload.ts');
    assert.ok(file.content.includes('exponential backoff'));

    assert.deepEqual(network.counters, { fetch: 0, websocket: 0 });

    transport.close();
    await consumer;
  } finally {
    network.restore();
  }
});

test('denying the write leaves the file untouched and still shows the timeout example', async () => {
  const network = blockNetwork();
  try {
    const { clock, client, events } = await startDemo();
    await client.snapshot(DEMO_SESSION_ID);
    clock.advance(6000);
    await flush();

    await client.resolvePermission(DEMO_WRITE_PERMISSION_ID, 'deny');
    clock.advance(20000);
    await flush();

    const denied = events.find(
      (event) =>
        event.type === 'tool.result' &&
        event.data.part_id === 'part_demo_write' &&
        event.data.status === 'denied',
    );
    assert.ok(denied, 'deny must land as tool.result status=denied');
    assert.ok(String(denied.data.output).includes('not written'));
    assert.deepEqual(network.counters, { fetch: 0, websocket: 0 });
  } finally {
    network.restore();
  }
});

test('demo sources contain no network calls and no third-party model names', () => {
  const files = readdirSync(demoDir).filter((name) => name.endsWith('.ts'));
  assert.ok(files.length >= 2);
  for (const name of files) {
    const text = readFileSync(path.join(demoDir, name), 'utf8');
    assert.ok(!/\bfetch\s*\(/.test(text), `${name}: fetch() call`);
    assert.ok(!/\bnew\s+WebSocket\b/.test(text), `${name}: new WebSocket`);
    assert.ok(!/XMLHttpRequest/.test(text), `${name}: XMLHttpRequest`);
    assert.ok(!/claude|gpt|openai/i.test(text), `${name}: third-party model name`);
  }
});

test('cleartext policy matches the Android network security config', () => {
  for (const host of [
    'localhost',
    '127.0.0.1',
    '10.0.2.2',
    '192.168.1.10',
    '10.1.2.3',
    '172.16.0.9',
    '172.31.255.1',
    'macbook.local',
    '::1',
  ]) {
    assert.equal(policy.isAllowedCleartextHost(host), true, `${host} should be allowed`);
  }
  for (const host of ['example.com', '172.32.0.1', '8.8.8.8', 'nini.example.com']) {
    assert.equal(policy.isAllowedCleartextHost(host), false, `${host} should be rejected`);
  }
  assert.equal(policy.serviceUrlProblem('http://127.0.0.1:4096'), null);
  assert.equal(policy.serviceUrlProblem('https://demo.nini.example.com'), null);
  assert.ok(policy.serviceUrlProblem('http://example.com'));
  assert.ok(policy.serviceUrlProblem('not a url'));
});

test('app config carries the App Store / Play fields the demo relies on', () => {
  const app = JSON.parse(readFileSync(path.join(appRoot, 'app.json'), 'utf8')).expo;
  assert.equal(app.name, 'Nini');
  assert.equal(app.version, '1.0.0');
  assert.equal(app.ios.bundleIdentifier, 'cc.flygpt.nini');
  // T757: scripts/ios-ota.sh stamps a monotonic UTC build number here on every
  // build (12 digits), so this is no longer the literal '1'; expo.version above
  // stays pinned at 1.0.0 (软著 V1.0).
  assert.match(app.ios.buildNumber, /^\d{12}$/);
  assert.equal(app.ios.infoPlist.ITSAppUsesNonExemptEncryption, false);
  assert.match(app.ios.infoPlist.NSLocalNetworkUsageDescription, /local network/i);
  assert.match(app.ios.infoPlist.NSLocalNetworkUsageDescription, /局域网/);
  assert.equal('NSBonjourServices' in app.ios.infoPlist, false);
  assert.equal(app.android.package, 'cc.flygpt.nini');
  // T784: Android versionCode is a committed integer bumped by
  // scripts/android-build-stamp.sh (independent +1 series); versionName stays
  // the pinned expo.version 1.0.0 above.
  assert.ok(Number.isInteger(app.android.versionCode) && app.android.versionCode >= 1);
  assert.ok(app.plugins.includes('./plugins/withNetworkSecurityConfig'));
});

test('the demo serves the §28 queue: seed, priority send, promote, remove, abort', async () => {
  const network = blockNetwork();
  try {
    const clock = new FakeClock();
    const transport = new DemoTransport({ timer: clock });
    const client = NiniClient.fromTransport(transport, 'demo-queue');
    const events = [];
    const consumer = (async () => {
      for await (const event of client.events(0, {})) events.push(event);
    })();
    await flush();

    const queuePath = `/api/sessions/${DEMO_SESSION_ID}/queue`;
    const readQueue = () => client.transport.request('GET', queuePath);

    // Opening the session starts the scripted turn and seeds two waiting prompts.
    await client.snapshot(DEMO_SESSION_ID);
    clock.advance(400);
    await flush();

    const seeded = events.filter((event) => event.type === 'prompt.queued');
    assert.equal(seeded.length, 2, 'the demo fixture must paint two queue rows');
    assert.deepEqual(
      seeded.map((event) => event.data.position),
      [1, 2],
    );
    let queue = await readQueue();
    assert.deepEqual(
      queue.items.map((item) => [item.position, item.text]),
      [
        [1, 'Also cover the retry path in the upload test'],
        [2, 'Then add the changelog entry for the retry work'],
      ],
    );

    // The scripted turn is running → a queued send answers 202, priority lands #1.
    const receipt = await client.transport.request(
      'POST',
      `/api/sessions/${DEMO_SESSION_ID}/prompt`,
      {
        text: 'Newest question',
        queue: true,
        priority: true,
      },
    );
    assert.equal(receipt.queued, true);
    assert.equal(receipt.position, 1);
    assert.equal(receipt.message_id, null);
    queue = await readQueue();
    assert.deepEqual(
      queue.items.map((item) => item.text),
      [
        'Newest question',
        'Also cover the retry path in the upload test',
        'Then add the changelog entry for the retry work',
      ],
    );

    // ↑ promotes the third row to #1 and streams `queue.reordered`.
    const third = queue.items[2].queue_id;
    await client.transport.request('POST', `${queuePath}/${third}/promote`, {});
    await flush();
    queue = await readQueue();
    assert.equal(queue.items[0].queue_id, third);
    assert.ok(events.some((event) => event.type === 'queue.reordered'));

    // × removes one row and streams `queue.cleared` for just that row.
    await client.transport.request('DELETE', `${queuePath}/${queue.items[1].queue_id}`);
    await flush();
    queue = await readQueue();
    assert.equal(queue.items.length, 2);
    assert.ok(
      events.some((event) => event.type === 'queue.cleared' && event.data.items?.length === 1),
    );

    // Abort clears the rest and hands the dropped drafts back to the client.
    const aborted = await client.transport.request(
      'POST',
      `/api/sessions/${DEMO_SESSION_ID}/abort`,
      {},
    );
    await flush();
    assert.equal(aborted.cleared.length, 2);
    queue = await readQueue();
    assert.deepEqual(queue.items, []);

    assert.deepEqual(network.counters, { fetch: 0, websocket: 0 });
    transport.close();
    await consumer;
  } finally {
    network.restore();
  }
});

test('the demo session can be deleted in memory and + New restores a blank one', async () => {
  const network = blockNetwork();
  try {
    const { client, events } = await startDemo();

    assert.equal((await client.listSessions()).length, 1);
    // Same call the delete sheet makes (`DELETE /api/sessions/{id}`).
    await client.deleteSession(DEMO_SESSION_ID);
    await flush();

    // The row is gone from the list and the contract's event was published.
    assert.equal((await client.listSessions()).length, 0);
    const deleted = events.find((event) => event.type === 'session.deleted');
    assert.ok(deleted, 'session.deleted must be published');
    assert.equal(deleted.data.session_id, DEMO_SESSION_ID);

    // `+ New` gives the reviewer a fresh, empty walkthrough (nothing persisted).
    const created = await client.createSession({});
    assert.equal(created.id, DEMO_SESSION_ID);
    assert.equal((await client.listSessions()).length, 1);
    const snapshot = await client.snapshot(DEMO_SESSION_ID);
    assert.equal(snapshot.messages.length, 0);

    assert.deepEqual(network.counters, { fetch: 0, websocket: 0 });
    client.close();
  } finally {
    network.restore();
  }
});
