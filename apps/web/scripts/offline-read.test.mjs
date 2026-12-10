#!/usr/bin/env node
/**
 * 断网可读 —— T588 里「断网可读」缺的那条证据。
 *
 *   node apps/web/scripts/offline-read.test.mjs
 *
 * 场景（两层，缺一不可）：
 *
 *   A. **本地数据层**（`@nini/client-data`，真实读写路径）
 *      在线时把该会话的 `messages` / `parts` 通过 `layer.feed()`（＝app 收到的
 *      协议帧 → applier → write-behind）落到本地库；然后「断网」＝
 *      `fetch` 与 `WebSocket` 全部抛错、没有任何 transport；
 *      **冷句柄**重开同一个库，`loadSession()` 读出的消息与断网前逐条一致，
 *      且整段过程 **0 次网络调用**。
 *
 *   B. **store 层**（`apps/web/src/store/useStore.ts`，驱动真实 action）
 *      store 里已有该会话的缓存（`messages` / `parts` / `historyLoaded`），
 *      transport 的每个请求都 reject；`selectSession()` 之后消息不变、
 *      `history[id].loading === false`（不是「加载中」假象）、**没有发起任何
 *      snapshot / messages 读**。
 *
 * 两条「必须能红」：
 *
 *   - 本地库里**没有**该会话时，同样的 `loadSession()` 必须是 `undefined`
 *     （＝需同步），绝不能是 `{ messages: [], parts: [] }` 这种「假装成功」；
 *   - store 里**没有**缓存时，同样的 `selectSession()` 必须留下「没读到」的
 *     状态（`messages` 空、`historyLoaded` 未置位）并给出失败提示，不能表现为
 *     一个有内容的首屏。
 *
 * A 的写路径不另造：帧的形状、applier、write-behind 都是产品里那一条；
 * 测试只注入 `storage` 工厂（`fake-indexeddb` 替身），和 `shadow-boot.*` 一致。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { installWatchdog } from '../../../packages/nini-client-data/scripts/_watchdog.mjs';
import { buildPackage } from '../../../packages/nini-client-data/scripts/_build.mjs';
import { createFakeIndexedDB } from '../../../packages/nini-client-data/scripts/fake-indexeddb.mjs';

installWatchdog();

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ------------------------------------------------------- build: the store */

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-offline-read-'));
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
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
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

// The emitted JS keeps the bare `@nini/sdk-ts` specifier (the tsconfig `paths`
// mapping is type-only), so point it at the compiled SDK inside the build tree
// — the same seam `midturn-delivery.test.mjs` uses.
const sdkOut = path.join(buildDir, 'packages/nini-sdk-ts/src/index.js');
const rewriteSdkSpecifier = (dir) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      rewriteSdkSpecifier(full);
      continue;
    }
    if (!entry.endsWith('.js')) continue;
    const source = readFileSync(full, 'utf8');
    if (!source.includes('@nini/sdk-ts')) continue;
    writeFileSync(full, source.split('"@nini/sdk-ts"').join(JSON.stringify(sdkOut)));
  }
};
rewriteSdkSpecifier(path.join(buildDir, 'apps'));

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);

/* ------------------------------------------------- build: the data layer */

const clientDataDir = buildPackage();
const clientData = await import(pathToFileURL(path.join(clientDataDir, 'index.js')).href);

