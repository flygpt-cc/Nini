#!/usr/bin/env node
/**
 * A reconnect must not leave the header on 空闲.
 *
 *   node apps/web/scripts/status-resync.test.mjs
 *
 * 用户反馈（2026-12-10）：「桌面对话状态又不正常了，显示空闲」。服务端该会话是
 * `running`，浏览器重新加载也对；差别在事件流：daemon 重启 / 后台暂停 / 环形
 * 缓冲断裂会丢掉 `turn.started`，客户端只靠事件就永远停在 idle。钉住两条兜底：
 *   1. 重连（第 2 次 hello）重新读当前会话 + 会话列表；
 *   2. 刷新快照时 `status` 以服务端为准（本地行更新只保留标题/置顶等字段）。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '..', '..');
const src = path.join(webDir, 'src');
const store = readFileSync(path.join(src, 'store/useStore.ts'), 'utf8');
const events = readFileSync(path.join(src, 'store/events.ts'), 'utf8');

/* T822 ③ — the notice rule is a pure function so the truth table is testable. */
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-resync-'));
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
test.after(() => rmSync(outDir, { recursive: true, force: true }));
execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(src, 'lib/resyncNotice.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    repoRoot,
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
const notice = await import(
  pathToFileURL(path.join(outDir, 'apps/web/src/lib/resyncNotice.js')).href
);

/* T994 — the cursor rule is also exercised behaviourally against the real
 * store (not just regexed out of the source). Compile `useStore.ts` the way
 * Vite runs it, with the workspace aliases. */
const storeOutDir = path.join(outDir, 'store');
await build({
  configFile: false,
  logLevel: 'error',
  resolve: {
    alias: {
      '@nini/sdk-ts': path.join(repoRoot, 'packages/nini-sdk-ts/src/index.ts'),
      '@nini/client-data': path.join(repoRoot, 'packages/nini-client-data/src/index.ts'),
    },
  },
  build: {
    lib: {
      entry: { store: path.join(src, 'store/useStore.ts') },
      formats: ['es'],
      // Fixed name: Vite picks `.js` vs `.mjs` from the cwd's package.json
      // `type` (repo root vs apps/web), so importing `store.mjs` was cwd-dependent.
      fileName: () => 'store.mjs',
    },
    outDir: storeOutDir,
    emptyOutDir: true,
    minify: false,
    target: 'es2022',
  },
});
const { useStore } = await import(pathToFileURL(path.join(storeOutDir, 'store.mjs')).href);
const SESSION = 'ses_resync_cursor';
const storeState = () => useStore.getState();

/** Reset only the sliced-in state the rebuild path touches. */
function resetStore(transport, { lastSeq = 0 } = {}) {
  useStore.setState({
    sessions: {
      [SESSION]: {
        id: SESSION,
        title: 'resync cursor',
        status: 'idle',
        updated_at: '2026-12-15T00:00:00.000Z',
      },
    },
    sessionOrder: [SESSION],
    activeSessionId: SESSION,
    transport,
    lastSeq,
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    outbound: {},
    mismatches: {},
    mismatchCount: 0,
    sending: {},
    pendingTurn: {},
    queues: {},
    history: {},
    toasts: [],
    status: 'connected',
    statusDetail: undefined,
    error: undefined,
  });
}

/**
 * A transport that answers the list read and records `events(since)` calls.
 * `snapshot` = what `/snapshot` returns (`{}` = no snapshot, the failure path).
 */
function cursorTransport({ snapshot = {} } = {}) {
  const openedWith = [];
  const transport = {
    transport: {
      request(method, url) {
        if (method === 'GET' && url.includes(`/api/sessions/${SESSION}/snapshot`)) {
          return Promise.resolve(snapshot);
        }
        return Promise.resolve({});
      },
    },
    async listSessions() {
      const page = [
        {
          id: SESSION,
          title: 'resync cursor',
          status: 'idle',
          updated_at: '2026-12-15T00:00:00.000Z',
        },
      ];
      Object.defineProperties(page, {
        items: { value: page, enumerable: false, configurable: true },
        hasMore: { value: false, enumerable: false, configurable: true },
        nextBefore: { value: null, enumerable: false, configurable: true },
      });
      return page;
    },
    events(since) {
      openedWith.push(since);
      return (async function* empty() {})();
    },
  };
  return { transport, openedWith };
}

test('a reconnect re-reads the open session and the list', () => {
  const start = store.indexOf('onHello: () => {');
  assert.ok(start > 0, 'onHello must exist');
  const body = store.slice(start, start + 700);
  assert.match(body, /hellos > 1/, 'only a reconnect, not the first handshake');
  assert.match(body, /refreshActiveTail\(\)/, 'the open session must be re-read');
  assert.match(body, /refreshSessions\(\{ cache: false, silent: true \}\)/, 'the list too');
});

test('a fresh snapshot wins on status even when the local row is newer', () => {
  const start = store.indexOf('const refreshActiveTail = async');
  assert.ok(start > 0, 'refreshActiveTail must exist');
  const body = store.slice(start, start + 1800);
  assert.match(
    body,
    /local\.updated_at > snapshot\.session\.updated_at/,
    'the local row still wins on the other columns',
  );
  assert.match(
    body,
    /\{ \.\.\.local, status: snapshot\.session\.status \}/,
    'status comes from the snapshot',
  );
});

/* ---------------------------------------------------------------- T822 ③ */

test('the rebuild cursor: snapshot last_seq or the advertised latest, never 0', () => {
  const start = store.indexOf('resync: async (');
  assert.ok(start > 0, 'resync must exist');
  const body = store.slice(start, start + 9000);
  // 旧的写法（`let since = 0`）是自循环的根：没有快照的会话重连回 0，服务端
  // 再次 `resync.required`。T994：这条不再只靠源码正则守 —— 行为断言在下面
  // `T994 — resync without a snapshot …`，那里驱动的就是真实 store。
  // 入参可以带服务端宣告的 latest（`resync.required` 的 data.latest）。
  assert.match(body, /resync: async \(options\) =>/);
  // 接口上的入参形状（`{ since?: number | null }`）也钉住。
  assert.match(store, /resync\(options\?: \{ since\?: number \| null \}\): Promise<void>/);
  // 快照优先；没有快照时用 latest；再没有就用已经应用到的 lastSeq；三者都没有
  // 就**不开流**（status 行说明原因），绝不回落 0。
  assert.match(
    body,
    /if \(page\.snapshot\) \{\s*\n\s*const snapshot = page\.snapshot;\s*\n\s*since = snapshot\.last_seq;/,
  );
  assert.match(body, /const anchor =/);
  assert.match(body, /get\(\)\.lastSeq > 0/);
  assert.match(body, /if \(anchor === null\)/);
  assert.match(body, /事件流游标无法确定/);
  // 只有 anchor 拿到才开流。
  assert.match(body, /startEvents\(transport, anchor, streamHooks\)/);
});

test('T994 — resync without a snapshot anchors on lastSeq, not 0 (behavioural)', async () => {
  const { transport, openedWith } = cursorTransport({ snapshot: {} });
  resetStore(transport, { lastSeq: 500 });
  await storeState().resync();
  assert.deepEqual(openedWith, [500], 'stream reopens at the applied cursor, never at 0');
  assert.equal(storeState().status, 'connected');
  assert.equal(storeState().lastSeq, 500, 'cursor stays anchored');
});

test('T994 — resync with neither snapshot nor cursor refuses to open a 0 stream', async () => {
  const { transport, openedWith } = cursorTransport({ snapshot: {} });
  resetStore(transport, { lastSeq: 0 });
  await storeState().resync();
  assert.deepEqual(openedWith, [], 'no stream is opened with since=0 (would loop resync.required)');
  assert.equal(storeState().status, 'error');
  assert.match(String(storeState().statusDetail), /事件流游标无法确定/);
  assert.ok(
    storeState().toasts.some((toast) => /事件流游标无法确定/.test(toast.text)),
    'the user sees why the stream is down',
  );
});

test('T994 — resync uses the advertised latest when there is no snapshot', async () => {
  const { transport, openedWith } = cursorTransport({ snapshot: {} });
  resetStore(transport, { lastSeq: 0 });
  await storeState().resync({ since: 777 });
  assert.deepEqual(openedWith, [777], 'advertised latest is the anchor');
  assert.equal(storeState().status, 'connected');
});

test('the fold hands over the advertised latest instead of dropping it', () => {
  // `applyEvents` 必须把 `resync.required.data.latest` 报出来（而不是只报一个 bool）。
  assert.match(events, /resyncLatest: number \| null/);
  assert.match(events, /const advertised = rec\(event\.data\)\.latest/);
  assert.match(events, /resyncLatest =/);
  // flushEvents 把它传给 resync（同一个值，不重新猜）。
  assert.match(store, /const \{ patch, resyncNeeded, resyncLatest \} = applyEvents/);
  assert.match(store, /if \(resyncNeeded\) void get\(\)\.resync\(\{ since: resyncLatest \}\)/);
});

test('one rebuild notice per 10 minutes; refresh/background goes to the status line', () => {
  const { resyncNotice, RESYNC_NOTICE_WINDOW_MS, RESYNC_LIVE_GAP_MS } = notice;
  const now = 1_000_000_000;
  const base = {
    nowMs: now,
    visible: true,
    lastEventAt: now - 500,
    resumedAt: null,
    lastToastAt: null,
  };
  assert.equal(RESYNC_NOTICE_WINDOW_MS, 10 * 60 * 1000);
  assert.equal(RESYNC_LIVE_GAP_MS, 5_000);
  // 用户在看着的实时缺口：弹一条。
  assert.deepEqual(resyncNotice(base), { toast: true, reason: 'live-gap' });
  // 10 分钟内第二次：静音（重建本身照旧）。
  assert.deepEqual(resyncNotice({ ...base, lastToastAt: now - 60_000 }), {
    toast: false,
    reason: 'duplicate',
  });
  // 10 分钟之后：可以再弹一条。
  assert.deepEqual(resyncNotice({ ...base, lastToastAt: now - RESYNC_NOTICE_WINDOW_MS - 1 }), {
    toast: true,
    reason: 'live-gap',
  });
  // 页面在后台：状态行，不弹。
  assert.deepEqual(resyncNotice({ ...base, visible: false }), {
    toast: false,
    reason: 'background',
  });
  // 刚回到前台触发的重建：状态行，不弹（`resumedAt` 在 live 窗口内）。
  assert.deepEqual(resyncNotice({ ...base, resumedAt: now - 1_000 }), {
    toast: false,
    reason: 'background',
  });
  // 自动重连前的静默期（没有事件超过 5s）：状态行，不弹。
  assert.deepEqual(resyncNotice({ ...base, lastEventAt: now - 60_000 }), {
    toast: false,
    reason: 'idle',
  });
  assert.deepEqual(resyncNotice({ ...base, lastEventAt: null }), {
    toast: false,
    reason: 'idle',
  });
  // 重建本身永远执行：函数只回答「弹不弹」，没有任何 skip 字段。
  assert.deepEqual(Object.keys(resyncNotice(base)).sort(), ['reason', 'toast']);
});

test('the store wires the notice rule and still always rebuilds', () => {
  const start = store.indexOf('resync: async (');
  const body = store.slice(start, start + 9000);
  assert.match(body, /resyncNotice\(\{/);
  assert.match(body, /if \(note\.toast\)/);
  // 降噪不短路重建：notify 之后仍然继续 close/set/read。
  const notifyAt = body.indexOf('if (note.toast)');
  const closeAt = body.indexOf('get().stream?.close()');
  assert.ok(notifyAt > 0 && closeAt > notifyAt, 'the rebuild keeps going after the notice');
  // 触发时间戳：事件到达与回到前台都记（纯函数的两个输入）。
  assert.match(store, /lastEventAt = Date\.now\(\)/, 'the event clock');
  assert.match(store, /lastResumeAt = Date\.now\(\)/, 'the resume clock');
});
