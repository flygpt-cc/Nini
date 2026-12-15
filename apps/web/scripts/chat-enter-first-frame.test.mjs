#!/usr/bin/env node
/**
 * 点会话进对话页：首帧画什么、要不要发请求、会不会闪骨架（2026-12-11，T696 改写）.
 *
 *   node apps/web/scripts/chat-enter-first-frame.test.mjs
 *
 * 用户原话：「各端点击进入对话页进入后把加载逻辑去掉」——进对话页不能再先给
 * 一整屏「加载中」空态，本地已有正文的打开更不能出现任何一帧骨架。
 *
 * T696 §9.1 的五条证据（缺一条判据就没意义）：
 *
 *   1. `src/lib/transcriptPlaceholder.ts` 六态全序：content > empty > offline >
 *      failed > stalled > skeleton；有消息恒赢。
 *   2. `ChatView.tsx` 用六态分支 + 4 块骨架（A/U/A/U），没有 `chat-loading`
 *      整屏空态，`empty.messages` / 历史分页原样保留。
 *   3. store 层（真实 `selectSession`）：
 *      · B1 缓存命中（`historyLoaded[id]`）→ 同步就带着正文，0 次历史读（P0-1）；
 *      · #5 本地库未 open（无 provider）→ 立即切 + skeleton + 1 次 snapshot；
 *      · **主用例**：本地命中 500ms 延时 → await 前 active 仍是 OTHER（content）、
 *        await 后原子落到 target；0 次 /snapshot、0 次 /messages；**不存在**
 *        「已切到 target 但正文/loaded 皆空」的中间 tick（P2-D，0 骨架帧）；
 *      · 本地 miss → 切过去 → skeleton（≠empty）+ 1 次 snapshot；
 *      · 本地永不 resolve → T_localGuard(2000ms) 到点按 miss 处理，不冻结；
 *      · last-wins：连点 B、C，B 迟到的结果被丢弃（B 从不成为 active）；
 *      · B2 不 abort：目标已在 `historyHydrating` → 只切换，`AbortController.abort`
 *        一次都不调用（保住自己的在途 hydrate，P0-2）。
 *
 * 怎么证明能红：
 *   - 把 `transcriptPlaceholder` 的 skeleton 分支改回 empty / 去掉 failed 分支；
 *   - 把主用例的原子 set 拆成「先切 id 再落正文」两步 → `frames` 里出现
 *     `active===target && messageCount===0 && !loaded` 的中间 tick；
 *   - 在 B2 分支加回 `requests.abortAll()` → abort spy 计数 > 0；
 *   - 去掉 last-wins 的 epoch 校验 → B 的迟到结果把 active 拉回 B。
 *
 * 这个测试不带浏览器：store 与 helper 都编译到临时目录后用 node 跑
 * （`scripts/lib/compile-ts.mjs` 与 `request-hygiene.test.mjs` 同一条路子）。
 * 「0 骨架帧」的浏览器级门禁（CDP MutationObserver）在 `e2e-first-frame.mjs`。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  compileForNode,
  webDir,
  rewriteWorkspaceSpecifiers,
  WORKSPACE_PATHS,
} from './lib/compile-ts.mjs';

const repoRoot = path.resolve(webDir, '../..');
const webSrc = path.join(webDir, 'src');
const read = (...segments) => readFileSync(path.join(webSrc, ...segments), 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------------------------------------------------- 1. the render decision */

const helperBuild = await compileForNode(
  [path.join(webSrc, 'lib/transcriptPlaceholder.ts')],
  'nini-chat-enter-',
);
const { transcriptPlaceholder } = await helperBuild.load('transcriptPlaceholder.js');

test('六态全序：content > empty > offline > failed > stalled > skeleton', () => {
  // 有消息永远赢。
  assert.equal(transcriptPlaceholder({ messageCount: 1, historyReady: false }), 'content');
  assert.equal(
    transcriptPlaceholder({
      messageCount: 37,
      historyReady: false,
      offline: true,
      failed: true,
      stalled: true,
    }),
    'content',
  );
  // 读完了确实为空：empty 赢过其它未读态。
  assert.equal(
    transcriptPlaceholder({ messageCount: 0, historyReady: true, offline: true, failed: true }),
    'empty',
  );
  // 离线优先于失败/超时。
  assert.equal(
    transcriptPlaceholder({
      messageCount: 0,
      historyReady: false,
      offline: true,
      failed: true,
      stalled: true,
    }),
    'offline',
  );
  // 失败优先于超时。
  assert.equal(
    transcriptPlaceholder({ messageCount: 0, historyReady: false, failed: true, stalled: true }),
    'failed',
  );
  assert.equal(
    transcriptPlaceholder({ messageCount: 0, historyReady: false, stalled: true }),
    'stalled',
  );
  // 唯一允许画骨架的位置。
  assert.equal(transcriptPlaceholder({ messageCount: 0, historyReady: false }), 'skeleton');
});

