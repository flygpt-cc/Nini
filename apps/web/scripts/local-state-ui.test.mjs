#!/usr/bin/env node
/**
 * T730 / C6 — a local copy **says so**, in the UI, without lying.
 *
 *   node apps/web/scripts/local-state-ui.test.mjs
 *
 * ADR `docs/nini/local-db/20261212-t694-agent-sessions-local-db-adr.md`:
 * §8.1 (two states + orthogonal `truncated`), §v2.1-3 (offline never demotes),
 * §14 (置位 / 持久 / 不误报). What is pinned here, at the two seams the user can
 * actually see:
 *
 *   1. **置位 → 标记**：a complete `(host0, agent)` round trip that stops listing
 *      a row demotes it in the layer **and** the row on screen carries
 *      `local_state: 'replicas'` on the same tick — the sidebar renders the
 *      「仅本地副本」 pill with a 「可能不是最新」 tooltip;
 *   2. **live 没有标记**：the same page's listed row renders no pill, and a wire
 *      row parses with no `local_state` at all (the console never invents one);
 *   3. **`truncated` 只在 truncated 时出现**：the copy banner grows the
 *      「更早的历史本机取不到」 line only for `truncated === true`, and never
 *      without `replicas` (a live window is just pagination);
 *   4. **`session_missing` 说人话**：409 `session_missing` and a 404 on a session
 *      read produce 「这个会话已经不在了」, with no `（HTTP …）` anywhere; other
 *      failures keep the neutral 「加载失败」;
 *   5. **离线不误报**：a failed list request demotes **nothing** (zero
 *      `markReplicas` calls, no row gains `replicas`), and a row that was already
 *      a copy keeps its pill across an offline boot — offline is 「可能不是最新」,
 *      never 「副本」 (§v2.1-3).
 *
 * The store half runs the real actions (`refreshSessions`) against a fake
 * transport + fake local provider, exactly like `scope-reconcile.test.mjs`; the
 * copy half renders the real components with `react-dom/server` (same harness as
 * `bottom-tabs.test.mjs`), so the assertions are about rendered HTML, not about a
 * helper's return value.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rewriteWorkspaceSpecifiers, WORKSPACE_PATHS } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ===================================================== build A: the store */

