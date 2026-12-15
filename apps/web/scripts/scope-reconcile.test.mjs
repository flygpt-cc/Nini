#!/usr/bin/env node
/**
 * T727 / C3 — **`replicas` has exactly one setter** (ADR
 * `20261212-t694-agent-sessions-local-db-adr.md` §v2.1-2 + §v2.2).
 *
 *   node apps/web/scripts/scope-reconcile.test.mjs
 *
 * The store action is driven for real (`refreshSessions` / `loadMoreSessions`)
 * against a fake transport and a fake local provider, so what is pinned here is
 * the **decision**, not a helper's return value:
 *
 *   1. 置位 — a complete `(host0, agent)` round trip (`running` + wire
 *      `has_more=false` + trusted pager + `pinned` present) marks every local
 *      row of that agent that the page did not list — and only those (seen rows,
 *      other agents' rows and "all agents" scopes stay untouched);
 *   2. 不完整不置位 — four guards, one test each: wire `has_more=true`; no
 *      trusted pager **and** a exactly-full page; `pinned` key absent; agent not
 *      `running`;
 *   3. scope 飞行中复核 — an answer that lands after the filter moved must not
 *      demote anything (`listScoped` retries with `agent: null` on `unknown_agent`);
 *   4. source-grep — no write path refuses a row because of its `agent`, and no
 *      source file compares an agent id to the transport name literal.
 *
 * The layer owns I1 (`replicas ⇒ has_body`); its half is
 * `packages/nini-client-data/scripts/local-state.test.mjs`.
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
import { rewriteWorkspaceSpecifiers, WORKSPACE_PATHS } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ============================================================ build: store */

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-scope-reconcile-'));
const buildDir = path.join(outDir, 'build');
const tsconfigPath = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        jsx: 'react-jsx',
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

// `tsc` keeps the bare workspace specifiers verbatim; point the emit at the
// compiled sources of the same program (`@nini/sdk-ts`, `@nini/client-data`).
rewriteWorkspaceSpecifiers(path.join(buildDir, 'apps'), buildDir);

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const tap = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/localTap.js')).href);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* ---------------------------------------------------------------- fixtures */

const NOW = '2026-12-12T00:00:00.000Z';
const AGENT = 'opencode';
const OTHER_AGENT = 'workbuddy';
const CORE_AGENT = 'nini';
const MINUTE = 60_000;

const catalogue = (items) => ({ items, default: items[0]?.id ?? '' });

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

/** The stock directory: the core profile (transport `core`) + two agents. */
const STOCK = catalogue([
  agentInfo(CORE_AGENT, { transport: 'core', default: true }),
  agentInfo(AGENT),
  agentInfo(OTHER_AGENT),
]);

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

/** A wire row (what `GET /api/sessions` lists). */
function wireRow(id, agent, minutesAgo = 0) {
  return {
    id,
    title: `会话 ${id}`,
    cwd: null,
    model: null,
    status: 'idle',
    created_at: NOW,
    updated_at: new Date(Date.parse(NOW) - minutesAgo * MINUTE).toISOString(),
    agent,
  };
}

/**
 * The raw (pre-parse) page body. `pinned` is included only when the test passes
 * it **explicitly** — omitting it is exactly the "pin lookup failed" shape
 * (`parseSessionsPage` then leaves `page.pinned === undefined`).
 */
const OMIT = Symbol('omit');

function pageBody({ items = [], hasMore = false, pinned = OMIT, nextBefore = null } = {}) {
  const body = { items, has_more: hasMore, next_before: nextBefore };
  if (pinned !== OMIT) body.pinned = pinned;
  return body;
}

/** A transport whose one list answer is `body` (optionally gated for a race). */
function fakeTransport(body) {
  const calls = [];
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let gated = false;
  return {
    calls,
    gateNow: () => {
      gated = true;
    },
    release: () => release(),
    transport: {
      // The store's transport is a `NiniClient`-shaped object: scoped reads go
      // through `client.transport.request`, so the double nests one level.
      transport: {
        request: async (method, requestPath) => {
          calls.push(`${method} ${requestPath}`);
          if (gated) await gate;
          return typeof body === 'function' ? body(requestPath) : body;
        },
      },
      listSessions: async () => body,
    },
  };
}

