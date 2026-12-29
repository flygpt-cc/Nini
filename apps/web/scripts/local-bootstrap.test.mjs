#!/usr/bin/env node
/**
 * P1 cold start — the store's bootstrap read path.
 *
 *   node apps/web/scripts/local-bootstrap.test.mjs
 *
 * What is pinned here, against the real compiled `useStore` (fake fetch +
 * WebSocket, like `agent-directory.test.mjs`):
 *
 *   1. **local hit** — a ready local provider with the active session's newest
 *      page: bootstrap paints it and issues **0** `/snapshot` requests; the
 *      event stream attaches at the local layer's durable cursor
 *      (`status.persisted_seq`) and `lastSeq` starts there;
 *   2. **local miss** — no local body: the network snapshot is read once, the
 *      body is back-filled (`writeSession`), and the cursor is aligned to the
 *      snapshot `last_seq` through the boot control seam;
 *   3. **bounded wait** — when an early local boot is in flight, bootstrap waits
 *      for it (local hit lands without a snapshot); a missing provider with no
 *      pending boot is not waited on at all;
 *   4. **paging fields** — `has_more` from the local bundle reaches
 *      `history[id].hasMore` (not hard-coded `false`); `oldestSeq` stays `null`
 *      because the package bundle has no `oldest_seq`, and `loadOlder` learns
 *      the cursor via one snapshot refresh instead of sending a message id as
 *      `before=`;
 *   5. **server id persistence** — `/api/info.server_id` is stored per
 *      connection scope (`nini.local.serverId.v1`) with no token in the record.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rewriteWorkspaceSpecifiers, WORKSPACE_PATHS } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ============================================================ build: store */

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-local-bootstrap-'));
const buildDir = path.join(outDir, 'build');
const tsconfigPath = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: buildDir,
        rootDir: repoRoot,
        baseUrl: repoRoot,
        paths: WORKSPACE_PATHS,
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/store/useStore.ts'),
        path.join(webDir, 'src/store/events.ts'),
        path.join(webDir, 'src/lib/steer.ts'),
        path.join(webDir, 'src/lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');
rewriteWorkspaceSpecifiers(path.join(buildDir, 'apps'), buildDir);

/* --------------------------------------------------------------- globals */

const storageMap = new Map();
const fakeLocalStorage = {
  getItem: (key) => (storageMap.has(key) ? storageMap.get(key) : null),
  setItem: (key, value) => void storageMap.set(key, String(value)),
  removeItem: (key) => void storageMap.delete(key),
};
globalThis.window = {
  localStorage: fakeLocalStorage,
  location: { search: '', pathname: '/' },
  addEventListener: () => {},
  removeEventListener: () => {},
};
class FakeWebSocket {
  static instances = [];
  readyState = 0;
  closed = false;
  sent = [];
  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(data) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
}
globalThis.WebSocket = FakeWebSocket;

const NOW = '2026-12-10T00:00:00.000Z';
const SESSION = 'ses_boot_1';
const SERVER_ID = 'srv_boot';

/** Request router; `scenario` is swapped per test. */
let scenario = {};
const calls = [];
/** Order log for the P1.5 local-first test: `'local'` before `'info'`. */
const order = [];
function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
globalThis.fetch = async (url, init) => {
  const parsed = new URL(String(url));
  const method = init?.method ?? 'GET';
  calls.push(`${method} ${parsed.pathname}${parsed.search}`);
  if (parsed.pathname === '/api/info') {
    order.push('info');
    if (scenario.infoGate) await scenario.infoGate;
    return jsonResponse({
      server_id: scenario.serverId ?? SERVER_ID,
      name: 'nini-core',
      version: '0.6.1',
      protocol: 1,
      runtime: 'nini_core',
      capabilities: ['sessions', 'messages', 'agents.use', 'agents.builtin'],
      model: 'deepseek-flash',
      model_source: 'file',
    });
  }
  if (parsed.pathname === '/api/sessions' && method === 'GET') {
    return jsonResponse({
      items: [
        {
          id: SESSION,
          title: '冷启动会话',
          cwd: null,
          status: 'idle',
          agent: 'nini',
          engine: 'nini',
          queue_len: 0,
          created_at: NOW,
          updated_at: NOW,
          pinned: [],
        },
      ],
      has_more: false,
      next_before: null,
      pinned: [],
    });
  }
  if (parsed.pathname === `/api/sessions/${SESSION}/snapshot`) {
    return jsonResponse(scenario.snapshot ?? defaultSnapshot());
  }
  if (parsed.pathname === `/api/sessions/${SESSION}/messages`) {
    const before = parsed.searchParams.get('before');
    const page = scenario.olderPages?.[before];
    return jsonResponse(page ?? { items: [], has_more: false, oldest_seq: null });
  }
  if (parsed.pathname === '/api/agents') {
    return jsonResponse({ default: 'nini', items: [] });
  }
  return jsonResponse({ code: 'not_found', message: parsed.pathname }, 404);
};

