#!/usr/bin/env node
/**
 * 点会话进对话页：首帧画什么、要不要发请求（2026-12-11）。
 *
 *   node apps/web/scripts/chat-enter-first-frame.test.mjs
 *
 * 用户原话：「各端点击进入对话页进入后把加载逻辑去掉」——进对话页不能再先给
 * 一整屏「加载中」空态，首帧就该有内容（缓存命中）或骨架（还没读到）。
 *
 * 三件事必须成立（缺一条这条判据就没意义）：
 *
 *   1. `src/lib/transcriptPlaceholder.ts` 的三态互斥：有消息 → `content`；
 *      没读到 → `skeleton`；读完了确实为空 → `empty`。
 *   2. store 层（真实 `selectSession`）：
 *      · 缓存命中（`historyLoaded[id]`）→ `selectSession` 调用**同步返回前**
 *        的 state 就已经带着这一页的消息（React 首帧读到的就是它），且
 *        **0 次** snapshot / messages 读；
 *      · 未缓存 → 同步 state 里没有消息、`historyLoaded` 未置位，此时渲染
 *        分支是 `skeleton`（不是 `empty.messages`）；snapshot 由 `selectSession`
 *        在 `await` 里发一次。
 *   3. `ChatView.tsx` 的列表空态用这三态分支，且**没有** `chat-loading` 整屏
 *      空态；`empty.messages` 与历史分页（`chat-load-older` / `history.loading`）
 *      原样保留。
 *
 * 怎么证明能红：
 *   - 把 `transcriptPlaceholder` 的 `skeleton` 分支改回 `empty`（或把 ChatView
 *     改回 `chat-loading`），1 / 3 立刻红；
 *   - 在 `selectSession` 里去掉 `historyLoaded[id]` 的提前返回，2 的「0 次读」
 *     立刻红（snapshot 会被再发一次）。
 *
 * 这个测试不带浏览器：store 与 helper 都编译到临时目录后用 node 跑
 * （`scripts/lib/compile-ts.mjs` 与 `request-hygiene.test.mjs` 同一条路子）。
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

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(webDir, '../..');
const webSrc = path.join(webDir, 'src');
const read = (...segments) => readFileSync(path.join(webSrc, ...segments), 'utf8');

/* ---------------------------------------------------- 1. the render decision */

const helperBuild = await compileForNode(
  [path.join(webSrc, 'lib/transcriptPlaceholder.ts')],
  'nini-chat-enter-',
);
const { transcriptPlaceholder } = await helperBuild.load('transcriptPlaceholder.js');

test('三态：有消息 → content；没读到 → skeleton；读完了确实为空 → empty', () => {
  // 缓存命中 / 流式追加过：首帧就要渲染内容，historyReady 落后也一样。
  assert.equal(transcriptPlaceholder({ messageCount: 1, historyReady: false }), 'content');
  assert.equal(transcriptPlaceholder({ messageCount: 37, historyReady: true }), 'content');
  // 还没读到这一页：骨架，绝不走「还没有消息」。
  assert.equal(transcriptPlaceholder({ messageCount: 0, historyReady: false }), 'skeleton');
  // 读完了确实没有消息：保留原来的空态语义。
  assert.equal(transcriptPlaceholder({ messageCount: 0, historyReady: true }), 'empty');
});

/* ------------------------------------------------------- 2. the source guard */

const chatView = read('components', 'ChatView.tsx');

test('ChatView 没有 chat-loading 整屏空态，改用 chat-skeleton 骨架行', () => {
  assert.doesNotMatch(chatView, /data-testid="chat-loading"/, 'the full-screen loading state must be gone');
  assert.doesNotMatch(chatView, /className="chat-loading"/, 'no chat-loading block either');
  assert.match(chatView, /data-testid="chat-skeleton"/, 'the skeleton container must exist');
  assert.match(chatView, /data-testid="chat-skeleton-row"/, 'the skeleton rows must exist');
  const rows = /const SKELETON_ROWS = \[([^\]]*)\]/.exec(chatView);
  assert.ok(rows, 'SKELETON_ROWS must be a module constant');
  const count = rows[1].split(',').filter((entry) => entry.trim()).length;
  assert.ok(count >= 3 && count <= 4, `expected 3–4 skeleton rows, got ${count}`);
});