const storeOut = mkdtempSync(path.join(os.tmpdir(), 'nini-local-state-ui-store-'));
const storeBuild = path.join(storeOut, 'build');
const storeTsconfig = path.join(storeOut, 'tsconfig.test.json');
writeFileSync(
  storeTsconfig,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        jsx: 'react-jsx',
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: storeBuild,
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
execFileSync(tscBin, ['-p', storeTsconfig], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(storeBuild, 'node_modules'), 'dir');

// `tsc` keeps the bare workspace specifiers verbatim; point the emit at the
// compiled sources of the same program (`@nini/sdk-ts`, `@nini/client-data`).
rewriteWorkspaceSpecifiers(path.join(storeBuild, 'apps'), storeBuild);

const { useStore } = await import(
  pathToFileURL(path.join(storeBuild, 'apps/web/src/store/useStore.js')).href
);
const tap = await import(pathToFileURL(path.join(storeBuild, 'apps/web/src/lib/localTap.js')).href);
const parse = await import(pathToFileURL(path.join(storeBuild, 'apps/web/src/lib/parse.js')).href);
const localStateUi = await import(
  pathToFileURL(path.join(storeBuild, 'apps/web/src/lib/localStateUi.js')).href
);

/* ================================================ build B: the components */

const copyOut = mkdtempSync(path.join(os.tmpdir(), 'nini-local-state-ui-copy-'));
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(copyOut, 'node_modules'), 'dir');
execFileSync(
  tscBin,
  [
    path.join(webDir, 'src/components/CopyMark.tsx'),
    path.join(webDir, 'src/lib/localStateUi.ts'),
    '--outDir',
    copyOut,
    '--rootDir',
    repoRoot,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--jsx',
    'react-jsx',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { ChatReplicaNotice, SessionReplicaBadge } = require(
  path.join(copyOut, 'apps/web/src/components/CopyMark.js'),
);

test.after(() => {
  rmSync(storeOut, { recursive: true, force: true });
  rmSync(copyOut, { recursive: true, force: true });
});

/* ---------------------------------------------------------------- fixtures */

const NOW = '2026-12-12T00:00:00.000Z';
const AGENT = 'opencode';
const OTHER_AGENT = 'workbuddy';
const CORE_AGENT = 'nini';
const MULTI = ['agents.multi', 'projects.list'];

const agentInfo = (id, overrides = {}) => ({
  id,
  name: id,
  transport: 'stdio',
  default: false,
  running: true,
  capabilities: {},
  error: null,
  ...overrides,
});

const STOCK = {
  items: [
    agentInfo(CORE_AGENT, { transport: 'core', default: true }),
    agentInfo(AGENT),
    agentInfo(OTHER_AGENT),
  ],
  default: CORE_AGENT,
};

/** A local `sessions` row (what the database holds). */
function localRow(id, agent, extra = {}) {
  return {
    id,
    title: `会话 ${id}`,
    cwd: null,
    model: null,
    status: 'idle',
    created_at: NOW,
    updated_at: NOW,
    pinned_at: null,
    agent,
    ...extra,
  };
}

function wireRow(id, agent) {
  return {
    id,
    title: `会话 ${id}`,
    cwd: null,
    model: null,
    status: 'idle',
    created_at: NOW,
    updated_at: NOW,
    agent,
  };
}

const OMIT = Symbol('omit');
function pageBody({ items = [], hasMore = false, pinned = OMIT } = {}) {
  const body = { items, has_more: hasMore, next_before: null };
  if (pinned !== OMIT) body.pinned = pinned;
  return body;
}

/** A local provider that behaves like the real layer's mark (whole-row write). */
function fakeLocal(rows) {
  const store = rows.map((row) => ({ ...row }));
  const calls = { readSessions: 0, markReplicas: [] };
  return {
    store,
    calls,
    provider: {
      readSessions: async () => {
        calls.readSessions += 1;
        return store;
      },
      readSession: async () => undefined,
      writeSession: async () => 0,
      writeSummaries: async (docs) => docs.length,
      markReplicas: async (updates) => {
        calls.markReplicas.push(updates);
        for (const update of updates) {
          const row = store.find((entry) => entry.id === update.id);
          // The real layer owns I1 (`replicas ⇒ has_body`) and skips a bodyless
          // row; the fixture models a row that *has* a body, so it moves.
          if (row) {
            row.local_state = 'replicas';
            row.last_seen_at = update.last_seen_at;
          }
        }
        return updates.length;
      },
      status: { open: true, database_name: 'nini-client-test' },
    },
  };
}

/** A transport that answers one body (or throws, for the offline case). */
function fakeTransport(body) {
  const request = async (method, requestPath) => {
    if (typeof body === 'function') return body(requestPath);
    if (body instanceof Error) throw body;
    return body;
  };
  return {
    transport: {
      transport: { request },
      listSessions: async () => body,
    },
  };
}

const resetStore = ({ transport = null, agentFilter = null } = {}) => {
  useStore.setState({
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities: MULTI },
    status: transport ? 'connected' : 'offline',
    statusDetail: undefined,
    booted: true,
    visible: true,
    transport,
    sessions: {},
    sessionOrder: [],
    pinnedIds: [],
    activeSessionId: undefined,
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
    agents: STOCK,
    agentFilter,
    selectedProject: null,
    gitProbe: null,
    gitStatus: null,
    switchTarget: null,
  });
};

const resetLocal = () => {
  tap.setLocalReadProvider(null);
  tap.detachLocalTap();
};

const noHttp = (text) => !/HTTP\s*\d{3}/.test(text);

/* ================================================== 1. 置位 → 行上有标记 */

test('置位：完整往返之后，消失的行在**内存里也是** replicas，行渲染出「仅本地副本」', async () => {
  resetLocal();
  resetStore({ agentFilter: AGENT });
  const local = fakeLocal([localRow('ses_seen', AGENT), localRow('ses_gone', AGENT)]);
  tap.setLocalReadProvider(local.provider);
  const net = fakeTransport(
    pageBody({ items: [wireRow('ses_seen', AGENT)], hasMore: false, pinned: [] }),
  );
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });

  assert.equal(local.calls.markReplicas.length, 1, '一轮完整往返只置位一次');
  assert.deepEqual(
    local.calls.markReplicas[0].map((entry) => entry.id),
    ['ses_gone'],
    '只有本 scope 里本轮没有列出的行',
  );

  const sessions = useStore.getState().sessions;
  assert.equal(
    sessions.ses_gone?.local_state,
    'replicas',
    '数据库写完必须重绘内存行，否则标记要等到下次冷启动才出现',
  );
  assert.equal(sessions.ses_seen?.local_state, undefined, '本轮列出的行仍是 live');

  const pill = renderToStaticMarkup(
    createElement(SessionReplicaBadge, { session: sessions.ses_gone }),
  );
  assert.match(pill, /data-testid="session-replica-badge"/);
  assert.match(pill, /仅本地副本/, '行上要有「仅本地副本」');
  assert.match(pill, /title="这是本机保存的副本，可能不是最新"/, 'tooltip 必须说「可能不是最新」');

  resetLocal();
});

