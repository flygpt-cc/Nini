#!/usr/bin/env node
/**
 * P1 桌面/Web 离线只读模式 + P1.5 列表严格本地优先 + P2 server_id 切换提示。
 *
 *   node apps/web/scripts/offline-mode.test.mjs
 *
 * 用真实的编译后 `useStore`（假 fetch / WebSocket / 本地 provider）钉住验收：
 *
 *   1. bootstrap 网络失败 + 本地 provider 有行/有正文 → `offline=true`、
 *      会话列表出现、active 会话正文来自本地、除失败的那次外没有新网络请求、
 *      `sendPrompt` 被拒绝（`failed`）且不崩溃、不产生请求；
 *   2. 网络失败 + 本地无行（或无法打开本地层 / 没有 provider）→ `offline`
 *      保持 false、`status==='error'`、`transport===null`（ConnectPage 条件成立）；
 *   3. 离线后 `retryOffline()` 成功 → `offline=false`、会话合并网络页、可正常发送；
 *   4. `server_id` 切换 → `localColdStart.syncIdentity` 报告旧库 id、store 用
 *      `notify` 提示一次（中英文文案），旧本地层只关闭不删除；
 *   5. 静态门禁：`App.tsx` 在 `offline && !transport` 时渲染控制台而不是
 *      ConnectPage/Connecting，`AppLayout` 有离线横幅 + 重试 + 切换连接；
 *   6-8. T1413：鉴权失败（401/403/invalid_token）即使本地有行也不进入离线，
 *      保持 `status='error'` + ConnectPage 路径；`retryOffline()` 命中鉴权失败
 *      退出离线；`offlineFallbackEligible()` 纯函数判定表。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-offline-mode-'));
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
// P2：真实 `localColdStart.syncIdentity` 参与 test 4（旧库关闭/重开）。它拉着
// `localBoot` → sqliteWasm 的动态导入，类型检查需要完整浏览器工程，所以和
// `local-coldstart.test.mjs` 一样用 `--noCheck` 单编到**同一**输出目录：`localTap.js`
// 是同一个文件，store 与 cold-start 共享同一份模块状态（同一 CJS require 缓存）。
execFileSync(
  tscBin,
  [
    path.join(webDir, 'src/lib/localTap.ts'),
    path.join(webDir, 'src/lib/localBoot.ts'),
    path.join(webDir, 'src/lib/shadowFrame.ts'),
    path.join(webDir, 'src/lib/tauriSqlExecutor.ts'),
    path.join(webDir, 'src/lib/localServerId.ts'),
    path.join(webDir, 'src/lib/localColdStart.ts'),
    '--rootDir',
    path.join(webDir, 'src/lib'),
    '--outDir',
    path.join(buildDir, 'apps/web/src/lib'),
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);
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
const NET_SESSION = 'ses_net_2';
const SERVER_ID = 'srv_boot';
const SCOPE = 'direct:http://local';

/** Request router; `scenario` is swapped per test. */
let scenario = {};
const calls = [];
function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
globalThis.fetch = async (url, init) => {
  const parsed = new URL(String(url));
  const method = init?.method ?? 'GET';
  const line = `${method} ${parsed.pathname}${parsed.search}`;
  calls.push(line);
  if (scenario.fail) throw new TypeError('Failed to fetch');
  if (scenario.authStatus) {
    if (scenario.authBody === undefined) {
      return new Response('', {
        status: scenario.authStatus,
        statusText:
          scenario.authText ?? (scenario.authStatus === 403 ? 'Forbidden' : 'Unauthorized'),
      });
    }
    return jsonResponse(scenario.authBody, scenario.authStatus);
  }
  if (parsed.pathname === '/api/info') {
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
      items: scenario.sessions ?? [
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
  if (parsed.pathname === `/api/sessions/${SESSION}/prompt` && method === 'POST') {
    return jsonResponse({ message_id: 'msg_sent_1', delivered: 'turn' });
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
const cold = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/localColdStart.js')).href
);
const boot = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/localBoot.js')).href);
const ids = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/localServerId.js')).href
);
const i18n = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/i18n.js')).href);
const snapshots = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/sessionSnapshot.js')).href
);
const offlineFallback = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/offlineFallback.js')).href
);
// 本测试不落任何真实 sessionStorage；内存层在每个 test 的 reset 里清空。
snapshots.setSessionSnapshotStoreForTest(null);