/** A fake local layer: `readSessions` answers `rows`, `markReplicas` records. */
function fakeLocal(rows) {
  const calls = { readSessions: 0, markReplicas: [], writeSummaries: [] };
  return {
    calls,
    provider: {
      readSessions: async () => {
        calls.readSessions += 1;
        return rows;
      },
      readSession: async () => undefined,
      writeSession: async () => 0,
      writeSummaries: async (docs) => {
        calls.writeSummaries.push(docs);
        return docs.length;
      },
      markReplicas: async (updates) => {
        calls.markReplicas.push(updates);
        return updates.length;
      },
      status: { open: true, database_name: 'nini-client-test' },
    },
  };
}

const resetStore = ({
  transport = null,
  capabilities,
  agents = null,
  agentFilter = null,
  selectedProject = null,
} = {}) => {
  useStore.setState({
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities },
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
    agents,
    agentFilter,
    selectedProject,
    gitProbe: null,
    gitStatus: null,
    switchTarget: null,
  });
};

const resetLocal = () => {
  tap.setLocalReadProvider(null);
  tap.detachLocalTap();
};

const MULTI = ['agents.multi', 'projects.list'];

/** The standard "scope has three local rows, the page lists one" fixture. */
function threeRowFixture() {
  return [
    localRow('ses_seen', AGENT),
    localRow('ses_gone', AGENT),
    localRow('ses_other_agent', OTHER_AGENT),
  ];
}

/* ------------------------------------------------------------- 1. 置位 */

test('置位：完整往返 → 该 agent 消失的行变 replicas，seen / 别的 agent 不动', async () => {
  resetLocal();
  resetStore({ capabilities: MULTI, agents: STOCK, agentFilter: AGENT });
  const local = fakeLocal(threeRowFixture());
  tap.setLocalReadProvider(local.provider);
  const net = fakeTransport(
    pageBody({ items: [wireRow('ses_seen', AGENT)], hasMore: false, pinned: [] }),
  );
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });

  assert.equal(local.calls.markReplicas.length, 1, '一轮完整往返只置位一次');
  const [updates] = local.calls.markReplicas;
  assert.deepEqual(
    updates.map((entry) => entry.id),
    ['ses_gone'],
    '只有本 scope 里未出现在本轮 seen 的行；seen 行与别的 agent 的行都不在内',
  );
  assert.ok(updates.every((entry) => entry.local_state === 'replicas'));
  resetLocal();
});

test('置位：pinned 里的会话也算 seen（页外置顶行不能被误标消失）', async () => {
  resetLocal();
  resetStore({ capabilities: MULTI, agents: STOCK, agentFilter: AGENT });
  const local = fakeLocal([localRow('ses_pinned', AGENT), localRow('ses_gone', AGENT)]);
  tap.setLocalReadProvider(local.provider);
  const net = fakeTransport(
    pageBody({
      items: [wireRow('ses_seen', AGENT)],
      hasMore: false,
      pinned: [wireRow('ses_pinned', AGENT)],
    }),
  );
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });

  const [updates] = local.calls.markReplicas;
  assert.deepEqual(
    updates.map((entry) => entry.id),
    ['ses_gone'],
    'pinned 是独立取回的，必须并入 seen',
  );
  resetLocal();
});

