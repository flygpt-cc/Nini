#!/usr/bin/env node
/**
 * Web 本地写路径（片 2）—— 能在 node 里证明的那部分。
 *
 *   node apps/web/scripts/local-write.test.mjs
 *
 * 证据分两层，缺一不可：
 *
 *   A. **组合层**（真实包 + 内存 StoragePort）
 *      `packages/nini-client-data` 的 `createLocalWebLayer`，storage 用
 *      `MemoryStorage`（不真开 IndexedDB），证明：
 *        - enqueueWrite 先落临时行、再进 outbox（同一 `nini-client` 库的 outbox store）；
 *        - ackWrite 用服务端 id 换掉临时行，不产生第二行；
 *        - rejectWrite 回滚（消息行消失 / 会话恢复旧值 / 墓碑撤销）；
 *        - 同一 `client_request_id` 两次入队只产生一条本地行（F2 的本地半边）；
 *        - replayPending 按 local_seq 顺序重发，未确认的留在 outbox。
 *
 *   B. **store 层**（驱动真实 `useStore` 的四个动作）
 *      provider 由上面的真实 layer 赋给 `localTap`，transport 是假实现：
 *        - 发消息：请求还没回来，本地库里已有 `local:*` 行（UI 也可见）；
 *        - ack：临时 id → 服务端 id，本地与 UI 都只有一行；
 *        - 失败回滚：消息行消失、重命名恢复旧值、删除墓碑撤销；
 *        - 重试幂等：同 key 两次 = 一条本地行 + 一次服务端 message_id；
 *        - 本地写 API 抛错 / 未安装（off）→ 照常发送（纯网络回退）。
 *
 * 不跑 e2e、不开真 IndexedDB：包本身的 IndexedDB 行为在
 * `packages/nini-client-data/scripts/{local-web,outbox}.test.mjs`。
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

const storeOut = mkdtempSync(path.join(os.tmpdir(), 'nini-local-write-'));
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

const bootOut = mkdtempSync(path.join(os.tmpdir(), 'nini-local-write-boot-'));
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

const NOW = '2026-12-11T00:00:00.000Z';
const SESSION = 'ses_write_1';
const SERVER_MSG = 'msg_srv_write_1';
const scope = { server_id: 'srv_write', user_id: 'web', account_key: 'write1' };

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `check()` is truthy (async local writes settle off the call stack). */
async function until(check, label, timeoutMs = 1000) {
  const start = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

function newLayer() {
  return pkg.createLocalWebLayer({
    scope,
    nowIso: () => NOW,
    // 内存 StoragePort：不开 IndexedDB，但走的是和浏览器完全相同的
    // `nini-client-<accountKey>` 组合与 outbox store。
    storage: () => new pkg.MemoryStorage(),
  });
}

/** The store-facing provider pair, built from the real layer. */
function seamsOf(layer) {
  return {
    read: {
      readSessions: () => layer.readSessions(),
      readSession: (id) => layer.readSession(id),
      writeSession: (bundle) => layer.writeSession(bundle),
      status: { open: true, database_name: layer.databaseName },
    },
    write: {
      enqueueWrite: (command) => layer.enqueueWrite(command),
      pendingWrites: () => layer.pendingWrites(),
      ackWrite: (localId, ack) => layer.ackWrite(localId, ack),
      rejectWrite: (localId, reason) => layer.rejectWrite(localId, reason),
      settleWrite: (localId) => layer.settleWrite(localId),
      replayPending: (send) => layer.replayPending(send),
    },
  };
}

function installSeams(layer) {
  const seams = seamsOf(layer);
  tap.setLocalReadProvider(seams.read);
  tap.setLocalWriteProvider(seams.write);
  return seams;
}

function resetTap() {
  tap.setLocalReadProvider(null);
  tap.setLocalWriteProvider(null);
  tap.detachLocalTap();
}

/** `localStorage`-like flag store. */
function flagStore(value) {
  const map = new Map();
  if (value !== undefined) map.set(tap.LOCAL_FLAG_KEY, value);
  return { getItem: (key) => (map.has(key) ? map.get(key) : null) };
}

const SESSION_ROW = {
  id: SESSION,
  title: '本地写路径',
  cwd: null,
  model: null,
  status: 'idle',
  created_at: NOW,
  updated_at: NOW,
  pinned_at: null,
  queue_len: 0,
};

/**
 * A transport that records every call and answers from the handlers. A handler
 * may return a promise (the deferred-send tests release it by hand) or throw.
 */
function fakeClient(handlers = {}) {
  const calls = { prompt: [], pin: [], rename: [], delete: [] };
  const client = {
    transport: {
      request: async (method, requestPath, body) => {
        if (requestPath.includes('/prompt')) {
          calls.prompt.push(body);
          return handlers.prompt ? handlers.prompt(body) : { message_id: SERVER_MSG, session: SESSION };
        }
        if (requestPath.endsWith('/pin')) {
          calls.pin.push({ method, path: requestPath });
          return handlers.pin ? handlers.pin(method, requestPath) : {};
        }
        if (method === 'PATCH') {
          calls.rename.push({ path: requestPath, body });
          return handlers.rename ? handlers.rename(body) : {};
        }
        return {};
      },
    },
    deleteSession: async (id) => {
      calls.delete.push(id);
      return handlers.delete ? handlers.delete(id) : {};
    },
  };
  return { client, calls };
}

function resetStore(transport, sessions = true) {
  useStore.setState({
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities: [] },
    status: transport ? 'connected' : 'offline',
    statusDetail: undefined,
    booted: true,
    visible: true,
    transport,
    sessions: sessions ? { [SESSION]: { ...SESSION_ROW } } : {},
    sessionOrder: sessions ? [SESSION] : [],
    pinnedIds: [],
    activeSessionId: sessions ? SESSION : undefined,
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    outbound: {},
    mismatches: {},
    mismatchCount: 0,
    sending: {},
    draftRefill: undefined,
    busyNotice: null,
    imageNotice: null,
    pendingTurn: {},
    historyLoaded: {},
    history: {},
    sessionsHydrated: true,
    sessionHasMore: false,
    sessionCursor: null,
    toasts: [],
    jobs: {},
    jobsLoaded: {},
    queues: {},
  });
}