test.after(async () => {
  useStore.getState().disconnect();
  await boot.stopLocal();
  cold.resetLocalColdStartForTest();
  tap.setLocalReadProvider(null);
  tap.setLocalBootControl(null);
  tap.detachLocalTap();
  rmSync(outDir, { recursive: true, force: true });
});

/* --------------------------------------------------------------- helpers */

async function reset(next = {}) {
  useStore.getState().disconnect();
  await boot.stopLocal();
  calls.length = 0;
  FakeWebSocket.instances = [];
  scenario = next;
  tap.setLocalReadProvider(null);
  tap.setLocalBootControl(null);
  tap.detachLocalTap();
  // T656 快照（内存层）不属于下一个用例：不清会让上个用例的列表提前画出来。
  snapshots.clearSessionSnapshot();
  storageMap.clear();
  storageMap.set(
    'nini.web.connection',
    JSON.stringify({ mode: 'direct', baseUrl: 'http://local', token: 't' }),
  );
  // 最后装回真实的 cold-start 控制 seam（test 4 要走真实 syncIdentity）。
  cold.resetLocalColdStartForTest();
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

function fakeProvider({ bundle = undefined, sessions = [LOCAL_ROW], fail = false } = {}) {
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
      status: { open: true, database_name: 'nini-client-test', persisted_seq: 0 },
    },
  };
}

/* ----------------------------------------------------------- P2 fake layer */

function fakeComposition() {
  const callsRec = { imports: 0, layers: [], scopes: [], anchors: [], closed: 0, options: [] };
  const module = {
    createLocalWebLayer: (options) => {
      callsRec.options.push(options);
      callsRec.scopes.push(options.scope?.server_id ?? null);
      callsRec.anchors.push(options.anchorSeq ?? 0);
      let opened = false;
      let persisted = options.anchorSeq ?? 0;
      const layer = {
        databaseName: `nini-client-${options.scope?.account_key ?? 'x'}`,
        get status() {
          return {
            mode: 'local',
            open: opened,
            database_name: layer.databaseName,
            applied_seq: persisted,
            persisted_seq: persisted,
          };
        },
        open: async () => {
          opened = true;
          return layer.status;
        },
        close: async () => {
          opened = false;
          callsRec.closed += 1;
        },
        feed: async () => 'applied',
        readSessions: async () => [],
        readSession: async () => undefined,
        writeSession: async () => 0,
      };
      callsRec.layers.push(layer);
      return layer;
    },
    createStorage: (databaseName) => ({ databaseName }),
    sha256Hex: (text) => `key:${text}`,
  };
  return { calls: callsRec, module };
}

function bootInput({ composition }) {
  return {
    store: fakeLocalStorage,
    boot: {
      loadModule: async () => {
        composition.calls.imports += 1;
        return composition.module;
      },
      hasIndexedDb: () => true,
      wasm: null,
      lifecycle: null,
      warn: () => {},
      now: () => NOW,
    },
  };
}

/* ================================================================== tests */

test('1. network failure + local rows/body → offline read-only console, no extra network', async () => {
  await reset({ fail: true });
  const fake = fakeProvider({ sessions: [LOCAL_ROW], bundle: localBundle() });
  tap.setLocalReadProvider(fake.provider);

  await connect();

  const state = useStore.getState();
  assert.equal(state.offline, true, '进入离线只读模式');
  assert.equal(state.status, 'error');
  assert.equal(state.transport, null);
  assert.equal(state.mode, 'live', '页面布局依赖 mode');
  assert.equal(state.connectionMode, 'direct', 'connectionMode 从 config 来');
  assert.equal(state.scope, SCOPE);
  assert.equal(state.booted, true, 'booted 视为已 boot');

  // 会话列表来自本地
  assert.deepEqual(state.sessionOrder, [SESSION]);
  assert.equal(state.sessions[SESSION]?.title, '本地会话');
  assert.equal(state.activeSessionId, SESSION);
  assert.equal(state.sessionsHydrated, true);

  // active 会话正文来自本地，且一次落好（没有「切了但空」）
  assert.deepEqual(state.messages[SESSION], ['msg_local_1', 'msg_local_2']);
  assert.equal(state.historyLoaded[SESSION], true);
  assert.equal(state.history[SESSION]?.loading, false);
  assert.equal(state.history[SESSION]?.hasMore, false);
  const firstPartId = state.parts['msg_local_1']?.[0];
  assert.ok(firstPartId, '本地 part 已落到 partById 索引里');
  assert.equal(state.partById[firstPartId].type, 'text');
  assert.equal(state.partById[firstPartId].text, '本地问题');

  // 网络：只有失败的那次 /api/info，离线后不新增任何请求
  assert.ok(calls.length >= 1, '失败的那次请求发生过');
  assert.ok(
    calls.every((line) => line.includes('/api/info')),
    `离线不得发其他网络请求：${JSON.stringify(calls)}`,
  );
  const beforeSend = calls.length;
  const outcome = await useStore.getState().sendPrompt('离线写入');
  assert.equal(outcome, 'failed', '离线时 sendPrompt 被拒绝');
  assert.equal(calls.length, beforeSend, 'sendPrompt 离线不产生请求');
  const after = useStore.getState();
  assert.equal(after.offline, true);
  assert.equal(after.messages[SESSION].length, 2, '被拒绝的写入不污染转录');
  assert.equal(FakeWebSocket.instances.length, 0, '离线不开事件流');
});