function defaultSnapshot() {
  return {
    session: {
      id: SESSION,
      title: '服务端会话',
      cwd: null,
      status: 'idle',
      agent: 'nini',
      engine: 'nini',
      queue_len: 0,
      created_at: NOW,
      updated_at: NOW,
    },
    messages: [
      { id: 'msg_remote_1', session: SESSION, role: 'user', created_at: NOW },
      { id: 'msg_remote_2', session: SESSION, role: 'assistant', created_at: NOW },
    ],
    parts: [
      { id: 'prt_remote_1', message_id: 'msg_remote_1', type: 'text', text: '远端问题' },
      { id: 'prt_remote_2', message_id: 'msg_remote_2', type: 'text', text: '远端回答' },
    ],
    last_seq: 12,
    has_more: false,
    oldest_seq: 1,
  };
}

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const tap = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/localTap.js')).href);
const serverIdStore = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/localServerId.js')).href
);

test.after(() => {
  useStore.getState().disconnect();
  tap.setLocalReadProvider(null);
  tap.setLocalBootControl(null);
  tap.detachLocalTap();
  rmSync(outDir, { recursive: true, force: true });
});

/* --------------------------------------------------------------- helpers */

function reset(next = {}) {
  useStore.getState().disconnect();
  calls.length = 0;
  order.length = 0;
  FakeWebSocket.instances = [];
  scenario = next;
  tap.setLocalReadProvider(null);
  tap.setLocalBootControl(null);
  tap.detachLocalTap();
  storageMap.clear();
  storageMap.set(
    'nini.web.connection',
    JSON.stringify({ mode: 'direct', baseUrl: 'http://local', token: 't' }),
  );
}

const connect = () =>
  useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });

const LOCAL_ROW = {
  id: SESSION,
  title: '本地会话',
  status: 'idle',
  created_at: NOW,
  updated_at: NOW,
  pinned_at: null,
};

function localBundle(overrides = {}) {
  return {
    session: LOCAL_ROW,
    messages: [
      { id: 'msg_local_1', session_id: SESSION, role: 'user', created_at: NOW },
      { id: 'msg_local_2', session_id: SESSION, role: 'assistant', created_at: NOW },
    ],
    parts: [
      {
        id: 'prt_local_1',
        message_id: 'msg_local_1',
        session_id: SESSION,
        type: 'text',
        text: '本地问题',
      },
      {
        id: 'prt_local_2',
        message_id: 'msg_local_2',
        session_id: SESSION,
        type: 'text',
        text: '本地回答',
      },
    ],
    has_more: false,
    ...overrides,
  };
}

/** A fake read provider with a durable cursor (the layer's `persisted_seq`). */
function fakeProvider({
  bundle = undefined,
  persistedSeq = 0,
  sessions = [LOCAL_ROW],
  fail = false,
} = {}) {
  const providerCalls = { readSessions: 0, readSession: [], writeSession: [] };
  return {
    calls: providerCalls,
    provider: {
      readSessions: async () => {
        providerCalls.readSessions += 1;
        if (fail) throw new Error('local broken');
        return sessions;
      },
      readSession: async (id, options) => {
        providerCalls.readSession.push({ id, options });
        if (fail) throw new Error('local broken');
        return typeof bundle === 'function' ? bundle(id) : bundle;
      },
      writeSession: async (write) => {
        providerCalls.writeSession.push(write);
        if (fail) throw new Error('local broken');
        return 1;
      },
      status: { open: true, database_name: 'nini-client-test', persisted_seq: persistedSeq },
    },
  };
}

const snapshots = () => calls.filter((line) => line.includes('/snapshot'));

/* ================================================================== tests */

