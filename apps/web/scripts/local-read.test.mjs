#!/usr/bin/env node
/**
 * Web 本地读路径（片 1）—— 能在 node 里证明的那部分。
 *
 *   node apps/web/scripts/local-read.test.mjs
 *
 * 三层证据，缺一不可：
 *
 *   A. **boot**（`src/lib/localBoot.ts` + `src/lib/localTap.ts`）
 *      - 默认（无配置）→ 会 import 包并开库（`nini-client-*`）；
 *      - `off` / `shadow` → 一次都不 import（开关语义：显式才关）；
 *      - 默认开启但开库失败 → `degraded` + 只 warn 一次。
 *
 *   B. **store**（驱动真实的 `useStore` action，注入假 provider）
 *      - 本地命中 → 列表与会话都来自本地，`/snapshot` **0** 次；
 *      - 本地未命中 → 回落 `hydrate`，且回填（`writeSession`）确实发生；
 *      - 本地层抛错 → 只 warn 一次，读路径仍走旧逻辑（列表/会话照常从网络来）；
 *      - 空库 → 本地不写空列表，列表完全由网络给出（首次安装的行为）。
 *
 *   C. **数据库名隔离**（真实包）
 *      - `nini-client-<key>`（本地）与 `nini-shadow-<key>`（影子）不同名。
 *
 * 不碰 IndexedDB：store 用假 provider；boot 用假 composition。包本身的
 * IndexedDB 行为在 `packages/nini-client-data/scripts/{local-web,composition-web}.test.mjs`。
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

installWatchdog();

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ============================================================ build: store */