test('2. network failure + empty/unavailable local layer → ConnectPage conditions stay', async () => {
  // (a) 本地库有行但为空
  await reset({ fail: true });
  tap.setLocalReadProvider(fakeProvider({ sessions: [], bundle: undefined }).provider);
  await connect();
  let state = useStore.getState();
  assert.equal(state.offline, false, '本地没有行不进入离线');
  assert.equal(state.status, 'error');
  assert.equal(state.transport, null, 'ConnectPage 条件：error && !transport && !offline');
  assert.ok(state.error, '错误保留');
  assert.deepEqual(state.sessionOrder, []);

  // (b) 本地层读失败（无法打开/读取）
  await reset({ fail: true });
  tap.setLocalReadProvider(fakeProvider({ sessions: [], bundle: undefined, fail: true }).provider);
  await connect();
  state = useStore.getState();
  assert.equal(state.offline, false, '本地层不可用不进入离线');
  assert.equal(state.status, 'error');
  assert.equal(state.transport, null);

  // (c) 完全没有本地 provider（首装 / 本地层关闭）
  await reset({ fail: true });
  const startedAt = Date.now();
  await connect();
  const elapsed = Date.now() - startedAt;
  state = useStore.getState();
  assert.equal(state.offline, false, '首装不进入离线');
  assert.equal(state.status, 'error');
  assert.equal(state.transport, null);
  assert.deepEqual(state.sessionOrder, []);
  assert.ok(elapsed < 1000, `无 pending boot 时离线判定不额外等待（elapsed=${elapsed}ms）`);
});

test('3. retryOffline() success → offline=false, network page merges, send works', async () => {
  await reset({ fail: true });
  const fake = fakeProvider({ sessions: [LOCAL_ROW], bundle: localBundle() });
  tap.setLocalReadProvider(fake.provider);
  await connect();
  assert.equal(useStore.getState().offline, true, '先进入离线');

  // 服务恢复；网络页带一行新的会话 + 更新后的当前会话标题
  scenario.fail = false;
  scenario.sessions = [
    {
      id: SESSION,
      title: '网络会话',
      cwd: null,
      status: 'idle',
      agent: 'nini',
      engine: 'nini',
      queue_len: 0,
      created_at: NOW,
      updated_at: NOW,
      pinned: [],
    },
    {
      id: NET_SESSION,
      title: '网络新会话',
      cwd: null,
      status: 'idle',
      agent: 'nini',
      engine: 'nini',
      queue_len: 0,
      created_at: NOW,
      updated_at: NOW,
      pinned: [],
    },
  ];
  const beforeRetry = calls.length;
  await useStore.getState().retryOffline();

  const state = useStore.getState();
  assert.equal(state.offline, false, '重试成功退出离线');
  assert.equal(state.status, 'connected');
  assert.ok(state.transport, 'transport 已建立');
  assert.equal(state.mode, 'live');
  assert.equal(state.connectionMode, 'direct');
  assert.ok(
    calls.slice(beforeRetry).some((line) => line.includes('/api/info')),
    '重试走了正常 bootstrap（/api/info）',
  );
  assert.ok(
    calls.slice(beforeRetry).some((line) => line.includes('/api/sessions')),
    '重试拉了网络首页',
  );

  // 本地行与网络页合并（不是 reset）
  assert.ok(state.sessionOrder.includes(SESSION), '本地已有会话保留');
  assert.ok(state.sessionOrder.includes(NET_SESSION), '网络页的新会话合入');
  assert.equal(state.sessions[NET_SESSION]?.title, '网络新会话');
  assert.equal(state.sessions[SESSION]?.title, '网络会话', '网络真值覆盖本地旧标题');
  assert.equal(state.activeSessionId, SESSION);

  // 恢复后可正常发送
  const beforeSend = calls.length;
  const outcome = await useStore.getState().sendPrompt('恢复后发送');
  assert.equal(outcome, 'sent');
  assert.ok(
    calls.slice(beforeSend).some((line) => line.startsWith(`POST /api/sessions/${SESSION}/prompt`)),
    '发送走正常 prompt 接口',
  );
});