async function openLayerWithSession() {
  const layer = newLayer();
  await layer.open();
  await layer.writeSession({ session: { ...SESSION_ROW } });
  installSeams(layer);
  return layer;
}

/* ====================================================== A. 组合层（真实包） */

test('A1. 本地先写 + outbox：临时行与 intent 都落库，ack 后只剩服务端行', async () => {
  resetTap();
  const layer = newLayer();
  await layer.open();
  const cursorBefore = layer.status.persisted_seq;

  const tempId = 'local:tmp-a1';
  const queued = await layer.enqueueWrite({
    kind: 'prompt',
    local_id: tempId,
    session_id: SESSION,
    client_request_id: 'req-a1',
    payload: { text: '本地先写' },
    rows: [
      { store: 'messages', doc: { id: tempId, session_id: SESSION, role: 'user', created_at: NOW } },
      {
        store: 'parts',
        doc: { id: `${tempId}:p0`, message_id: tempId, session_id: SESSION, type: 'text', text: '本地先写' },
      },
    ],
  });
  assert.equal(queued.status, 'pending');
  assert.equal(queued.deduped, false);

  // 本地行立刻可读（readSession 走 QueryEngine 的内存镜像）。
  let bundle = await layer.readSession(SESSION);
  assert.deepEqual(bundle.messages.map((row) => row.id), [tempId], '临时行在发送前已经存在');
  assert.deepEqual(bundle.parts.map((row) => row.id), [`${tempId}:p0`]);

  // intent 在 outbox store（与行同一个库），且带 local_seq。
  const pending = await layer.pendingWrites();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].client_request_id, 'req-a1');
  assert.equal(pending[0].local_id, tempId);
  assert.equal(pending[0].kind, 'prompt');
  assert.ok(pending[0].local_seq > 0, '入队顺序要能持久化');

  // ack：临时行被服务端行替换，不是新增。
  const ack = await layer.ackWrite(tempId, {
    server_id: SERVER_MSG,
    rows: [{ store: 'messages', doc: { id: SERVER_MSG, session_id: SESSION, role: 'user', created_at: NOW } }],
  });
  assert.equal(ack.server_id, SERVER_MSG);
  bundle = await layer.readSession(SESSION);
  assert.deepEqual(bundle.messages.map((row) => row.id), [SERVER_MSG], '只有服务端 id，一行');
  assert.equal(bundle.parts.length, 0, '临时 part 一并撤掉（服务端 part 由事件写入）');
  assert.deepEqual(await layer.pendingWrites(), [], 'ack 后 outbox 已结清');
  assert.equal(
    layer.status.persisted_seq,
    cursorBefore,
    '写路径绝不推进事件游标（重连仍从 applied_seq 锚点续）',
  );

  // 重复 ack（同一临时 id）是幂等 no-op，不写第二行。
  const again = await layer.ackWrite(tempId, {
    server_id: SERVER_MSG,
    rows: [{ store: 'messages', doc: { id: SERVER_MSG, session_id: SESSION, role: 'user', created_at: NOW } }],
  });
  assert.equal(again.deduped, true);
  assert.deepEqual((await layer.readSession(SESSION)).messages.map((row) => row.id), [SERVER_MSG]);
  await layer.close();
});