test('1. local hit: first paint from the local page, 0 snapshots, stream at persisted_seq', async () => {
  reset();
  const fake = fakeProvider({ bundle: localBundle(), persistedSeq: 42 });
  tap.setLocalReadProvider(fake.provider);

  await connect();

  const state = useStore.getState();
  assert.equal(snapshots().length, 0, '本地命中不得请求 /snapshot');
  assert.deepEqual(state.messages[SESSION], ['msg_local_1', 'msg_local_2'], '首屏消息来自本地');
  assert.equal(state.historyLoaded[SESSION], true);
  assert.equal(state.activeSessionId, SESSION);
  assert.equal(state.lastSeq, 42, 'lastSeq 从本地持久游标起步');
  assert.equal(fake.calls.readSession.length, 1, '读了一次本地');
  assert.deepEqual(fake.calls.readSession[0], { id: SESSION, options: { limit: 100 } });
  assert.equal(fake.calls.writeSession.length, 0, '命中不写回本地');
  // Stream attached at the local cursor (not 0, not a guessed value).
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.match(
    FakeWebSocket.instances[0].url,
    /[?&]since=42(?:&|$)/,
    '事件流从 persisted_seq 续传',
  );
  // Persisted identity for this scope (no token in the record).
  assert.equal(
    serverIdStore.readCachedServerId('direct:http://local', fakeLocalStorage),
    SERVER_ID,
  );
  const identityRaw = fakeLocalStorage.getItem(serverIdStore.SERVER_ID_STORAGE_KEY);
  assert.ok(identityRaw && identityRaw.includes(SERVER_ID));
  assert.ok(!identityRaw.includes('"token"') && !identityRaw.includes('token'), '不存 token');
});

test('2. local hit carries has_more through (paging not hard-coded false)', async () => {
  reset();
  const fake = fakeProvider({
    bundle: localBundle({ has_more: true }),
    persistedSeq: 7,
  });
  tap.setLocalReadProvider(fake.provider);

  await connect();

  const state = useStore.getState();
  assert.equal(
    state.history[SESSION]?.hasMore,
    true,
    'bundle.has_more=true → history.hasMore=true',
  );
  assert.equal(state.history[SESSION]?.oldestSeq, null, 'package bundle 未暴露 oldest_seq');
  assert.equal(state.history[SESSION]?.loading, false);
  assert.equal(snapshots().length, 0);
});

test('3. local miss: network snapshot, backfill, cursor aligned to last_seq', async () => {
  reset();
  const fake = fakeProvider({ bundle: undefined, persistedSeq: 0 });
  tap.setLocalReadProvider(fake.provider);
  const aligned = [];
  tap.setLocalBootControl({
    pending: () => null,
    syncIdentity: async () => {},
    alignCursor: async (seq) => {
      aligned.push(seq);
    },
  });

  await connect();

  const state = useStore.getState();
  assert.equal(snapshots().length, 1, '未命中走一次 /snapshot');
  assert.deepEqual([...(state.messages[SESSION] ?? [])].sort(), ['msg_remote_1', 'msg_remote_2']);
  assert.equal(state.lastSeq, 12);
  assert.equal(fake.calls.writeSession.length, 1, '网络结果回填本地');
  assert.equal(fake.calls.writeSession[0].session?.id, SESSION);
  assert.deepEqual(aligned, [12], '对齐本地游标到 snapshot.last_seq');
  assert.match(FakeWebSocket.instances[0].url, /[?&]since=12(?:&|$)/);
});

test('4. bootstrap waits for an in-flight local boot (bounded), then reads locally', async () => {
  reset();
  const fake = fakeProvider({ bundle: localBundle(), persistedSeq: 9 });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  tap.setLocalBootControl({
    pending: () => gate,
    syncIdentity: async (serverId) => {
      assert.equal(serverId, SERVER_ID);
    },
    alignCursor: async () => {},
  });
  // The early boot finishes 25ms later: it installs the provider, then resolves.
  setTimeout(() => {
    tap.setLocalReadProvider(fake.provider);
    release();
  }, 25);

  await connect();

  const state = useStore.getState();
  assert.equal(snapshots().length, 0, '等待本地就绪后命中，不请求 snapshot');
  assert.deepEqual(state.messages[SESSION], ['msg_local_1', 'msg_local_2']);
  assert.equal(state.lastSeq, 9);
});

test('5. no local provider and no pending boot: old network path, no wait', async () => {
  reset();
  const startedAt = Date.now();
  await connect();
  const elapsed = Date.now() - startedAt;
  assert.equal(snapshots().length, 1);
  assert.equal(useStore.getState().lastSeq, 12);
  assert.equal(calls[0], 'GET /api/info', '无 pending boot：不发本地等待，直接发 /api/info');
  assert.ok(elapsed < 1000, `首次访问不应等待本地启动守卫（elapsed=${elapsed}ms）`);
  // Identity was still remembered from /api/info.
  assert.equal(
    serverIdStore.readCachedServerId('direct:http://local', fakeLocalStorage),
    SERVER_ID,
  );
});