test('live 行没有标记：同一页里被列出的行不渲染 pill，wire 行也不会凭空长出副本态', async () => {
  resetLocal();
  resetStore({ agentFilter: AGENT });
  const local = fakeLocal([localRow('ses_seen', AGENT), localRow('ses_gone', AGENT)]);
  tap.setLocalReadProvider(local.provider);
  useStore.setState({
    transport: fakeTransport(
      pageBody({ items: [wireRow('ses_seen', AGENT)], hasMore: false, pinned: [] }),
    ).transport,
  });

  await useStore.getState().refreshSessions({ cache: false });

  const live = useStore.getState().sessions.ses_seen;
  assert.ok(live, '被列出的行在列表里');
  assert.equal(
    renderToStaticMarkup(createElement(SessionReplicaBadge, { session: live })),
    '',
    'live 行不渲染任何标记',
  );

  const wire = parse.parseSession(wireRow('ses_wire', AGENT));
  assert.equal('local_state' in wire, false, '服务端行没有 local_state，客户端不得自行补一个');
  assert.equal('truncated' in wire, false);

  resetLocal();
});

/* ================================= 3. truncated 只在 truncated 时出现 */

test('truncated：副本行 + truncated 才有「更早的历史本机取不到」', () => {
  const replica = localRow('ses_gone', AGENT, { local_state: 'replicas', truncated: true });
  const html = renderToStaticMarkup(createElement(ChatReplicaNotice, { session: replica }));
  assert.match(html, /data-testid="chat-replica-banner"/);
  assert.match(html, /这是本机副本，可能不是最新/);
  assert.match(html, /data-testid="chat-replica-truncated"/);
  assert.match(html, /更早的历史本机取不到/);

  // 有副本、但没有 truncated：只剩第一句。
  const plain = renderToStaticMarkup(
    createElement(ChatReplicaNotice, {
      session: localRow('ses_gone', AGENT, { local_state: 'replicas' }),
    }),
  );
  assert.match(plain, /这是本机副本，可能不是最新/);
  assert.doesNotMatch(plain, /chat-replica-truncated/, '没截断就不许说「取不到」');

  // `truncated` 是正交事实：live 行即使被截断也不出现副本条（那只是分页窗口）。
  const liveTruncated = renderToStaticMarkup(
    createElement(ChatReplicaNotice, { session: localRow('ses_live', AGENT, { truncated: true }) }),
  );
  assert.equal(liveTruncated, '', 'truncated 单独不足以宣称「本机副本」');

  // 「可能不是最新」不会和「更早的历史取不到」互相矛盾：两条是并列的定性 + 事实。
  assert.deepEqual(localStateUi.replicaNoticeCopy({ local_state: 'replicas', truncated: true }), {
    title: '这是本机副本，可能不是最新',
    truncated: '更早的历史本机取不到',
  });
  assert.equal(localStateUi.replicaNoticeCopy({ local_state: 'live', truncated: true }), null);
});

/* ========================================= 4. session_missing 说人话 */