test('置位：翻到最后一页才算完整，seen 跨页累积（第二页不能把第一页的行判消失）', async () => {
  resetLocal();
  resetStore({ capabilities: MULTI, agents: STOCK, agentFilter: AGENT });
  const local = fakeLocal([
    localRow('ses_p1', AGENT),
    localRow('ses_p2', AGENT),
    localRow('ses_gone', AGENT),
  ]);
  tap.setLocalReadProvider(local.provider);
  const net = fakeTransport((requestPath) =>
    requestPath.includes('before=')
      ? pageBody({ items: [wireRow('ses_p2', AGENT)], hasMore: false, pinned: [] })
      : pageBody({
          items: [wireRow('ses_p1', AGENT)],
          hasMore: true,
          pinned: [],
          nextBefore: 'cur:1',
        }),
  );
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });
  assert.equal(local.calls.markReplicas.length, 0, '第一页 has_more=true：还不完整，0 次置位');
  assert.equal(useStore.getState().sessionHasMore, true, 'the fixture must actually page');

  await useStore.getState().loadMoreSessions();
  assert.equal(local.calls.markReplicas.length, 1, '最后一页落地 → 这一次完整往返可以置位');
  assert.deepEqual(
    local.calls.markReplicas[0].map((entry) => entry.id),
    ['ses_gone'],
    'seen 是 items(p1) ∪ items(p2) ∪ pinned；第一页的行不能被第二页误判',
  );
  resetLocal();
});

test('T769 置位：同 agent 另一项目的行不被标 replicas；本 scope 未见行照常降级', async () => {
  resetLocal();
  const PROJECT_CAPS = [...MULTI, 'projects.select'];
  resetStore({
    capabilities: PROJECT_CAPS,
    agents: STOCK,
    agentFilter: AGENT,
    selectedProject: 'prj_a',
  });
  // Same agent in two projects: the page is a complete `project=prj_a` round
  // trip and says nothing about `prj_b` — only A's unseen row may be demoted.
  const baseRows = [
    localRow('ses_a_seen', AGENT, { project_id: 'prj_a' }),
    localRow('ses_a_gone', AGENT, { project_id: 'prj_a' }),
    localRow('ses_b_keep', AGENT, { project_id: 'prj_b' }),
    localRow('ses_b_other_agent', OTHER_AGENT, { project_id: 'prj_b' }),
    localRow('ses_a_other_agent', OTHER_AGENT, { project_id: 'prj_a' }),
  ];
  // A mutable local layer: `markReplicas` really marks, so the before/after
  // replicas set is what the database (not just the call log) would hold.
  const rows = baseRows.map((row) => ({ ...row }));
  const calls = { markReplicas: [] };
  const provider = {
    readSessions: async () => rows.map((row) => ({ ...row })),
    readSession: async () => undefined,
    writeSession: async () => 0,
    writeSummaries: async (docs) => docs.length,
    markReplicas: async (updates) => {
      calls.markReplicas.push(updates);
      const asked = new Map(updates.map((entry) => [entry.id, entry.local_state]));
      for (const row of rows) {
        if (asked.has(row.id)) row.local_state = asked.get(row.id);
      }
      return updates.length;
    },
    status: { open: true, database_name: 'nini-client-test' },
  };
  tap.setLocalReadProvider(provider);
  const net = fakeTransport(
    pageBody({
      items: [
        { ...wireRow('ses_a_seen', AGENT), project_id: 'prj_a' },
        { ...wireRow('ses_a_extra', AGENT), project_id: 'prj_a' },
      ],
      hasMore: false,
      pinned: [],
    }),
  );
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });

  assert.equal(net.calls.length, 1, 'one scoped list page');
  assert.match(net.calls[0], /project=prj_a/, 'the round trip is for project A');
  assert.match(net.calls[0], /agent=opencode/, 'and for this agent');
  assert.equal(calls.markReplicas.length, 1, '一轮完整往返只置位一次');
  assert.deepEqual(
    calls.markReplicas[0].map((entry) => entry.id),
    ['ses_a_gone'],
    'only A + this agent, unseen in the round trip; project B (same agent) and other agents stay live',
  );
  const replicasAfter = rows.filter((row) => row.local_state === 'replicas').map((row) => row.id);
  assert.deepEqual(
    replicasAfter,
    ['ses_a_gone'],
    'round trip 前后 replicas 集合只含真正不在本 scope 的行',
  );
  const bRow = rows.find((row) => row.id === 'ses_b_keep');
  assert.equal(bRow.local_state, undefined, '同 agent 另一项目的行不得被标成本地副本');
  assert.equal(rows.length, baseRows.length, 'no row is dropped from the local database');
  resetLocal();
});