test('A2. 同一 client_request_id 两次入队：一条本地行、一个 outbox entry', async () => {
  resetTap();
  const layer = newLayer();
  await layer.open();

  const tempId = 'local:tmp-a2';
  const row = {
    store: 'messages',
    doc: { id: tempId, session_id: SESSION, role: 'user', created_at: NOW },
  };
  const first = await layer.enqueueWrite({
    kind: 'prompt',
    local_id: tempId,
    session_id: SESSION,
    client_request_id: 'req-a2',
    payload: { text: '只发一次' },
    rows: [row],
  });
  const second = await layer.enqueueWrite({
    kind: 'prompt',
    local_id: tempId,
    session_id: SESSION,
    client_request_id: 'req-a2',
    payload: { text: '只发一次' },
    rows: [row],
  });
  assert.equal(first.deduped, false);
  assert.equal(second.deduped, true, '同 key 的第二次入队不会重写行');
  assert.equal((await layer.readSession(SESSION)).messages.length, 1, '只有一条本地行');
  assert.equal((await layer.pendingWrites()).length, 1, '只有一个 intent');
  await layer.close();
});

test('A3. 失败回滚：消息行消失 / 重命名恢复旧值 / 删除墓碑撤销', async () => {
  resetTap();
  const layer = newLayer();
  await layer.open();
  await layer.writeSession({ session: { ...SESSION_ROW } });

  // 消息：reject → 临时行消失
  const tempId = 'local:tmp-a3';
  await layer.enqueueWrite({
    kind: 'prompt',
    local_id: tempId,
    session_id: SESSION,
    client_request_id: 'req-a3',
    payload: { text: '撤回我' },
    rows: [{ store: 'messages', doc: { id: tempId, session_id: SESSION, role: 'user', created_at: NOW } }],
  });
  await layer.rejectWrite(tempId, 'network down');
  assert.equal((await layer.readSession(SESSION)).messages.length, 0, '失败的临时消息行消失');
  assert.deepEqual(await layer.pendingWrites(), [], '失败的 intent 不再重放');

  // 重命名：reject → 旧标题回来
  const renamed = { ...SESSION_ROW, title: '新标题' };
  await layer.enqueueWrite({
    kind: 'rename',
    local_id: SESSION,
    session_id: SESSION,
    payload: { title: '新标题' },
    rows: [{ store: 'sessions', doc: renamed }],
    base: { ...SESSION_ROW },
  });
  assert.equal((await layer.readSession(SESSION)).session.title, '新标题', '本地先显示新标题');
  const rolled = await layer.rejectWrite(SESSION, 'rename refused');
  assert.equal(rolled.restored, true);
  assert.equal((await layer.readSession(SESSION)).session.title, '本地写路径', '失败恢复旧值');

  // 删除：reject → 墓碑撤销（会话重新可读）
  const tombstone = { ...SESSION_ROW, deleted: 1 };
  await layer.enqueueWrite({
    kind: 'delete',
    local_id: SESSION,
    session_id: SESSION,
    payload: {},
    rows: [{ store: 'sessions', doc: tombstone }],
    base: { ...SESSION_ROW },
  });
  assert.equal(await layer.readSession(SESSION), undefined, '本地先标墓碑：读不到');
  const undone = await layer.rejectWrite(SESSION, 'delete refused');
  assert.equal(undone.restored, true);
  assert.ok(await layer.readSession(SESSION), '失败后会话恢复可见');
  assert.deepEqual((await layer.readSessions()).map((row) => row.id), [SESSION]);
  await layer.close();
});