test('4. server_id switch → one notice (zh/en), old local layer closed but not deleted', async () => {
  await reset();
  const composition = fakeComposition();
  const { boot: bootDeps } = bootInput({ composition });
  // 上次连的是另一台服务（缓存 server_id = srv_old）
  ids.rememberServerId(SCOPE, 'srv_old', fakeLocalStorage);
  const early = await cold.earlyLocalBoot({
    scope: SCOPE,
    store: fakeLocalStorage,
    boot: bootDeps,
  });
  assert.equal(early?.status, 'running', '按缓存 id 提前开库');
  assert.deepEqual(composition.calls.scopes, ['srv_old']);

  // 这次 /api/info 返回另一台服务 srv_new
  scenario.serverId = 'srv_new';
  // last_seq=0 让 alignCursor 不额外重开（本用例只观测 identity 切换那一次）。
  scenario.snapshot = { ...defaultSnapshot(), last_seq: 0 };
  await connect();

  const state = useStore.getState();
  assert.equal(state.status, 'connected');
  const zhCopy = '已切换数据源：本地缓存属于另一个服务（旧缓存未删除）';
  assert.equal(i18n.MESSAGES['local.serverSwitch'].zh, zhCopy);
  assert.ok(i18n.MESSAGES['local.serverSwitch'].en.trim());
  i18n.setLang('en');
  assert.notEqual(i18n.t('local.serverSwitch'), zhCopy, '英文文案存在');
  assert.match(i18n.t('local.serverSwitch'), /another service/i);
  i18n.setLang('zh');

  const notices = state.toasts.filter((item) => item.text === zhCopy);
  assert.equal(notices.length, 1, '切换提示只出现一次');
  assert.equal(notices[0].kind, 'info');

  // 旧库只关闭不删除：两次 create 的层都还在记录里，库名不同。
  assert.deepEqual(composition.calls.scopes, ['srv_old', 'srv_new'], '缓存 id ≠ /api/info → 重开');
  assert.equal(composition.calls.closed, 1, '旧层被关闭');
  assert.equal(composition.calls.layers.length, 2, '旧本地库未被删除');
  assert.notEqual(
    composition.calls.layers[0].databaseName,
    composition.calls.layers[1].databaseName,
  );
  assert.equal(ids.readCachedServerId(SCOPE, fakeLocalStorage), 'srv_new', '缓存更新为真实 id');
  assert.equal(boot.localBootIdentity()?.serverId, 'srv_new');
});