test('不置位：?agent= 为 null（所有 agent）→ 0 次 reconcile', async () => {
  resetLocal();
  resetStore({ capabilities: MULTI, agents: STOCK, agentFilter: null });
  const local = fakeLocal(threeRowFixture());
  tap.setLocalReadProvider(local.provider);
  const net = fakeTransport(pageBody({ items: [], hasMore: false, pinned: [] }));
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });

  assert.equal(local.calls.markReplicas.length, 0, '所有 agent 的“完整”天然缺离线 agent');
  resetLocal();
});

test('不置位：core 行所属的 agent（transport=core）走不到 reconcile', async () => {
  resetLocal();
  resetStore({ capabilities: MULTI, agents: STOCK, agentFilter: CORE_AGENT });
  const local = fakeLocal([localRow('ses_core_gone', CORE_AGENT)]);
  tap.setLocalReadProvider(local.provider);
  const net = fakeTransport(pageBody({ items: [], hasMore: false, pinned: [] }));
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });

  assert.equal(local.calls.markReplicas.length, 0, 'core profile 的行是本机引擎的活行，不是副本');
  resetLocal();
});

/* --------------------------------------------- 2. 四个「不完整」分支 */

test('不完整 ①：wire has_more === true → 0 次置位', async () => {
  resetLocal();
  resetStore({ capabilities: MULTI, agents: STOCK, agentFilter: AGENT });
  const local = fakeLocal(threeRowFixture());
  tap.setLocalReadProvider(local.provider);
  const net = fakeTransport(
    pageBody({ items: [wireRow('ses_seen', AGENT)], hasMore: true, pinned: [] }),
  );
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });
  assert.equal(local.calls.markReplicas.length, 0, '还有更早的页 ⇒ 什么都不判');
  resetLocal();
});

test('不完整 ②：无可信 pager 且恰好满一页（30）→ 0 次置位（§v2.2 反例 3）', async () => {
  resetLocal();
  // A single-adapter daemon: no `agents.multi`, but `/api/agents` still names the
  // agent the console scopes to. Wire `has_more` is hard-coded false there, so a
  // full 30-row answer is "all I was asked for", not "all there is".
  resetStore({ capabilities: [], agents: STOCK, agentFilter: AGENT });
  const local = fakeLocal([localRow('ses_beyond_window', AGENT)]);
  tap.setLocalReadProvider(local.provider);
  const fullPage = Array.from({ length: 30 }, (_, index) => wireRow(`ses_${index}`, AGENT));
  const net = fakeTransport(pageBody({ items: fullPage, hasMore: false, pinned: [] }));
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });
  assert.equal(local.calls.markReplicas.length, 0, '满页无法区分“正好 30”与“≥30 被切”');

  resetLocal();
});

test('不置位（对照组）：无可信 pager 但不满一页（20）→ 正常置位', async () => {
  resetLocal();
  resetStore({ capabilities: [], agents: STOCK, agentFilter: AGENT });
  const local = fakeLocal([localRow('ses_gone', AGENT)]);
  tap.setLocalReadProvider(local.provider);
  const smallPage = Array.from({ length: 20 }, (_, index) => wireRow(`ses_${index}`, AGENT));
  const net = fakeTransport(pageBody({ items: smallPage, hasMore: false, pinned: [] }));
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });
  assert.equal(local.calls.markReplicas.length, 1, '不满一页 ⇒ 不可能被切 ⇒ 可判完整');
  assert.deepEqual(
    local.calls.markReplicas[0].map((entry) => entry.id),
    ['ses_gone'],
  );
  resetLocal();
});