test('session_missing / 404 给可读文案，不再是 `…（HTTP 409）`', () => {
  const missing = Object.assign(new Error('会话不存在'), {
    status: 409,
    code: 'session_missing',
  });
  const copy = localStateUi.sessionGoneCopy(missing);
  assert.ok(copy, '409 session_missing 必须被识别');
  assert.match(copy.title, /这个会话已经不在了/);
  assert.match(copy.body, /本机只保留了上次同步的副本/);
  assert.equal(localStateUi.historyFailureText(missing), copy.line);
  assert.ok(noHttp(localStateUi.historyFailureText(missing)), '页面上不能出现 HTTP 状态码');

  // 会话读的 404：同样按「已经不在了」说。
  const notFound = Object.assign(new Error('not found'), { status: 404, code: 'not_found' });
  assert.match(localStateUi.historyFailureText(notFound), /这个会话已经不在了/);

  // 别的失败保持中性文案：既不冒充「不在了」，也不泄露 HTTP 状态码。
  const boom = Object.assign(new Error('boom'), { status: 500, code: 'internal' });
  assert.equal(localStateUi.historyFailureText(boom), '加载失败');
  assert.ok(noHttp(localStateUi.historyFailureText(boom)));
  assert.equal(localStateUi.sessionGoneCopy(boom), null);
  assert.equal(localStateUi.sessionGoneCopy(null), null);
  // `strict404` 让「这个 daemon 上没有这条路由」不被误报成「会话被删了」。
  assert.equal(localStateUi.sessionGoneCopy(notFound, { strict404: true }), null);
});

/* ================================================= 5. 离线不误报 */

test('离线：列表请求失败不置位任何行；已存在的副本标记在离线启动时仍在', async () => {
  resetLocal();
  resetStore({ agentFilter: AGENT });
  // 一个「所有行都是 live」的库（§v2.1-3 的反例场景）。
  const local = fakeLocal([
    localRow('ses_a', AGENT, { local_state: 'live' }),
    localRow('ses_b', AGENT, { local_state: 'live' }),
  ]);
  tap.setLocalReadProvider(local.provider);
  useStore.setState({
    transport: fakeTransport(
      Object.assign(new Error('network down'), { status: 0, code: 'network_error' }),
    ).transport,
  });

  await useStore.getState().refreshSessions({ cache: false });

  assert.equal(local.calls.markReplicas.length, 0, '离线/失败一律不写 local_state（§v2.1-3）');
  const sessions = useStore.getState().sessions;
  assert.ok(sessions.ses_a && sessions.ses_b, '失败也不许把本地行擦掉');
  for (const id of ['ses_a', 'ses_b']) {
    assert.notEqual(sessions[id].local_state, 'replicas', `${id} 不得因离线被标成副本`);
    assert.equal(
      renderToStaticMarkup(createElement(SessionReplicaBadge, { session: sessions[id] })),
      '',
      '离线不误报：没有副本行就没有 pill',
    );
  }

  // 已经在（在线那轮）置位的行：离线重启后标记必须还在（§14「离线持久」）。
  resetLocal();
  const offlineStore = fakeLocal([localRow('ses_gone', AGENT, { local_state: 'replicas' })]);
  tap.setLocalReadProvider(offlineStore.provider);
  resetStore({ agentFilter: AGENT });
  useStore.setState({
    transport: fakeTransport(
      Object.assign(new Error('network down'), { status: 0, code: 'network_error' }),
    ).transport,
  });

  await useStore.getState().refreshSessions({ cache: false });

  const kept = useStore.getState().sessions.ses_gone;
  assert.equal(kept?.local_state, 'replicas', '离线不改状态（§v2.1-3）：副本仍是副本');
  assert.match(
    renderToStaticMarkup(createElement(SessionReplicaBadge, { session: kept })),
    /仅本地副本/,
    '离线启动时标记仍在',
  );
  assert.equal(offlineStore.calls.markReplicas.length, 0, '离线不写状态');

  resetLocal();
});

test('可能不是最新：分页失败时的那句话只由已有状态派生（不落库、不加字段）', () => {
  const listSrc = readFileSync(path.join(webDir, 'src/components/SessionList.tsx'), 'utf8');
  assert.match(
    listSrc,
    /data-testid="session-replica-maybe-stale"/,
    '分页失败的重试行要带上「本机副本标记可能不是最新」',
  );
  assert.match(listSrc, /t\('session\.loadFailedStale'\)/);
  assert.match(listSrc, /!loadingMore && loadError &&/, '它只挂在既有的 sessionLoadError 上');
  // 没有新增持久字段：整条链上唯一的落地写入仍是 markReplicas。
  const storeSrc = readFileSync(path.join(webDir, 'src/store/useStore.ts'), 'utf8');
  assert.equal(
    (storeSrc.match(/local_state: 'replicas', last_seen_at/g) ?? []).length,
    2,
    '一处是发送给 layer 的更新，一处是从库里回读后的重绘；没有第三个写入点',
  );
  assert.match(storeSrc, /if \(!provider \|\| !mark\) return;/, '离线/无 layer 时直接返回');
});