test('5. static gates: App keeps console when offline; AppLayout has banner + retry + switch', () => {
  const app = readFileSync(path.join(webDir, 'src/App.tsx'), 'utf8');
  assert.match(app, /const offline = useStore\(\(state\) => state\.offline\)/);
  assert.match(app, /status === 'error' && !transport && !offline\) return <ConnectPage \/>/);
  assert.match(app, /if \(!offline && \(!transport \|\| status === 'idle'/);

  const layout = readFileSync(path.join(webDir, 'src/components/AppLayout.tsx'), 'utf8');
  assert.match(layout, /data-testid="offline-banner"/);
  assert.match(layout, /retryOffline\(\)/);
  assert.match(layout, /data-testid="offline-switch"/);
  assert.match(layout, /app\.offlineBanner\.title/);
  assert.match(layout, /app\.offlineBanner\.detail/);
  assert.match(layout, /app\.offlineBanner\.retry/);
  assert.match(layout, /app\.offlineBanner\.switch/);

  // 离线横幅文案齐全（zh + en）
  for (const key of [
    'app.offlineBanner.title',
    'app.offlineBanner.detail',
    'app.offlineBanner.retry',
    'app.offlineBanner.switch',
  ]) {
    assert.ok(i18n.MESSAGES[key]?.zh?.trim(), `${key} 缺中文`);
    assert.ok(i18n.MESSAGES[key]?.en?.trim(), `${key} 缺英文`);
  }
  assert.match(i18n.MESSAGES['app.offlineBanner.title'].zh, /离线模式/);
  assert.match(i18n.MESSAGES['app.offlineBanner.detail'].zh, /仅显示本地已同步的会话/);
  assert.match(i18n.MESSAGES['app.offlineBanner.detail'].zh, /正文仅限打开过的会话/);
});

test('6. T1413 auth failure (401/403/invalid_token) never enters offline even with local rows', async () => {
  const cases = [
    {
      name: '401 JSON unauthorized',
      scenario: { authStatus: 401, authBody: { code: 'unauthorized', message: 'Unauthorized' } },
      expectCode: 'unauthorized',
    },
    {
      name: '401 empty body (SDK maps to unauthorized)',
      scenario: { authStatus: 401, authBody: undefined },
      expectCode: 'unauthorized',
    },
    {
      name: '401 invalid_token',
      scenario: {
        authStatus: 401,
        authBody: { code: 'invalid_token', message: 'invalid client token' },
      },
      expectCode: 'invalid_token',
    },
    {
      name: '403 empty body',
      scenario: { authStatus: 403, authBody: undefined },
      expectCode: 'http_403',
    },
  ];
  for (const item of cases) {
    await reset(item.scenario);
    const fake = fakeProvider({ sessions: [LOCAL_ROW], bundle: localBundle() });
    tap.setLocalReadProvider(fake.provider);
    await connect();
    const state = useStore.getState();
    assert.equal(state.offline, false, `${item.name}: auth failure must not enter offline`);
    assert.equal(state.status, 'error', `${item.name}: status stays error`);
    assert.equal(state.transport, null, `${item.name}: transport cleared`);
    assert.equal(state.mode, null, `${item.name}: no layout mode (ConnectPage path)`);
    assert.equal(state.connectionMode, null, `${item.name}: no connectionMode`);
    assert.equal(state.errorCode, item.expectCode, `${item.name}: error code kept`);
    assert.ok(state.error, `${item.name}: error message kept for ConnectPage`);
  }
});

test('7. T1413 retryOffline() hitting auth failure leaves offline and keeps ConnectPage error', async () => {
  await reset({ fail: true });
  const fake = fakeProvider({ sessions: [LOCAL_ROW], bundle: localBundle() });
  tap.setLocalReadProvider(fake.provider);
  await connect();
  assert.equal(useStore.getState().offline, true, '先网络失败进入离线');

  // Service comes back but the token is still wrong → retry must not stay offline.
  scenario.fail = false;
  scenario.authStatus = 401;
  scenario.authBody = { code: 'unauthorized', message: 'Unauthorized' };
  await useStore.getState().retryOffline();

  const state = useStore.getState();
  assert.equal(state.offline, false, '鉴权失败退出离线');
  assert.equal(state.status, 'error');
  assert.equal(state.transport, null);
  assert.equal(state.mode, null, 'ConnectPage 条件：无 mode');
  assert.equal(state.errorCode, 'unauthorized');
  assert.ok(state.error, '错误文案保留');
});

test('8. T1413 offlineFallbackEligible() pure predicate table', () => {
  const eligible = offlineFallback.offlineFallbackEligible;
  assert.equal(typeof eligible, 'function');
  // auth failures → false
  for (const input of [
    { code: 'unauthorized' },
    { code: 'invalid_token' },
    { code: 'http_401' },
    { code: 'http_403' },
    { code: 'forbidden' },
    { code: 'permission_denied' },
    { code: 'host_only' },
    { code: 'UNAUTHORIZED' },
    { status: 401 },
    { status: 403 },
    { message: 'HTTP 401' },
    { message: '401 Unauthorized' },
    { statusDetail: '403 Forbidden' },
    { message: 'invalid token' },
    { message: 'Token 已被轮换' },
    { error: Object.assign(new Error('Unauthorized'), { status: 401, code: 'unauthorized' }) },
  ]) {
    assert.equal(
      eligible(input),
      false,
      `auth failure must be ineligible: ${JSON.stringify(input)}`,
    );
  }
  // reachability failures / unknown → true
  for (const input of [
    {},
    { code: 'network_error' },
    { code: 'timeout' },
    { status: 0 },
    { status: 502 },
    { message: 'Failed to fetch' },
    { message: 'connect ECONNREFUSED 127.0.0.1:4312' },
    { error: Object.assign(new Error('Failed to fetch'), { status: 0, code: 'network_error' }) },
  ]) {
    assert.equal(
      eligible(input),
      true,
      `reachability failure stays eligible: ${JSON.stringify(input)}`,
    );
  }
});