test('不完整 ③：pinned 键缺省（pin 查询失败）→ 0 次置位', async () => {
  resetLocal();
  resetStore({ capabilities: MULTI, agents: STOCK, agentFilter: AGENT });
  const local = fakeLocal(threeRowFixture());
  tap.setLocalReadProvider(local.provider);
  const net = fakeTransport(
    pageBody({ items: [wireRow('ses_seen', AGENT)], hasMore: false }), // no `pinned`
  );
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });
  assert.equal(local.calls.markReplicas.length, 0, 'absence = unknown，不是“没有置顶”');
  resetLocal();
});

test('不完整 ④：agent 非 running（睡着应答空页）→ 0 次置位', async () => {
  resetLocal();
  const sleeping = catalogue([agentInfo(AGENT, { running: false }), agentInfo(OTHER_AGENT)]);
  resetStore({ capabilities: MULTI, agents: sleeping, agentFilter: AGENT });
  const local = fakeLocal(threeRowFixture());
  tap.setLocalReadProvider(local.provider);
  const net = fakeTransport(pageBody({ items: [], hasMore: false, pinned: [] }));
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });
  assert.equal(local.calls.markReplicas.length, 0, '唤醒失败的空页不是“权威不再报它”');
  resetLocal();
});

test('不完整 ⑤：caps 未加载（undefined）→ 无可信 pager → 满页不置位', async () => {
  resetLocal();
  resetStore({ capabilities: undefined, agents: STOCK, agentFilter: AGENT });
  const local = fakeLocal([localRow('ses_gone', AGENT)]);
  tap.setLocalReadProvider(local.provider);
  const fullPage = Array.from({ length: 30 }, (_, index) => wireRow(`ses_${index}`, AGENT));
  const net = fakeTransport(pageBody({ items: fullPage, hasMore: false, pinned: [] }));
  useStore.setState({ transport: net.transport });

  await useStore.getState().refreshSessions({ cache: false });
  assert.equal(local.calls.markReplicas.length, 0, '能力未加载 ⇒ 保守：不置位');
  resetLocal();
});

/* ---------------------------------- 3. scope 飞行中复核（§v2.2 反例 G） */

test('scope 飞行中复核：响应到达前过滤器已切换 → 旧响应不置位', async () => {
  resetLocal();
  resetStore({ capabilities: MULTI, agents: STOCK, agentFilter: AGENT });
  // Rows for **both** agents: a wrong implementation would demote the other
  // agent's row too, so the assertion is not vacuous.
  const local = fakeLocal(threeRowFixture());
  tap.setLocalReadProvider(local.provider);
  const net = fakeTransport(
    pageBody({ items: [wireRow('ses_seen', AGENT)], hasMore: false, pinned: [] }),
  );
  net.gateNow();
  useStore.setState({ transport: net.transport });

  const refresh = useStore.getState().refreshSessions({ cache: false });
  // Wait until the request is actually in flight (`?agent=opencode` already on
  // the wire, the answer gated), then move the filter. This is the shape of
  // `listScoped`'s silent `agent: null` retry: the response that lands is no
  // longer an answer about the scope it was requested under.
  for (let index = 0; index < 200 && net.calls.length === 0; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(net.calls.length, 1, 'the list read must have left the client');
  assert.match(
    net.calls[0],
    /agent=opencode/,
    'and it must carry the scope captured before the await',
  );
  useStore.setState({ agentFilter: OTHER_AGENT });
  net.release();
  await refresh;

  assert.equal(
    local.calls.markReplicas.length,
    0,
    'scopedAgent(get()) !== scopeAgent ⇒ 本轮跳过——否则整 agent 会被降级',
  );
  resetLocal();
});

/* -------------------------------------------------------- 4. source-grep */

/** The source text between a signature and its matching closing brace. */
function functionBody(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `source lacks the function "${signature}"`);
  const open = source.indexOf('{', start);
  assert.ok(open >= 0, `"${signature}" has no body`);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, index + 1);
    }
  }
  throw new Error(`unbalanced braces after "${signature}"`);
}

const clientDataSrc = path.join(repoRoot, 'packages/nini-client-data/src');
const read = (file) => readFileSync(file, 'utf8');