test('ChatView 用三态分支，且保留 empty.messages 与历史分页', () => {
  assert.match(
    chatView,
    /const placeholder = transcriptPlaceholder\(\{/,
    'the decision must come from the shared helper',
  );
  assert.match(chatView, /placeholder === 'skeleton' \? \(/, 'skeleton branch');
  assert.match(chatView, /placeholder === 'empty' \? \(/, 'empty branch');
  // 「确实没有消息」的原语义还在。
  assert.match(chatView, /<p className="muted">\{t\('empty\.messages'\)\}<\/p>/, 'empty.messages stays');
  // 历史分页（加载更早的消息）不受影响。
  assert.match(chatView, /data-testid="chat-load-older"/, 'older-page button stays');
  assert.match(chatView, /history\.loading/, 'the paging spinner state stays');
  assert.match(chatView, /const added = await loadOlder\(id\)/, 'scroll-to-top still pages older history');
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
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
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
// `tsc` keeps the `@nini/sdk-ts` specifier verbatim; point it at the same program's
// compiled SDK (the seam `request-hygiene.test.mjs` / `offline-read.test.mjs` use).
const sdkOut = path.join(buildDir, 'packages/nini-sdk-ts/src/index.js');
const rewrite = (dir) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      rewrite(full);
      continue;
    }
    if (!entry.endsWith('.js')) continue;
    const source = readFileSync(full, 'utf8');
    if (!source.includes('@nini/sdk-ts')) continue;
    writeFileSync(full, source.split('"@nini/sdk-ts"').join(JSON.stringify(sdkOut)));
  }
};
rewrite(path.join(buildDir, 'apps'));

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);

test.after(() => {
  helperBuild.cleanup();
  rmSync(outDir, { recursive: true, force: true });
});

const NOW = '2026-12-11T00:00:00.000Z';
const SESSION = 'ses_cached';
const OTHER = 'ses_other';

const SESSION_ROW = {
  id: SESSION,
  title: '缓存命中的会话',
  cwd: '/tmp/cached',
  status: 'idle',
  created_at: NOW,
  updated_at: NOW,
};

/** A transport (NiniClient shape) that answers every read and records its paths. */
function loggingTransport(log) {
  return {
    transport: {
      request: async (method, pathname) => {
        log.push(`${method} ${pathname}`);
        if (/\/snapshot/.test(pathname)) {
          return {
            session: SESSION_ROW,
            messages: [],
            parts: [],
            last_seq: 1,
            has_more: false,
            oldest_seq: null,
          };
        }
        if (/\/messages/.test(pathname)) return { messages: [], parts: [], has_more: false };
        return { items: [] };
      },
    },
    listSessions: async () => ({ items: [] }),
    listMessages: async (_id, _limit) => ({ messages: [], parts: [] }),
  };
}

/**
 * Both sessions are in the list; `active` is the one open before the click.
 * `withCache` decides whether the target page is already in the store — exactly
 * the difference between a switch back and a cold open.
 */
function seed({ log, withCache, active }) {
  const cachedMessages = ['msg_1', 'msg_2'];
  const messageById = Object.fromEntries(
    cachedMessages.map((id, index) => [
      id,
      { id, session: SESSION, role: index === 0 ? 'user' : 'assistant', created_at: NOW },
    ]),
  );
  const partById = {
    prt_1: { id: 'prt_1', message_id: 'msg_1', type: 'text', text: '缓存里的问题' },
    prt_2: { id: 'prt_2', message_id: 'msg_2', type: 'text', text: '缓存里的回答' },
  };
  useStore.setState({
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities: [] },
    status: 'connected',
    booted: true,
    visible: true,
    transport: loggingTransport(log),
    sessions: {
      [SESSION]: SESSION_ROW,
      [OTHER]: { ...SESSION_ROW, id: OTHER, title: '另一个会话' },
    },
    sessionOrder: [SESSION, OTHER],
    activeSessionId: active,
    messages: withCache ? { [SESSION]: cachedMessages } : {},
    messageById: withCache ? messageById : {},
    parts: withCache ? { msg_1: ['prt_1'], msg_2: ['prt_2'] } : {},
    partById: withCache ? partById : {},
    historyLoaded: withCache ? { [SESSION]: true } : {},
    history: withCache ? { [SESSION]: { hasMore: false, oldestSeq: 0, loading: false } } : {},
    toasts: [],
    jobs: {},
    jobsLoaded: {},
    queues: {},
    gitProbe: null,
    gitStatus: null,
    gitError: null,
    gitLoading: false,
    gitPanelOpen: false,
  });
}

/** What `ChatView` reads for the open session — the first frame's inputs. */
function firstFrame() {
  const state = useStore.getState();
  const id = state.activeSessionId;
  return {
    messageCount: (state.messages[id] ?? []).length,
    historyReady: state.historyLoaded[id] === true,
  };
}

test('缓存命中：点进会话的同步 state 就有消息 → content，且 0 次历史读', async () => {
  const log = [];
  seed({ log, withCache: true, active: OTHER });

  const pending = useStore.getState().selectSession(SESSION);
  // 点击 dispatch 之后、任何 await 之前 —— React 首帧读到的就是这个 state。
  const frame = firstFrame();
  assert.deepEqual(
    frame,
    { messageCount: 2, historyReady: true },
    'the first frame must already hold the cached page',
  );
  assert.equal(
    transcriptPlaceholder(frame),
    'content',
    'a cached session must paint its messages, never a skeleton or an empty state',
  );
  const cachedIds = useStore.getState().messages[SESSION];
  assert.deepEqual(cachedIds, ['msg_1', 'msg_2'], 'cached order survives the switch');

  await pending;

  const historyReads = log.filter((entry) => /\/snapshot|\/messages/.test(entry));
  assert.deepEqual(
    historyReads,
    [],
    `a loaded session must not re-read history (got ${JSON.stringify(log)})`,
  );
  // The page is still there and nothing was marked "loading".
  assert.deepEqual(useStore.getState().messages[SESSION], ['msg_1', 'msg_2']);
  assert.equal(useStore.getState().history[SESSION].loading, false);
  console.log(`[首帧-缓存] 同步 state = ${JSON.stringify(frame)} · 历史读 ${historyReads.length} 次 · 其它请求 ${JSON.stringify(log)}`);
});

test('未缓存：同步 state 无消息 → skeleton（不是 empty.messages），snapshot 只发一次', async () => {
  const log = [];
  seed({ log, withCache: false, active: OTHER });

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

  const snapshots = log.filter((entry) => /\/snapshot/.test(entry));
  assert.equal(snapshots.length, 1, `exactly one snapshot read, got ${JSON.stringify(log)}`);
  console.log(`[首帧-未缓存] 同步 state = ${JSON.stringify(frame)} · snapshot ${snapshots.length} 次`);
});