test('A4. replayPending 按入队顺序重发；成功结清、4xx 回滚', async () => {
  resetTap();
  const layer = newLayer();
  await layer.open();
  await layer.writeSession({ session: { ...SESSION_ROW } });

  for (const title of ['第一', '第二']) {
    await layer.enqueueWrite({
      kind: 'rename',
      local_id: SESSION,
      session_id: SESSION,
      payload: { title },
      rows: [{ store: 'sessions', doc: { ...SESSION_ROW, title } }],
      base: { ...SESSION_ROW },
    });
  }
  const order = (await layer.pendingWrites()).map((command) => command.payload.title);
  assert.deepEqual(order, ['第一', '第二'], 'local_seq 决定重放顺序');

  const sent = [];
  const report = await layer.replayPending(async (command) => {
    sent.push(command.payload.title);
    if (command.payload.title === '第一') {
      return { server_id: SESSION, rows: [{ store: 'sessions', doc: { ...SESSION_ROW, title: '第一' } }] };
    }
    throw Object.assign(new Error('refused'), { status: 422 });
  });
  assert.deepEqual(sent, ['第一', '第二'], '按顺序重放');
  assert.equal(report.replayed, 2);
  assert.equal(report.acked, 1);
  assert.equal(report.failed, 1);
  assert.equal((await layer.readSession(SESSION)).session.title, '本地写路径', '4xx 回滚到 base');
  await layer.close();
});

/* ====================================================== B. store 四个动作 */

test('B1. 发消息：请求未回包，本地行与 UI 行都已存在；ack 后只有一行', async () => {
  resetTap();
  let releasePrompt;
  const { client, calls } = fakeClient({
    prompt: () =>
      new Promise((resolve) => {
        releasePrompt = () => resolve({ message_id: SERVER_MSG, session: SESSION });
      }),
  });
  const layer = await openLayerWithSession();
  resetStore(client);

  const pending = useStore.getState().sendPrompt('本地先写');
  await until(() => calls.prompt.length === 1, 'prompt request');
  const localId = useStore.getState().messages[SESSION][0];
  assert.match(localId, /^local:/, 'UI 行用临时 id');
  const beforeAck = await layer.readSession(SESSION);
  assert.deepEqual(
    beforeAck.messages.map((row) => row.id),
    [localId],
    '发送前本地库已有临时行',
  );
  assert.ok(
    beforeAck.parts.some((row) => row.type === 'text' && row.text === '本地先写'),
    '临时 part 也落库了',
  );

  releasePrompt();
  assert.equal(await pending, 'sent');
  await until(() => useStore.getState().messages[SESSION].length === 1, 'ack rename');
  assert.deepEqual(useStore.getState().messages[SESSION], [SERVER_MSG], 'UI 只有服务端行');
  await until(
    async () => (await layer.readSession(SESSION)).messages.every((row) => row.id === SERVER_MSG),
    'local ack rename',
  );
  const afterAck = await layer.readSession(SESSION);
  assert.deepEqual(afterAck.messages.map((row) => row.id), [SERVER_MSG], '本地只有服务端行');
  assert.equal(afterAck.messages.length, 1, '不产生第二行');
  await until(async () => (await layer.pendingWrites()).length === 0, 'outbox settled');
  assert.deepEqual(await layer.pendingWrites(), [], 'outbox 结清');
  await layer.close();
});