test('source-grep：reconcileScopeCompletion 复用 sessionInScope，不自己按 agent 判定', () => {
  const store = read(path.join(webDir, 'src/store/useStore.ts'));
  const signature = store.indexOf('async function reconcileScopeCompletion(');
  const open = store.indexOf('): Promise<void> {', signature);
  assert.ok(signature >= 0 && open > signature, 'the function signature must exist');
  const bodyStart = store.indexOf('{', open);
  let depth = 0;
  let bodyEnd = bodyStart;
  for (let index = bodyStart; index < store.length; index += 1) {
    if (store[index] === '{') depth += 1;
    else if (store[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        bodyEnd = index + 1;
        break;
      }
    }
  }
  const body = store.slice(bodyStart, bodyEnd);
  assert.match(
    body,
    /if \(!sessionInScope\(row, args\.scope\)\) continue;/,
    'T769: the one (project, agent) rule from lib/sessionScope, never a local copy',
  );
  assert.equal(
    /row\['agent'\]\s*[!=]==?/.test(body),
    false,
    'must not compare only row.agent — another project row shares the agent id',
  );
  assert.equal(body.includes('agentId'), false, 'the old agent-only scope shape is gone');
});

test('source-grep：写入路径没有「按 agent 拒写」的分支', () => {
  const localWeb = read(path.join(clientDataSrc, 'composition/local-web.ts'));
  for (const signature of [
    'async function writeSummaries(',
    'async function writeSession(',
    'async function markReplicas(',
  ]) {
    const body = functionBody(localWeb, signature);
    assert.ok(
      !/\brow\.agent\b|\brow\[['"]agent['"]\]|\bexisting\.agent\b|agent\s*[!=]==?/.test(body),
      `${signature} must not branch on the agent identity (副本的价值就是 agent 离线时它还在)`,
    );
  }

  const eventApply = read(path.join(clientDataSrc, 'application/event-apply.ts'));
  const sessionBranch = functionBody(eventApply, "case 'session.created':");
  assert.ok(
    !/agent\s*[!=]==?/.test(sessionBranch),
    'session.created/updated 投影不按 agent 决定写不写',
  );
});

test("source-grep：全仓没有把 'core' 当 agent id 比较的字面量", () => {
  const roots = [path.join(repoRoot, 'packages/nini-client-data/src'), path.join(webDir, 'src')];
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(ts|tsx|mjs|js)$/.test(entry)) continue;
      const lines = read(full).split('\n');
      lines.forEach((line, index) => {
        // Code, not prose: `sessionAgentFilter`/`agentClasses` name the
        // forbidden shape in their doc comments to explain why it is wrong.
        const code = line.trim();
        if (code.startsWith('*') || code.startsWith('//') || code.startsWith('/*')) return;
        // The bug shape §v2.1-1 forbids: an agent **id** compared to the
        // transport name. `item.transport === CORE_TRANSPORT` is the only
        // legitimate use, and it goes through the constant.
        if (/\bagent(?:_id)?\b\s*[!=]==?\s*['"]core['"]/.test(line)) {
          offenders.push(`${path.relative(repoRoot, full)}:${index + 1}: ${line.trim()}`);
        }
      });
    }
  };
  roots.forEach(walk);
  assert.deepEqual(
    offenders,
    [],
    `agent-id comparisons against the transport literal:\n${offenders.join('\n')}`,
  );
});

test("source-grep：CORE_TRANSPORT 是 'core' 字面量的唯一来源", () => {
  const source = read(path.join(webDir, 'src/lib/sessionAgentFilter.ts'));
  assert.match(
    source,
    /export const CORE_TRANSPORT = 'core';/,
    'the one definition stays in sessionAgentFilter',
  );
  const store = read(path.join(webDir, 'src/store/useStore.ts'));
  assert.equal(
    store.includes("=== 'core'") || store.includes("!== 'core'"),
    false,
    'useStore compares catalogue rows to CORE_TRANSPORT, never to the literal',
  );
});