const storeOut = mkdtempSync(path.join(os.tmpdir(), 'nini-local-read-'));
const storeBuild = path.join(storeOut, 'build');
const storeTsconfig = path.join(storeOut, 'tsconfig.test.json');
writeFileSync(
  storeTsconfig,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: storeBuild,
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
execFileSync(tscBin, ['-p', storeTsconfig], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(storeBuild, 'node_modules'), 'dir');

// The emitted JS keeps the bare `@nini/sdk-ts` specifier (the tsconfig `paths`
// mapping is type-only), so point it at the compiled SDK inside the build tree.
const sdkOut = path.join(storeBuild, 'packages/nini-sdk-ts/src/index.js');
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
rewriteSdkSpecifier(path.join(storeBuild, 'apps'));

const { useStore } = await import(
  pathToFileURL(path.join(storeBuild, 'apps/web/src/store/useStore.js')).href
);
const tap = await import(pathToFileURL(path.join(storeBuild, 'apps/web/src/lib/localTap.js')).href);

/* ======================================================== build: boot (tsc) */

const bootOut = mkdtempSync(path.join(os.tmpdir(), 'nini-local-boot-'));
execFileSync(
  tscBin,
  [
    path.join(webDir, 'src/lib/localTap.ts'),
    path.join(webDir, 'src/lib/localBoot.ts'),
    path.join(webDir, 'src/lib/shadowFrame.ts'),
    '--rootDir',
    path.join(webDir, 'src/lib'),
    '--outDir',
    bootOut,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    // `localBoot.ts` has an `import type … from '@nini/client-data'`, which a
    // bare `tsc <file>` cannot resolve. Types are checked by `tsc --noEmit`;
    // here only the emitted JS is needed (the type import is erased anyway).
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const boot = await import(pathToFileURL(path.join(bootOut, 'localBoot.js')).href);

/* ============================================================ build: package */

const packageDir = buildPackage();
const pkg = await import(pathToFileURL(path.join(packageDir, 'index.js')).href);

test.after(async () => {
  await boot.stopLocal();
  rmSync(packageDir, { recursive: true, force: true });
  rmSync(bootOut, { recursive: true, force: true });
  rmSync(storeOut, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ helpers */

const NOW = '2026-12-10T00:00:00.000Z';
const SESSION = 'ses_local_1';
const MISSING = 'ses_only_on_server';

/** A `localStorage`-like flag store. `undefined` = nothing configured. */
function flagStore(value) {
  const map = new Map();
  if (value !== undefined) map.set(tap.LOCAL_FLAG_KEY, value);
  return { getItem: (key) => (map.has(key) ? map.get(key) : null) };
}

/** The fake composition root: records imports, opens and the database names. */
function fakeComposition({ failOpen = false } = {}) {
  const calls = { imports: 0, names: [], opens: 0, feeds: [], closed: 0 };
  const layer = {
    databaseName: 'nini-client-from-fake',
    opened: true,
    status: {
      mode: 'local',
      open: true,
      database_name: 'nini-client-from-fake',
      applied_seq: 0,
      persisted_seq: 0,
    },
    open: async () => {
      calls.opens += 1;
      if (failOpen) throw new Error('IndexedDB 打不开');
      return layer.status;
    },
    close: async () => {
      calls.closed += 1;
    },
    feed: async (frame) => {
      calls.feeds.push(frame);
      return 'applied';
    },
    readSessions: async () => [],
    readSession: async () => undefined,
    writeSession: async () => 0,
  };
  return {
    calls,
    module: {
      createLocalWebLayer: (options) => {
        // The boot's storage factory is what carries the layer's own name.
        options.storage?.('nini-client-from-fake');
        return layer;
      },
      createStorage: (databaseName) => {
        calls.names.push(databaseName);
        return {};
      },
      sha256Hex: () => 'a'.repeat(64),
    },
  };
}

function bootDeps(overrides = {}) {
  const composition = overrides.composition ?? fakeComposition();
  const warnings = [];
  return {
    composition,
    warnings,
    deps: {
      serverId: 'srv_local',
      anchorSeq: 7,
      store: flagStore(overrides.flag),
      hasIndexedDb: () => overrides.hasIndexedDb ?? true,
      loadModule: async () => {
        composition.calls.imports += 1;
        return composition.module;
      },
      lifecycle: null,
      warn: (message) => warnings.push(message),
      now: () => NOW,
      ...(overrides.deps ?? {}),
    },
  };
}

/** A fake local provider for the store. Every method is a counted stub. */
function fakeProvider({ sessions = [], bundles = {}, fail = false } = {}) {
  const calls = { readSessions: 0, readSession: [], writeSession: [] };
  return {
    calls,
    provider: {
      readSessions: async () => {
        calls.readSessions += 1;
        if (fail) throw new Error('本地库坏了');
        return sessions;
      },
      readSession: async (id) => {
        calls.readSession.push(id);
        if (fail) throw new Error('本地库坏了');
        return bundles[id];
      },
      writeSession: async (bundle) => {
        calls.writeSession.push(bundle);
        if (fail) throw new Error('本地库坏了');
        return 1;
      },
      status: { open: true, database_name: 'nini-client-test' },
    },
  };
}

const LOCAL_SESSION_ROW = {
  id: SESSION,
  title: '本地库里的会话',
  status: 'idle',
  created_at: NOW,
  updated_at: NOW,
  pinned_at: null,
};

const LOCAL_BUNDLE = {
  session: LOCAL_SESSION_ROW,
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
      text: '来自本地库的问题',
    },
    {
      id: 'prt_local_2',
      message_id: 'msg_local_2',
      session_id: SESSION,
      type: 'text',
      text: '来自本地库的回答',
    },
  ],
};

/** A transport that counts every request and answers snapshots/messages. */
function countingTransport({ fail = false, sessions = [] } = {}) {
  const calls = [];
  const listPage = () => {
    calls.push('GET /api/sessions');
    if (fail) throw new Error('断网');
    // The SDK returns the page as an array carrying non-enumerable extras
    // (`items` **is** the array). `applyPinPage` reads `page.items`, so the fake
    // must install the same descriptor or its rows never merge.
    const page = sessions.slice();
    Object.defineProperties(page, {
      items: { value: page, enumerable: false, configurable: true },
      hasMore: { value: false, enumerable: false, configurable: true },
      nextBefore: { value: null, enumerable: false, configurable: true },
    });
    return page;
  };
  const transport = {
    transport: {
      request: async (method, requestPath) => {
        calls.push(`${method} ${requestPath}`);
        if (fail) throw new Error('断网');
        if (requestPath.includes('/snapshot')) {
          return {
            session: {
              id: SESSION,
              title: '服务端的会话',
              status: 'idle',
              created_at: NOW,
              updated_at: NOW,
            },
            messages: [
              { id: 'msg_remote_1', session: SESSION, role: 'user', created_at: NOW },
              { id: 'msg_remote_2', session: SESSION, role: 'assistant', created_at: NOW },
            ],
            parts: [
              { id: 'prt_remote_1', message_id: 'msg_remote_1', text: '服务端问题', type: 'text' },
              { id: 'prt_remote_2', message_id: 'msg_remote_2', text: '服务端回答', type: 'text' },
            ],
            last_seq: 12,
            has_more: false,
            oldest_seq: 1,
          };
        }
        if (requestPath.includes('/messages')) {
          return { messages: [], parts: [], has_more: false, oldest_seq: null };
        }
        return [];
      },
    },
    listSessions: async () => listPage(),
    listMessages: async () => ({ messages: [], parts: [], has_more: false, oldest_seq: null }),
  };
  return { calls, transport, snapshots: () => calls.filter((line) => line.includes('/snapshot')) };
}

function resetStore({ transport = null, sessions = false } = {}) {
  useStore.setState({
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities: [] },
    status: transport ? 'connected' : 'offline',
    statusDetail: undefined,
    booted: true,
    visible: true,
    transport,
    sessions: sessions
      ? {
          [SESSION]: {
            id: SESSION,
            title: '本地库里的会话',
            cwd: null,
            model: null,
            status: 'idle',
            created_at: NOW,
            updated_at: NOW,
            pinned_at: null,
            queue_len: 0,
          },
        }
      : {},
    sessionOrder: sessions ? [SESSION] : [],
    pinnedIds: [],
    activeSessionId: sessions ? SESSION : undefined,
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    historyLoaded: {},
    history: {},
    sessionsHydrated: false,
    sessionHasMore: false,
    sessionCursor: null,
    toasts: [],
    jobs: {},
    jobsLoaded: {},
    queues: {},
    agents: null,
    agentFilter: null,
    selectedProject: null,
    gitProbe: null,
    gitStatus: null,
  });
}

function resetTap() {
  tap.setLocalReadProvider(null);
  tap.detachLocalTap();
}

/* ================================================================ A. boot */

test('A1. 默认（无配置）→ 会 import 包并开 nini-client-*', async () => {
  resetTap();
  const { deps, composition, warnings } = bootDeps({ flag: undefined });
  const result = await boot.startLocal(deps);

  assert.equal(result.status, 'running', '默认开启：无配置也要启动本地读');
  assert.equal(composition.calls.imports, 1, '默认路径会动态 import 包');
  assert.equal(composition.calls.opens, 1, '默认路径会开库');
  assert.deepEqual(composition.calls.names, ['nini-client-from-fake']);
  assert.ok(result.databaseName.startsWith('nini-client-'), '本地层只开生产库名');
  assert.deepEqual(warnings, [], '默认启动不应发出警告');
  await boot.stopLocal();
});

test('A2. off（kill switch）→ 不调用 startLocal 的任何一步，零成本', async () => {
  resetTap();
  const { deps, composition } = bootDeps({ flag: 'off' });
  const result = await boot.startLocal(deps);

  assert.deepEqual(result, { status: 'disabled' });
  assert.equal(composition.calls.imports, 0, 'off 不 import 包');
  assert.equal(composition.calls.opens, 0, 'off 不开库');
  assert.equal(tap.localTapArmed(), true, 'armed 只表示开关读取发生在模块加载时（默认 on）');
  assert.equal(tap.localRequested(flagStore('off')), false);
  assert.equal(tap.localRequested(flagStore('shadow')), false, 'shadow 只跑影子，读走旧路径');
  assert.equal(tap.localRequested(flagStore(undefined)), true, '缺省 = 默认开启');
  assert.equal(tap.localRequested(flagStore('local')), true);
  assert.equal(tap.localRequested(flagStore('on')), true, '未文档化的值不改变默认');
});

test('A3. shadow → 本地读关闭（影子层照旧）', async () => {
  resetTap();
  const { deps, composition } = bootDeps({ flag: 'shadow' });
  const result = await boot.startLocal(deps);
  assert.equal(result.status, 'disabled');
  assert.equal(composition.calls.imports, 0);
});

test('A4. 默认开启但开库失败 → degraded + 只 warn 一次，读路径仍正常', async () => {
  resetTap();
  const { deps, warnings } = bootDeps({
    flag: undefined,
    composition: fakeComposition({ failOpen: true }),
  });
  const result = await boot.startLocal(deps);

  assert.equal(result.status, 'degraded');
  assert.equal(result.reason, 'IndexedDB 打不开');
  assert.equal(warnings.length, 1, '失败只 warn 一次');
  assert.equal(tap.localRead(), null, '降级后不暴露读 seam');

  // 读路径仍正常：没有本地 provider，列表与会话完全由网络给出。
  const net = countingTransport();
  resetStore({ transport: net.transport, sessions: true });
  await useStore.getState().refreshSessions({ cache: false });
  await useStore.getState().selectSession(SESSION);
  assert.equal(net.snapshots().length, 1, '降级后照旧 hydrate');
  assert.deepEqual((useStore.getState().messages[SESSION] ?? []).sort(), [
    'msg_remote_1',
    'msg_remote_2',
  ]);

  // 同一个失败不会在每次重连时重复 warn（degraded 记忆到 stopLocal）。
  const again = await boot.startLocal(deps);
  assert.equal(again.status, 'degraded');
  assert.equal(warnings.length, 1, '不重复 warn');
  await boot.stopLocal();
});

/* =============================================================== B. store */

test('B1. 本地命中 → 列表与会话来自本地，/snapshot 0 次', async () => {
  resetTap();
  const fake = fakeProvider({
    sessions: [LOCAL_SESSION_ROW],
    bundles: { [SESSION]: LOCAL_BUNDLE },
  });
  tap.setLocalReadProvider(fake.provider);

  // 网络这次是坏的：能看见内容只能是本地给的。
  const net = countingTransport({ fail: true });
  resetStore({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });
  let state = useStore.getState();
  assert.deepEqual(state.sessionOrder, [SESSION], '列表来自本地库');
  assert.equal(state.sessions[SESSION]?.title, '本地库里的会话');

  await useStore.getState().selectSession(SESSION);
  state = useStore.getState();
  assert.deepEqual(state.messages[SESSION], ['msg_local_1', 'msg_local_2'], '会话来自本地库');
  assert.equal(state.historyLoaded[SESSION], true);
  assert.equal(state.history[SESSION]?.hasMore, false, '本地视图不猜服务端游标');
  assert.equal(net.snapshots().length, 0, '本地命中必须 0 次 /snapshot');
  assert.equal(fake.calls.writeSession.length, 0, '命中不产生回填');
  resetTap();
});

test('B2. 本地未命中 → 回落 hydrate 且回填发生', async () => {
  resetTap();
  const fake = fakeProvider({ sessions: [LOCAL_SESSION_ROW], bundles: {} });
  tap.setLocalReadProvider(fake.provider);

  const net = countingTransport();
  resetStore({ transport: net.transport, sessions: true });

  await useStore.getState().selectSession(SESSION);
  const state = useStore.getState();
  assert.deepEqual(
    [...(state.messages[SESSION] ?? [])].sort(),
    ['msg_remote_1', 'msg_remote_2'],
    '未命中时消息来自服务端',
  );
  assert.equal(net.snapshots().length, 1, '未命中照旧走一次 /snapshot');
  assert.equal(fake.calls.readSession[0], SESSION, '先读本地');
  assert.equal(fake.calls.writeSession.length, 1, 'hydrate 成功后回填本地库');

  const written = fake.calls.writeSession[0];
  assert.equal(written.session?.id, SESSION);
  assert.deepEqual(
    written.messages.map((row) => row.id).sort(),
    ['msg_remote_1', 'msg_remote_2'],
    '回填的是服务端刚给的行',
  );
  assert.ok(
    written.messages.every((row) => row.session_id === SESSION),
    '回填的行必须带 session_id（本地层按它过滤）',
  );
  assert.equal(written.parts.length, 2);
  resetTap();
});

test('B3. 本地层抛错 → 只 warn 一次，读路径走旧逻辑', async () => {
  resetTap();
  const fake = fakeProvider({ fail: true });
  tap.setLocalReadProvider(fake.provider);

  const warns = [];
  const original = console.warn;
  console.warn = (...args) => {
    warns.push(args);
  };
  try {
    const net = countingTransport();
    resetStore({ transport: net.transport, sessions: true });

    await useStore.getState().refreshSessions({ cache: false });
    await useStore.getState().selectSession(SESSION);

    const state = useStore.getState();
    assert.equal(net.snapshots().length, 1, '本地坏了照旧 /snapshot');
    assert.deepEqual(
      [...(state.messages[SESSION] ?? [])].sort(),
      ['msg_remote_1', 'msg_remote_2'],
      '本地坏了读路径仍正常',
    );
    assert.equal(warns.length, 1, '同一个 provider 只 warn 一次（列表 + 会话两次失败）');
    assert.ok(String(warns[0][0]).includes('[nini-local]'));
  } finally {
    console.warn = original;
    resetTap();
  }
});

test('B4. 空库 → 本地不写空列表，首次安装完全由网络给出', async () => {
  resetTap();
  const fake = fakeProvider({ sessions: [], bundles: {} });
  tap.setLocalReadProvider(fake.provider);

  // 首次安装：服务端有会话、本地还没有。
  const net = countingTransport({
    sessions: [
      { id: SESSION, title: '服务端新建的会话', status: 'idle', created_at: NOW, updated_at: NOW },
    ],
  });
  resetStore({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });
  const state = useStore.getState();
  assert.deepEqual(state.sessionOrder, [SESSION], '列表来自网络');
  assert.equal(state.sessions[SESSION]?.title, '服务端新建的会话');
  assert.equal(fake.calls.readSessions, 1, '仍然先问过本地（空）');
  assert.equal(state.sessionsHydrated, true);
  resetTap();
});

test('B5. ensureHistory（重连后的首次打开）也走本地 → 0 次 /snapshot', async () => {
  resetTap();
  const fake = fakeProvider({
    sessions: [LOCAL_SESSION_ROW],
    bundles: { [SESSION]: LOCAL_BUNDLE },
  });
  tap.setLocalReadProvider(fake.provider);

  const net = countingTransport({ fail: true });
  resetStore({ transport: net.transport, sessions: true });

  await useStore.getState().ensureHistory(SESSION);
  const state = useStore.getState();
  assert.deepEqual(state.messages[SESSION], ['msg_local_1', 'msg_local_2']);
  assert.equal(state.historyLoaded[SESSION], true);
  assert.equal(net.snapshots().length, 0);
  resetTap();
});

/* ------------------------------------ B6~B8. 置顶块与行字段对账（T680） */

/** 一行会话（本地库/内存的 `Session` 形状，只写断言用到的字段）。 */
function sessionRowFor(id, updated_at, pinned_at) {
  const row = {
    id,
    title: `会话 ${id}`,
    cwd: null,
    model: null,
    status: 'idle',
    created_at: updated_at,
    updated_at,
    queue_len: 0,
  };
  if (pinned_at !== undefined) row.pinned_at = pinned_at;
  return row;
}

const PINNED_AT = '2026-12-03T09:00:00.000Z';

/**
 * 用户反馈（T680）：另一台客户端取消置顶后，本地库该行已是 `pinned_at: null`，
 * 但内存 `pinnedIds` 整份优先把 id 留在块里 —— 行出现在【置顶】组，行菜单却按行
 * 字段给「置顶」，点一下又 POST 一次置顶。界面对，状态错。
 *
 * 这条用例驱动真实的 `refreshSessions`（无 transport ⇒ 只跑本地首帧）：内存说
 * `ses_local_1` 置顶，本地库这条更新更晚且 `pinned_at: null` ⇒ 对账后必须退出块，
 * 而且不能再出现在 `sessionOrder` 的置顶段。
 */
test('B6. 行 pinned_at:null ⇒ 该 id 退出 pinnedIds 与 sessionOrder 置顶段', async () => {
  resetTap();
  const OTHER = 'ses_local_2';
  const fake = fakeProvider({
    sessions: [
      sessionRowFor(OTHER, '2026-12-02T10:00:00.000Z', PINNED_AT),
      // 本地库：这条已被另一台客户端取消置顶（更新更晚 ⇒ 合并时覆盖内存行）。
      sessionRowFor(SESSION, '2026-12-10T00:00:00.000Z', null),
    ],
  });
  tap.setLocalReadProvider(fake.provider);

  resetStore({ transport: null });
  useStore.setState({
    sessions: {
      [SESSION]: sessionRowFor(SESSION, '2026-12-09T00:00:00.000Z', PINNED_AT),
      [OTHER]: sessionRowFor(OTHER, '2026-12-02T10:00:00.000Z', PINNED_AT),
    },
    // 内存块里两条都在（bug 的起点）。
    pinnedIds: [SESSION, OTHER],
    sessionOrder: [SESSION, OTHER],
    activeSessionId: SESSION,
  });

  await useStore.getState().refreshSessions({ cache: false });
  const state = useStore.getState();
  assert.equal(state.sessions[SESSION].pinned_at, null, '合并后该行确实没有置顶');
  assert.deepEqual(state.pinnedIds, [OTHER], 'null 行必须退出块，真置顶保留');
  assert.equal(state.sessionOrder[0], OTHER, '置顶段只剩真置顶');
  assert.ok(state.sessionOrder.indexOf(SESSION) > 0, '被取消的行走时间线');
  assert.ok(fake.calls.readSessions >= 1, '确实读了本地库');
  resetTap();
});

/**
 * 「缺失」不等于「没置顶」：本地行没有 `pinned_at` 字段时它是**未知**，
 * 只能保持原成员资格 —— 既不新增也不删除（不许因为未知把真置顶丢掉）。
 */
test('B7. 行 pinned_at 缺失 ⇒ 保持原成员资格（不新增、不删除）', async () => {
  resetTap();
  const OTHER = 'ses_local_2';
  const noPinKey = sessionRowFor(SESSION, '2026-12-10T00:00:00.000Z'); // 无 pinned_at
  assert.equal('pinned_at' in noPinKey, false, '本地行确实没有该字段');
  const fake = fakeProvider({
    sessions: [noPinKey, sessionRowFor(OTHER, '2026-12-02T10:00:00.000Z', null)],
  });
  tap.setLocalReadProvider(fake.provider);

  resetStore({ transport: null });
  useStore.setState({
    sessions: {
      [SESSION]: sessionRowFor(SESSION, '2026-12-09T00:00:00.000Z', PINNED_AT),
      [OTHER]: sessionRowFor(OTHER, '2026-12-02T10:00:00.000Z'),
    },
    pinnedIds: [SESSION],
    sessionOrder: [SESSION, OTHER],
    activeSessionId: SESSION,
  });

  await useStore.getState().refreshSessions({ cache: false });
  const state = useStore.getState();
  assert.deepEqual(state.pinnedIds, [SESSION], '未知 ⇒ 保持成员资格');
  assert.equal(state.sessionOrder[0], SESSION, '仍然在置顶段');
  resetTap();

  // 反例：同一个未知行若本来不在块里，也不能因为「未知」被塞进块。
  resetTap();
  const fake2 = fakeProvider({ sessions: [sessionRowFor(SESSION, '2026-12-10T00:00:00.000Z')] });
  tap.setLocalReadProvider(fake2.provider);
  resetStore({ transport: null });
  useStore.setState({ pinnedIds: [], sessionOrder: [], sessions: {} });
  await useStore.getState().refreshSessions({ cache: false });
  assert.deepEqual(useStore.getState().pinnedIds, [], '未知不入块');
  resetTap();
});

/** 真置顶行（内存块为空、本地库有 pinned_at）仍要进块并按 pinned_at 倒序。 */
test('B8. 本地库的置顶行进块，顺序 pinned_at 倒序', async () => {
  resetTap();
  const A = 'ses_pin_a';
  const B = 'ses_pin_b';
  const fake = fakeProvider({
    sessions: [
      sessionRowFor(A, '2026-12-01T00:00:00.000Z', '2026-12-01T09:00:00.000Z'),
      sessionRowFor(B, '2026-12-02T00:00:00.000Z', '2026-12-02T09:00:00.000Z'),
      sessionRowFor(SESSION, '2026-12-10T00:00:00.000Z', null),
    ],
  });
  tap.setLocalReadProvider(fake.provider);
  resetStore({ transport: null });
  useStore.setState({ sessions: {}, pinnedIds: [], sessionOrder: [], sessionsHydrated: false });

  await useStore.getState().refreshSessions({ cache: false });
  const state = useStore.getState();
  assert.deepEqual(state.pinnedIds, [B, A], 'pinned_at 倒序');
  assert.deepEqual(state.sessionOrder.slice(0, 2), [B, A], '顺序落到置顶段');
  resetTap();
});

/* ====================================================== C. 数据库名隔离 */

test('C1. local 与 shadow 的数据库名不同（nini-client-* vs nini-shadow-*）', () => {
  const scope = { server_id: 'srv_1', user_id: 'web', account_key: 'abc123' };
  const local = pkg.localDatabaseName(scope);
  const shadow = pkg.shadowDatabaseName(scope);
  assert.equal(local, 'nini-client-abc123');
  assert.equal(shadow, 'nini-shadow-abc123');
  assert.notEqual(local, shadow, '两个层不能互相污染');

  // 工厂名就是各自的名字：本地层绝不会拿到影子库名。
  assert.equal(pkg.localDatabaseName({ ...scope, account_key: 'zzz' }), 'nini-client-zzz');
  assert.throws(() => pkg.localDatabaseName({ ...scope, account_key: '' }), /account_key/);
});