test('B2. 失败回滚：消息行消失、重命名恢复旧值、删除墓碑撤销', async () => {
  resetTap();
  const layer = await openLayerWithSession();

  // --- 消息：网络失败 → 本地临时行消失，UI 行转 failed（可重试）
  const failing = fakeClient({ prompt: () => Promise.reject(new Error('socket hang up')) });
  resetStore(failing.client);
  assert.equal(await useStore.getState().sendPrompt('会失败'), 'failed');
  const failedId = useStore.getState().messages[SESSION][0];
  assert.equal(useStore.getState().outbound[failedId]?.status, 'failed');
  await until(async () => (await layer.readSession(SESSION)).messages.length === 0, 'rollback message');
  const afterFail = await layer.readSession(SESSION);
  assert.deepEqual(afterFail.messages, [], '本地临时消息行已回滚');

  // --- 重命名：服务端拒绝 → UI 与本地都恢复旧标题
  const refusing = fakeClient({
    rename: () => Promise.reject(Object.assign(new Error('bad title'), { status: 422 })),
  });
  resetStore(refusing.client);
  const outcome = await useStore.getState().renameSession(SESSION, '不该写进去');
  assert.equal(outcome.ok, false);
  assert.equal(useStore.getState().sessions[SESSION]?.title, '本地写路径', 'UI 恢复旧值');
  await until(
    async () => (await layer.readSession(SESSION)).session?.title === '本地写路径',
    'rollback rename',
  );
  assert.equal((await layer.readSession(SESSION)).session.title, '本地写路径', '本地恢复旧值');

  // --- 删除：服务端失败 → 墓碑撤销，会话仍在
  const refusingDelete = fakeClient({
    delete: () => Promise.reject(new Error('network down')),
  });
  resetStore(refusingDelete.client);
  const deleted = await useStore.getState().deleteSession(SESSION);
  assert.equal(deleted.ok, false);
  await until(async () => Boolean((await layer.readSession(SESSION))?.session), 'undo tombstone');
  assert.ok((await layer.readSession(SESSION))?.session, '失败后本地墓碑已撤销');
  assert.ok(useStore.getState().sessions[SESSION], 'UI 仍保留会话');
  await layer.close();
});

test('B3. 重试幂等：同 key 两次只产生一条本地行 + 一个服务端 message_id', async () => {
  resetTap();
  let attempts = 0;
  const { client, calls } = fakeClient({
    prompt: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('socket hang up');
      return { message_id: SERVER_MSG, session: SESSION };
    },
  });
  const layer = await openLayerWithSession();
  resetStore(client);

  assert.equal(await useStore.getState().sendPrompt('重试我'), 'failed');
  const failedId = useStore.getState().messages[SESSION][0];
  assert.match(failedId, /^local:/);
  await until(async () => (await layer.readSession(SESSION)).messages.length === 0, 'retry rollback');
  assert.equal((await layer.readSession(SESSION)).messages.length, 0, '第一次失败已回滚本地行');

  assert.equal(await useStore.getState().retryOutbound(failedId), 'sent');
  await until(() => useStore.getState().messages[SESSION].length === 1, 'retry ack');
  await until(
    async () => (await layer.readSession(SESSION)).messages.every((row) => row.id === SERVER_MSG),
    'retry local ack',
  );
  assert.deepEqual(useStore.getState().messages[SESSION], [SERVER_MSG], '重试后只有一行');
  assert.equal(calls.prompt.length, 2, '两次请求');
  assert.equal(
    calls.prompt[0].client_request_id,
    calls.prompt[1].client_request_id,
    '重试复用同一个 client_request_id',
  );
  const bundle = await layer.readSession(SESSION);
  assert.deepEqual(bundle.messages.map((row) => row.id), [SERVER_MSG], '本地只有一条服务端行');
  await until(async () => (await layer.pendingWrites()).length === 0, 'retry outbox settled');
  assert.deepEqual(await layer.pendingWrites(), [], 'outbox 结清');
  await layer.close();
});