test.after(() => {
  rmSync(clientDataDir, { recursive: true, force: true });
  rmSync(outDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ utils */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const NOW = '2026-12-10T00:00:00.000Z';
const SCOPE = { server_id: 'srv_offline', user_id: 'web', account_key: 'offline' };
const SESSION = 'ses_1';
const OTHER_SESSION = 'ses_absent';

/** The frames the console receives for one tiny conversation. */
function frames() {
  return [
    {
      v: 1,
      seq: 0,
      ts: NOW,
      type: 'server.hello',
      session: null,
      data: { server_id: SCOPE.server_id, version: '1.0.0', protocol: 1 },
    },
    {
      v: 1,
      seq: 1,
      ts: NOW,
      type: 'session.created',
      session: null,
      data: {
        session: {
          id: SESSION,
          title: '断网也能读',
          status: 'idle',
          created_at: NOW,
          updated_at: NOW,
          pinned_at: null,
        },
      },
    },
    {
      v: 1,
      seq: 2,
      ts: NOW,
      type: 'message.created',
      session: SESSION,
      data: { message: { id: 'msg_1', session: SESSION, role: 'user', created_at: NOW } },
    },
    {
      v: 1,
      seq: 3,
      ts: NOW,
      type: 'part.updated',
      session: SESSION,
      data: { message_id: 'msg_1', part: { id: 'prt_1', type: 'text', ordinal: 0, text: '离线也能看到' } },
    },
    {
      v: 1,
      seq: 4,
      ts: NOW,
      type: 'message.created',
      session: SESSION,
      data: { message: { id: 'msg_2', session: SESSION, role: 'assistant', created_at: NOW } },
    },
    {
      v: 1,
      seq: 5,
      ts: NOW,
      type: 'part.updated',
      session: SESSION,
      data: { message_id: 'msg_2', part: { id: 'prt_2', type: 'text', ordinal: 0, text: '这是本地库里的回答' } },
    },
    {
      v: 1,
      seq: 6,
      ts: NOW,
      type: 'part.updated',
      session: SESSION,
      data: {
        message_id: 'msg_2',
        part: { id: 'prt_3', type: 'tool', ordinal: 1, tool: { call_id: 'call_1', name: 'bash' }, state: { status: 'ok' } },
      },
    },
  ];
}

/** What the first screen shows: message ids in order + part ids/text per message. */
function transcriptOf(bundle) {
  return bundle.messages.map((message) => ({
    id: message.id,
    role: message.role,
    parts: bundle.parts
      .filter((part) => part.message_id === message.id)
      .map((part) => `${part.id}:${part.type}:${part.text ?? ''}`),
  }));
}

/**
 * Run `fn` with the network hard-down: `fetch` and `WebSocket` throw, and every
 * call is counted. A local read that touches either of them is a failure, and
 * the count is the evidence that it did not.
 */
async function withNetworkDown(fn) {
  const savedFetch = globalThis.fetch;
  const savedWebSocket = globalThis.WebSocket;
  const calls = [];
  globalThis.fetch = (...args) => {
    calls.push(['fetch', String(args[0])]);
    throw new Error('offline: fetch disabled');
  };
  globalThis.WebSocket = class OfflineWebSocket {
    constructor(url) {
      calls.push(['websocket', String(url)]);
      throw new Error('offline: websocket disabled');
    }
  };
  try {
    return { value: await fn(), calls };
  } finally {
    globalThis.fetch = savedFetch;
    globalThis.WebSocket = savedWebSocket;
  }
}

/* ============================================================== A. data layer */

test('A. 断网可读：本地库里的 messages/parts 在 fetch/WS 全挂时逐条读回，且 0 次网络调用', async () => {
  const factory = createFakeIndexedDB();
  const openLayer = () =>
    clientData.createWebDataLayer({
      scope: SCOPE,
      dataLayer: 'shadow',
      nowIso: () => NOW,
      storage: (databaseName) => new clientData.IndexedDbStorage({ factory, databaseName }),
      // Node has no Web Locks / BroadcastChannel: no cross-tab wiring in tests.
      crossTab: false,
    });

  /* 1. 在线：帧走产品的那条写路径，落进本地库。 */
  const online = openLayer();
  await online.start();
  for (const frame of frames()) await online.feed(frame);
  // write-behind 的批次窗口是 200ms（`WRITE_BEHIND_DEFAULTS.intervalMs`）。
  await sleep(320);
  const beforeOffline = await online.storage.for(clientData.HOST0).loadSession(SESSION);
  await online.stop();

  assert.ok(beforeOffline, 'the online read must produce a bundle');
  assert.deepEqual(
    beforeOffline.messages.map((message) => message.id),
    ['msg_1', 'msg_2'],
  );
  assert.deepEqual(
    beforeOffline.parts.map((part) => part.id).sort(),
    ['prt_1', 'prt_2', 'prt_3'],
  );
  const expected = transcriptOf(beforeOffline);

  /* 2. 断网：新句柄重开同一个库（冷启动），整段 fetch / WebSocket 都是抛错桩。 */
  const { value: afterOffline, calls } = await withNetworkDown(async () => {
    const layer = openLayer();
    await layer.start();
    const bundle = await layer.storage.for(clientData.HOST0).loadSession(SESSION);
    await layer.stop();
    return bundle;
  });

  assert.deepEqual(calls, [], `the local read must not touch the network (touched: ${JSON.stringify(calls)})`);
  assert.ok(afterOffline, 'the offline read must still produce a bundle');
  assert.deepEqual(
    transcriptOf(afterOffline),
    expected,
    'offline transcript must match the online one row for row',
  );
  // Strictest form: the whole bundle, not just the visible text.
  assert.deepEqual(afterOffline, beforeOffline, 'offline bundle must equal the online one field for field');
  assert.equal(afterOffline.session?.title, '断网也能读');
  console.log(
    `[断网] loadSession(${SESSION}) 断网前 = 断网后：` +
      `${afterOffline.messages.length} messages / ${afterOffline.parts.length} parts · 网络调用 ${calls.length} 次`,
  );
});

test('A-red. 本地库里没有该会话时，同样的读是 undefined（需同步），不是空成功', async () => {
  const factory = createFakeIndexedDB();
  // 一个从未写过的库：断网时它只能如实回答「我没有」。
  const layer = clientData.createWebDataLayer({
    scope: { ...SCOPE, account_key: 'offline-empty' },
    dataLayer: 'shadow',
    nowIso: () => NOW,
    storage: (databaseName) => new clientData.IndexedDbStorage({ factory, databaseName }),
    crossTab: false,
  });
  await layer.start();

  const { value: missing, calls } = await withNetworkDown(() =>
    layer.storage.for(clientData.HOST0).loadSession(OTHER_SESSION),
  );
  await layer.stop();

  assert.deepEqual(calls, [], 'still no network');
  assert.equal(missing, undefined, 'a session the local DB never saw must read as undefined (需同步)');
  assert.notDeepEqual(
    missing,
    { messages: [], parts: [] },
    'an empty bundle would be "fake success" — the caller could not tell it from a real empty session',
  );
  console.log('[断网] 本地无数据 → loadSession 返回 undefined（需同步），不是 { messages: [], parts: [] }');
});

/* ==================================================================== B. store */

/** A transport that is "the network is down": every call rejects. */
function offlineClient(log) {
  const fail = (what) => async () => {
    log.push(what);
    throw new Error('断网');
  };
  return {
    transport: {
      request: async (method, pathName) => {
        log.push(`${method} ${pathName}`);
        throw new Error('断网');
      },
    },
    listMessages: fail('listMessages'),
    listSessions: fail('listSessions'),
  };
}

const CACHED_MESSAGE = {
  id: 'msg_1',
  session: SESSION,
  role: 'user',
  created_at: NOW,
};
const CACHED_PART = { id: 'prt_1', message_id: 'msg_1', type: 'text', text: '离线文案' };

function resetStore({ transport, withCache }) {
  useStore.setState({
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities: [] },
    status: 'offline',
    statusDetail: '已断网',
    booted: true,
    visible: true,
    transport,
    sessions: {
      [SESSION]: {
        id: SESSION,
        title: '断网也能读',
        cwd: '/tmp',
        status: 'idle',
        created_at: NOW,
        updated_at: NOW,
      },
    },
    sessionOrder: [SESSION],
    activeSessionId: SESSION,
    messages: withCache ? { [SESSION]: ['msg_1'] } : {},
    messageById: withCache ? { msg_1: CACHED_MESSAGE } : {},
    parts: withCache ? { msg_1: ['prt_1'] } : {},
    partById: withCache ? { prt_1: CACHED_PART } : {},
    historyLoaded: withCache ? { [SESSION]: true } : {},
    history: withCache ? { [SESSION]: { hasMore: false, oldestSeq: 0, loading: false } } : {},
    toasts: [],
    jobs: {},
    jobsLoaded: {},
    queues: {},
    gitProbe: null,
    gitStatus: null,
  });
}

test('B. 断网 + 有缓存：selectSession 不重新读、消息不变、没有「加载中」假象', async () => {
  const log = [];
  resetStore({ transport: offlineClient(log), withCache: true });

  // Another session was open; switching back is the "打开一个断网会话" path.
  useStore.setState({ activeSessionId: 'ses_other' });
  await useStore.getState().selectSession(SESSION);

  const state = useStore.getState();
  assert.deepEqual(state.messages[SESSION], ['msg_1'], 'cached message order must survive');
  assert.deepEqual(state.messageById.msg_1, CACHED_MESSAGE);
  assert.deepEqual(state.parts.msg_1, ['prt_1']);
  assert.deepEqual(state.partById.prt_1, CACHED_PART);
  assert.equal(state.historyLoaded[SESSION], true, 'the page is loaded, not "to be synced"');
  assert.equal(state.history[SESSION].loading, false, 'no spinner: loading must be false');

  const historyReads = log.filter((entry) => /\/snapshot|\/messages/.test(entry));
  assert.deepEqual(historyReads, [], `a loaded session must not re-read history offline (got ${JSON.stringify(log)})`);
  console.log(
    `[断网-store] 有缓存：messages=${state.messages[SESSION].length} · historyLoaded=${state.historyLoaded[SESSION]} · ` +
      `loading=${state.history[SESSION].loading} · history 读请求 ${historyReads.length} 次`,
  );
});

test('B-red. 断网 + 无缓存：selectSession 留下「需同步」，不假装读到了内容', async () => {
  const log = [];
  resetStore({ transport: offlineClient(log), withCache: false });

  await useStore.getState().selectSession(SESSION);

  const state = useStore.getState();
  assert.equal(state.messages[SESSION], undefined, 'there is nothing to show and the store must say so');
  assert.equal(state.historyLoaded[SESSION], undefined, 'not loaded ⇒ the next online open must read it');
  assert.equal(state.history[SESSION], undefined, 'no fake empty page (no "loading: false, hasMore: false" stub)');
  assert.deepEqual(state.parts, {}, 'no parts invented either');

  const failed = state.toasts.filter((toast) => /加载会话失败/.test(toast.text));
  assert.equal(failed.length, 1, `one readable failure line, got ${JSON.stringify(state.toasts)}`);
  console.log(
    `[断网-store] 无缓存：messages=${String(state.messages[SESSION])} · historyLoaded=${String(
      state.historyLoaded[SESSION],
    )} · toast=${JSON.stringify(failed[0].text)}`,
  );
});