/* ------------------------------------------------------- 2. the source guard */

const chatView = read('components', 'ChatView.tsx');

test('ChatView 没有 chat-loading 整屏空态，改用 chat-skeleton 4 块骨架', () => {
  assert.doesNotMatch(
    chatView,
    /data-testid="chat-loading"/,
    'the full-screen loading state must be gone',
  );
  assert.doesNotMatch(chatView, /className="chat-loading"/, 'no chat-loading block either');
  assert.match(chatView, /data-testid="chat-skeleton"/, 'the skeleton container must exist');
  const blocks = chatView.match(/data-testid="chat-skeleton-block"/g) ?? [];
  assert.equal(blocks.length, 4, 'exactly 4 skeleton blocks (A/U/A/U)');
  assert.equal((chatView.match(/data-role="assistant"/g) ?? []).length, 2, 'two assistant blocks');
  assert.equal((chatView.match(/data-role="user"/g) ?? []).length, 2, 'two user blocks');
  assert.match(chatView, /className="chat-skeleton-line"/, 'text lines inside blocks');
  assert.match(chatView, /className="chat-skeleton-role"/, 'label bar instead of an avatar');
});

test('ChatView 用六态分支，且保留 empty.messages 与历史分页', () => {
  assert.match(
    chatView,
    /const placeholder = transcriptPlaceholder\(\{/,
    'the decision must come from the shared helper',
  );
  assert.match(chatView, /placeholder === 'skeleton' \? \(/, 'skeleton branch');
  assert.match(chatView, /placeholder === 'stalled' \? \(/, 'stalled branch');
  assert.match(chatView, /placeholder === 'failed' \? \(/, 'failed branch');
  assert.match(chatView, /placeholder === 'offline' \? \(/, 'offline branch');
  assert.match(chatView, /placeholder === 'empty' \? \(/, 'empty branch');
  assert.match(chatView, /retryFirstFrame\(session\.id\)/, 'stalled/failed offer a retry');
  // 「确实没有消息」的原语义还在。
  assert.match(
    chatView,
    /<p className="muted">\{t\('empty\.messages'\)\}<\/p>/,
    'empty.messages stays',
  );
  // 历史分页（加载更早的消息）不受影响。
  assert.match(chatView, /data-testid="chat-load-older"/, 'older-page button stays');
  assert.match(chatView, /history\.loading/, 'the paging spinner state stays');
  assert.match(
    chatView,
    /const added = await loadOlder\(id\)/,
    'scroll-to-top still pages older history',
  );
});

/* --------------------------------------- 3. the store: what the first frame sees */

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-chat-enter-store-'));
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
        path.join(webSrc, 'store/useStore.ts'),
        path.join(webSrc, 'store/events.ts'),
        path.join(webSrc, 'lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(path.join(repoRoot, 'node_modules', '.bin', 'tsc'), ['-p', tsconfigPath], {
  stdio: ['ignore', 'ignore', 'inherit'],
});
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');
// `tsc` keeps the bare workspace specifiers verbatim; point the emit at the
// compiled sources of the same program (`@nini/sdk-ts`, `@nini/client-data`).
rewriteWorkspaceSpecifiers(path.join(buildDir, 'apps'), buildDir);

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const tap = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/localTap.js')).href);

test.after(() => {
  helperBuild.cleanup();
  rmSync(outDir, { recursive: true, force: true });
});

const NOW = '2026-12-11T00:00:00.000Z';
const OTHER = 'ses_other';

const SESSION_ROW = (id, title = id) => ({
  id,
  title,
  cwd: `/tmp/${id}`,
  status: 'idle',
  created_at: NOW,
  updated_at: NOW,
});

/** Local bundle for one session (the shape `localBundleToHistory` parses). */
const localBundle = (id) => ({
  session: SESSION_ROW(id),
  messages: [
    { id: `${id}_m1`, session_id: id, role: 'user', created_at: NOW },
    { id: `${id}_m2`, session_id: id, role: 'assistant', created_at: NOW },
  ],
  parts: [
    { id: `${id}_p1`, message_id: `${id}_m1`, session_id: id, type: 'text', text: '本地里的问题' },
    { id: `${id}_p2`, message_id: `${id}_m2`, session_id: id, type: 'text', text: '本地里的回答' },
  ],
});

/** A fake local provider: counts calls, optional delay / never-resolve / miss. */
function fakeProvider({ bundles = {}, delayMs = 0, never = false } = {}) {
  const calls = { readSession: [] };
  return {
    calls,
    provider: {
      readSessions: async () => [],
      readSession: async (id) => {
        calls.readSession.push(id);
        if (never) return new Promise(() => {});
        if (delayMs > 0) await sleep(delayMs);
        return bundles[id];
      },
      writeSession: async () => 1,
    },
  };
}

/** A transport that answers reads; `/snapshot` can be parked until released. */
function makeTransport({ targetId, hangSnapshot = false } = {}) {
  const log = [];
  const pending = [];
  const snapshotPayload = () => ({
    session: SESSION_ROW(targetId),
    messages: [],
    parts: [],
    last_seq: 1,
    has_more: false,
    oldest_seq: null,
  });
  const client = {
    transport: {
      request: (method, pathname) => {
        log.push(`${method} ${pathname}`);
        if (/\/snapshot/.test(pathname)) {
          if (hangSnapshot) return new Promise((resolve) => pending.push(resolve));
          return Promise.resolve(snapshotPayload());
        }
        if (/\/messages/.test(pathname))
          return Promise.resolve({ messages: [], parts: [], has_more: false });
        return Promise.resolve({ items: [] });
      },
    },
    listSessions: async () => ({ items: [] }),
    listMessages: async () => ({ messages: [], parts: [] }),
  };
  return {
    log,
    client,
    releaseSnapshots() {
      for (const resolve of pending.splice(0)) resolve(snapshotPayload());
    },
  };
}

/**
 * Seed the store: `OTHER` (and `target`, if given) are list rows. `body` is the
 * one session that already has a cached page (default `active`); `null` means
 * no cached body at all. Every T696 field is reset so tests do not bleed.
 */
function seed({ active, transport, target, body = active }) {
  const ids = [OTHER, ...(target && target !== OTHER ? [target] : [])];
  const sessions = Object.fromEntries(ids.map((id) => [id, SESSION_ROW(id)]));
  const hasBody = typeof body === 'string' && body.length > 0;
  const messageById = hasBody
    ? Object.fromEntries(
        ['m1', 'm2'].map((suffix, index) => [
          `${body}_${suffix}`,
          {
            id: `${body}_${suffix}`,
            session: body,
            role: index ? 'assistant' : 'user',
            created_at: NOW,
          },
        ]),
      )
    : {};
  const parts = hasBody
    ? Object.fromEntries(
        ['m1', 'm2'].map((suffix) => [
          `${body}_${suffix}`,
          [
            {
              id: `${body}_${suffix}_p`,
              message_id: `${body}_${suffix}`,
              type: 'text',
              text: suffix === 'm1' ? '缓存里的问题' : '缓存里的回答',
            },
          ],
        ]),
      )
    : {};
  const partById = Object.fromEntries(
    Object.entries(parts).flatMap(([, list]) => list.map((part) => [part.id, part])),
  );
  useStore.setState({
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities: [] },
    status: 'connected',
    booted: true,
    visible: true,
    transport,
    sessions,
    sessionOrder: ids,
    activeSessionId: active,
    messages: hasBody ? { [body]: [`${body}_m1`, `${body}_m2`] } : {},
    messageById,
    parts: hasBody ? { [`${body}_m1`]: [`${body}_m1_p`], [`${body}_m2`]: [`${body}_m2_p`] } : {},
    partById,
    historyLoaded: hasBody ? { [body]: true } : {},
    history: hasBody ? { [body]: { hasMore: false, oldestSeq: 0, loading: false } } : {},
    toasts: [],
    jobs: {},
    jobsLoaded: {},
    queues: {},
    gitProbe: null,
    gitStatus: null,
    gitError: null,
    gitLoading: false,
    gitPanelOpen: false,
    // T696 store-owned state.
    pendingSessionId: undefined,
    firstFrame: {},
    historyError: {},
  });
}

function resetTap() {
  tap.setLocalReadProvider(null);
  tap.detachLocalTap();
}

test.afterEach(() => {
  resetTap();
});

/** What `ChatView` reads for the open session — the first frame's inputs. */
function firstFrame() {
  const state = useStore.getState();
  const id = state.activeSessionId;
  return {
    messageCount: (state.messages[id] ?? []).length,
    historyReady: state.historyLoaded[id] === true,
  };
}

const historyReads = (log) => log.filter((entry) => /\/snapshot|\/messages/.test(entry));
const snapshots = (log) => log.filter((entry) => /\/snapshot/.test(entry));

/* ------------------------------------------------ existing guards (P0-1 / #5) */

test('B1 缓存命中：点进会话的同步 state 就有消息 → content，且 0 次历史读', async () => {
  const SESSION = 'ses_cached';
  const net = makeTransport({ targetId: SESSION });
  seed({ active: OTHER, transport: net.client, target: SESSION, body: SESSION });

  const pending = useStore.getState().selectSession(SESSION);
  // 点击 dispatch 之后、任何 await 之前 —— React 首帧读到的就是这个 state。
  const frame = firstFrame();
  assert.deepEqual(
    frame,
    { messageCount: 2, historyReady: true },
    'the first frame must already hold the cached page',
  );
  assert.equal(useStore.getState().activeSessionId, SESSION, 'B1 must switch synchronously (P0-1)');
  assert.equal(
    transcriptPlaceholder(frame),
    'content',
    'a cached session must paint its messages, never a skeleton or an empty state',
  );

  await pending;

  assert.deepEqual(
    historyReads(net.log),
    [],
    `a loaded session must not re-read history (${JSON.stringify(net.log)})`,
  );
  assert.deepEqual(
    useStore.getState().messages[SESSION],
    ['ses_cached_m1', 'ses_cached_m2'],
    'cached body survives untouched',
  );
  console.log(
    `[首帧-B1] 同步 state = ${JSON.stringify(frame)} · 历史读 ${historyReads(net.log).length} 次`,
  );
});

// 定性更正（ADR §9.1 #5）：这条没有装本地 provider → `localRead()` 为 null，
// 覆盖的是判据表 **#5（本地库未 open）**，不是「保护错误行为」。行为不变：
// 立即切换 + skeleton + 恰好 1 次 snapshot。
test('#5 本地库未 open：立即切换 → skeleton（不是 empty.messages），snapshot 恰好一次', async () => {
  const SESSION = 'ses_cold';
  const net = makeTransport({ targetId: SESSION });
  seed({ active: OTHER, transport: net.client, target: SESSION, body: null });

  const pending = useStore.getState().selectSession(SESSION);
  const frame = firstFrame();
  assert.deepEqual(
    frame,
    { messageCount: 0, historyReady: false },
    'a cold open has nothing to paint yet',
  );
  assert.equal(
    transcriptPlaceholder(frame),
    'skeleton',
    'a cold open must show the skeleton, not "还没有消息"',
  );
  assert.notEqual(transcriptPlaceholder(frame), 'empty', 'empty.messages is a lie while unread');

  await pending;

  assert.equal(
    snapshots(net.log).length,
    1,
    `exactly one snapshot read, got ${JSON.stringify(net.log)}`,
  );
  console.log(
    `[首帧-#5] 同步 state = ${JSON.stringify(frame)} · snapshot ${snapshots(net.log).length} 次`,
  );
});

/* ------------------------------------------------------- T696 主用例 */
// 本地命中 500ms 延时：await 前 active 仍是 OTHER（上一会话 content），await 后
// **原子** 落到 target；0 次 /snapshot、0 次 /messages；不存在「已切到 target 但
// 正文/loaded 皆空」的中间 tick（P2-D，等价于浏览器端的 0 骨架帧）。

test('主用例：本地命中 500ms 延时 → 原子落地，0 请求、0 中间空帧', async () => {
  const TARGET = 'ses_local';
  const net = makeTransport({ targetId: TARGET });
  seed({ active: OTHER, transport: net.client, target: TARGET });
  const fake = fakeProvider({ bundles: { [TARGET]: localBundle(TARGET) }, delayMs: 500 });
  tap.setLocalReadProvider(fake.provider);

  const frames = [];
  const unsubscribe = useStore.subscribe((state) => {
    const id = state.activeSessionId;
    frames.push({
      id,
      count: (state.messages[id] ?? []).length,
      loaded: state.historyLoaded[id] === true,
      pending: state.pendingSessionId,
    });
  });

  try {
    const pending = useStore.getState().selectSession(TARGET);

    await sleep(250);
    // 本地还在读：画面必须仍是上一会话（content），高亮已落到 target。
    assert.equal(
      useStore.getState().activeSessionId,
      OTHER,
      'active stays on the previous session while the local read runs (I4)',
    );
    assert.equal(
      useStore.getState().pendingSessionId,
      TARGET,
      'the highlight follows the pending target',
    );
    const before = firstFrame();
    assert.deepEqual(
      before,
      { messageCount: 2, historyReady: true },
      'the first frame is the previous session content',
    );
    assert.equal(
      transcriptPlaceholder(before),
      'content',
      'no skeleton before the local read resolves',
    );

    const result = await Promise.race([
      pending.then(() => 'settled'),
      sleep(5000).then(() => 'frozen'),
    ]);
    assert.equal(result, 'settled', 'the selectSession promise must settle (not freeze)');

    const after = firstFrame();
    assert.equal(
      useStore.getState().activeSessionId,
      TARGET,
      'the target becomes active after the local read',
    );
    assert.deepEqual(
      useStore.getState().messages[TARGET],
      [`${TARGET}_m1`, `${TARGET}_m2`],
      'the local body lands together with the switch',
    );
    assert.equal(
      useStore.getState().historyLoaded[TARGET],
      true,
      'historyLoaded lands in the same set',
    );
    assert.equal(after.messageCount, 2);
    assert.equal(transcriptPlaceholder(after), 'content');

    // P2-D：任何一帧都不允许「已切到 target 但正文与 loaded 皆空」。
    const emptyTargetFrames = frames.filter(
      (frame) => frame.id === TARGET && frame.count === 0 && !frame.loaded,
    );
    assert.equal(
      emptyTargetFrames.length,
      0,
      `no intermediate "switched but empty" tick (0 skeleton frames), got ${JSON.stringify(emptyTargetFrames)}`,
    );

    assert.deepEqual(
      historyReads(net.log),
      [],
      `a local hit must cost 0 history reads (${JSON.stringify(net.log)})`,
    );
    const fakeSnapshots = net.log.filter((entry) => /\/snapshot/.test(entry));
    assert.equal(fakeSnapshots.length, 0, '/snapshot must be 0');
    console.log(
      `[主用例] 本地命中 500ms · 中间空帧 ${emptyTargetFrames.length} · 历史读 ${historyReads(net.log).length} 次`,
    );
  } finally {
    unsubscribe();
  }
});

test('本地 miss：切过去 → skeleton（≠ empty），snapshot 恰好 1 次', async () => {
  const TARGET = 'ses_miss';
  const net = makeTransport({ targetId: TARGET, hangSnapshot: true });
  seed({ active: OTHER, transport: net.client, target: TARGET });
  const fake = fakeProvider({ bundles: {} });
  tap.setLocalReadProvider(fake.provider);

  const pending = useStore.getState().selectSession(TARGET);
  await sleep(30);

  assert.equal(useStore.getState().activeSessionId, TARGET, 'a local miss switches');
  const mid = firstFrame();
  assert.deepEqual(mid, { messageCount: 0, historyReady: false }, 'the target has no body yet');
  assert.equal(transcriptPlaceholder(mid), 'skeleton', 'a local miss shows the skeleton');
  assert.notEqual(transcriptPlaceholder(mid), 'empty', 'it is not "还有没有消息" — it is unread');
  assert.equal(snapshots(net.log).length, 1, 'exactly one snapshot');

  net.releaseSnapshots();
  await pending;
  console.log(`[本地 miss] 切换后 skeleton · snapshot ${snapshots(net.log).length} 次`);
});

test('本地永不 resolve：T_localGuard(2000ms) 到点按 miss 处理，不冻结', async () => {
  const TARGET = 'ses_guard';
  const net = makeTransport({ targetId: TARGET });
  seed({ active: OTHER, transport: net.client, target: TARGET });
  const fake = fakeProvider({ never: true });
  tap.setLocalReadProvider(fake.provider);

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = useStore.getState().selectSession(TARGET);
    // Sync: the guard has not fired, the switch is deferred.
    await Promise.resolve();
    assert.equal(
      useStore.getState().activeSessionId,
      OTHER,
      'the switch is deferred while the local read hangs',
    );

    // Sweep to just before the guard, then past it.
    mock.timers.tick(1_999);
    assert.equal(useStore.getState().activeSessionId, OTHER, 'still deferred at 1999ms');
    mock.timers.tick(1);

    const result = await Promise.race([
      pending.then(() => 'settled'),
      (async () => {
        await Promise.resolve();
        return 'microtask';
      })(),
    ]);
    assert.ok(
      result === 'settled' || result === 'microtask',
      'guard fired, the selector continues',
    );
    await pending;

    assert.equal(
      useStore.getState().activeSessionId,
      TARGET,
      'after the guard it behaves as a miss → switches',
    );
    assert.equal(snapshots(net.log).length, 1, 'and reads the network once');
    console.log(
      `[本地挂起] 2000ms 安全阀 → active=${useStore.getState().activeSessionId} · snapshot ${snapshots(net.log).length} 次`,
    );
  } finally {
    mock.timers.reset();
  }
});

test('last-wins：连点 B、C，B 迟到的结果被丢弃（B 从不成为 active）', async () => {
  const B = 'ses_lw_b';
  const C = 'ses_lw_c';
  const net = makeTransport({ targetId: C });
  seed({ active: OTHER, transport: net.client, target: B });
  // C must also be a row in the list.
  useStore.setState((state) => ({
    sessions: { ...state.sessions, [C]: SESSION_ROW(C) },
    sessionOrder: [OTHER, B, C],
  }));
  const fake = fakeProvider({ bundles: { [B]: localBundle(B) }, delayMs: 120 });
  tap.setLocalReadProvider(fake.provider);

  const frames = [];
  const unsubscribe = useStore.subscribe((state) => {
    frames.push(state.activeSessionId);
  });
  try {
    const pendingB = useStore.getState().selectSession(B); // delayed local hit
    const pendingC = useStore.getState().selectSession(C); // immediate miss → switch + snapshot
    await pendingC;
    await sleep(250); // let B's local read land and be dropped
    await pendingB;

    assert.equal(useStore.getState().activeSessionId, C, 'the last click owns the screen');
    assert.equal(useStore.getState().messages[B], undefined, "B's late body must be dropped");
    assert.equal(
      useStore.getState().historyLoaded[B],
      undefined,
      "B's late load flag must be dropped",
    );
    const bActiveFrames = frames.filter((id) => id === B);
    assert.equal(
      bActiveFrames.length,
      0,
      `B never becomes active (got ${bActiveFrames.length} frames)`,
    );
    console.log(
      `[last-wins] B→C · active=${useStore.getState().activeSessionId} · B 的 active 帧 ${bActiveFrames.length}`,
    );
  } finally {
    unsubscribe();
  }
});

test('B2 不 abort：目标已在 historyHydrating → 只切换，AbortController.abort 一次都不调用', async () => {
  const TARGET = 'ses_hydr';
  const net = makeTransport({ targetId: TARGET, hangSnapshot: true });
  seed({ active: OTHER, transport: net.client, target: TARGET });

  // First open: no local layer → B4, switch + hydrate (snapshot parked).
  const first = useStore.getState().selectSession(TARGET);
  await sleep(30);
  assert.equal(useStore.getState().activeSessionId, TARGET, 'first open switched');

  // Second open while the hydrate is still in flight → B2.
  const originalAbort = AbortController.prototype.abort;
  let aborts = 0;
  AbortController.prototype.abort = function patchedAbort() {
    aborts += 1;
    return originalAbort.call(this);
  };
  try {
    await useStore.getState().selectSession(TARGET);
    assert.equal(aborts, 0, 'B2 must not abort the in-flight hydrate (P0-2)');
    assert.equal(useStore.getState().activeSessionId, TARGET, 'B2 still switches');
  } finally {
    AbortController.prototype.abort = originalAbort;
  }

  net.releaseSnapshots();
  await first;
  assert.equal(
    useStore.getState().historyLoaded[TARGET],
    true,
    'the in-flight hydrate still lands',
  );
  console.log(`[B2] 在途 hydrate 未被 abort · abort ${aborts} 次 · hydrate 仍落地`);
});