test('7. P1.5 local-first list: pending early boot fills local rows BEFORE /api/info + first page', async () => {
  reset();
  const fake = fakeProvider({ bundle: localBundle(), persistedSeq: 5 });
  const readSessions = fake.provider.readSessions;
  fake.provider.readSessions = async () => {
    order.push('local');
    return readSessions();
  };
  let releaseBoot;
  const bootGate = new Promise((resolve) => {
    releaseBoot = resolve;
  });
  tap.setLocalBootControl({
    pending: () => bootGate,
    syncIdentity: async () => {},
    alignCursor: async () => {},
  });
  let releaseInfo;
  scenario.infoGate = new Promise((resolve) => {
    releaseInfo = resolve;
  });

  const pending = connect();
  // The early boot is still in flight: bootstrap must wait, not fire /api/info.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(order.includes('info'), false, 'early boot 未完成时不发 /api/info');

  tap.setLocalReadProvider(fake.provider);
  releaseBoot();
  // `/api/info` is now held on its gate: the local rows must already be on
  // screen (in the store) while the network page has not answered.
  for (let i = 0; i < 50 && !order.includes('info'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.ok(order.includes('local'), '先读本地');
  assert.ok(order.includes('info'), '再发 /api/info');
  assert.ok(order.indexOf('local') < order.indexOf('info'), '本地回填发生在 /api/info 之前');
  const mid = useStore.getState();
  assert.deepEqual(mid.sessionOrder, [SESSION], '本地行在首页返回前先落地');
  assert.equal(mid.sessions[SESSION]?.title, '本地会话');
  assert.equal(mid.sessionsHydrated, true);

  releaseInfo();
  await pending;
  const state = useStore.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.activeSessionId, SESSION);
  // The network page merges over the local row (no duplicate / reset).
  assert.deepEqual(state.sessionOrder, [SESSION]);
  assert.equal(snapshots().length, 0, '本地命中仍然不请求 snapshot');
});

test('6. selectSession local hit propagates has_more; loadOlder refreshes the cursor via snapshot', async () => {
  reset({
    snapshot: {
      ...defaultSnapshot(),
      has_more: true,
      oldest_seq: 5,
      messages: [],
      parts: [],
    },
    olderPages: {
      5: {
        items: [
          {
            id: 'msg_older',
            session: SESSION,
            role: 'user',
            created_at: '2026-12-09T00:00:00.000Z',
          },
        ],
        has_more: false,
        oldest_seq: 1,
      },
    },
  });
  const fake = fakeProvider({
    bundle: localBundle({ has_more: true }),
    persistedSeq: 3,
  });
  tap.setLocalReadProvider(fake.provider);

  useStore.setState({
    server: { server_id: SERVER_ID, version: '0.6.1', protocol: 1, capabilities: [] },
    status: 'connected',
    booted: true,
    visible: true,
    transport: {
      close: () => {},
      transport: {
        request: async () => {
          throw new Error('unused');
        },
      },
    },
    sessions: {
      [SESSION]: {
        id: SESSION,
        title: '本地会话',
        cwd: null,
        model: null,
        status: 'idle',
        created_at: NOW,
        updated_at: NOW,
        pinned_at: null,
        queue_len: 0,
      },
    },
    sessionOrder: [SESSION],
    pinnedIds: [],
    activeSessionId: undefined,
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    historyLoaded: {},
    history: {},
    toasts: [],
    jobs: {},
    jobsLoaded: {},
    queues: {},
    agents: null,
    agentFilter: null,
    selectedProject: null,
  });
  // A real transport is needed for loadOlder's network cursor refresh; make
  // the store's `transport` a tiny NiniClient-shaped stub over fake fetch.
  const transport = useStore.getState().transport;
  transport.transport.request = async (method, requestPath) => {
    calls.push(`${method} ${requestPath}`);
    if (requestPath.includes('/snapshot')) return scenario.snapshot;
    if (requestPath.includes('/messages')) {
      const before = new URLSearchParams(requestPath.split('?')[1] ?? '').get('before');
      return scenario.olderPages?.[before] ?? { items: [], has_more: false, oldest_seq: null };
    }
    return {};
  };

  await useStore.getState().selectSession(SESSION);
  let state = useStore.getState();
  assert.equal(state.history[SESSION]?.hasMore, true, '本地命中保留 has_more');
  assert.equal(state.history[SESSION]?.oldestSeq, null);
  assert.deepEqual(state.messages[SESSION], ['msg_local_1', 'msg_local_2']);

  const added = await useStore.getState().loadOlder(SESSION, { force: true });
  assert.equal(added, 1, '加载到更早的一页');
  state = useStore.getState();
  assert.ok(
    calls.some((line) => line.includes('/snapshot')),
    'oldestSeq 缺失时先用一次 snapshot 学游标',
  );
  assert.ok(
    calls.some((line) => line.includes('/messages') && line.includes('before=5')),
    '再用真实游标 oldest_seq 请求更早页（不是消息 id）',
  );
  assert.ok((state.messages[SESSION] ?? []).includes('msg_older'));
});