test('B4. 本地写 API 抛错 → 只 warn 一次，消息照常发出', async () => {
  resetTap();
  const { client, calls } = fakeClient({});
  resetStore(client);
  const warns = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warns.push(args);
  let writes = 0;
  try {
    tap.setLocalWriteProvider({
      enqueueWrite: async () => {
        writes += 1;
        throw new Error('IndexedDB 写失败');
      },
      pendingWrites: async () => [],
      ackWrite: async () => ({}),
      rejectWrite: async () => ({}),
      settleWrite: async () => false,
      replayPending: async () => ({}),
    });
    assert.equal(await useStore.getState().sendPrompt('本地坏了也要发'), 'sent');
    assert.equal(calls.prompt.length, 1, '请求照常发出');
    assert.deepEqual(useStore.getState().messages[SESSION], [SERVER_MSG], 'UI 正常收到 ack 行');
    assert.equal(writes, 1, '尝试过一次本地写');
    assert.equal(
      warns.filter((args) => String(args[0]).includes('[nini-local]')).length,
      1,
      '本地写失败只 warn 一次',
    );
  } finally {
    console.warn = originalWarn;
    resetTap();
  }
});

test('B5. off / 未安装写 seam → 不调用任何 local 写 API，行为与旧版一致', async () => {
  resetTap();
  const { client, calls } = fakeClient({});
  resetStore(client);

  // 未安装 writer 就是 off 的运行时状态（boot 在 off 下不会装）。
  assert.equal(tap.localWrite(), null);
  assert.equal(tap.localRequested(flagStore('off')), false, 'off 是显式关闭');
  assert.equal(tap.localRequested(flagStore('shadow')), false, 'shadow 不启用本地读写');
  assert.equal(tap.localRequested(flagStore(undefined)), true, '缺省开启');

  // boot：off 时不 import 包、不开库、不安装 writer。
  const composition = {
    calls: { imports: 0, opens: 0 },
    module: {
      createLocalWebLayer: () => {
        composition.calls.opens += 1;
        throw new Error('off 不应开库');
      },
      createStorage: () => {
        throw new Error('off 不应建 storage');
      },
      sha256Hex: () => 'b'.repeat(64),
    },
  };
  const result = await boot.startLocal({
    serverId: 'srv_off',
    store: flagStore('off'),
    hasIndexedDb: () => true,
    loadModule: async () => {
      composition.calls.imports += 1;
      return composition.module;
    },
    lifecycle: null,
    warn: () => undefined,
    now: () => NOW,
  });
  assert.equal(result.status, 'disabled');
  assert.equal(composition.calls.imports, 0, 'off 不 import 包');
  assert.equal(composition.calls.opens, 0);
  assert.equal(tap.localWrite(), null, 'off 下没有写 seam');

  // 没有 writer：store 走纯网络，行为与旧版一致。
  assert.equal(await useStore.getState().sendPrompt('off 也要发'), 'sent');
  assert.equal(calls.prompt.length, 1);
  assert.deepEqual(useStore.getState().messages[SESSION], [SERVER_MSG]);
  resetTap();
});
