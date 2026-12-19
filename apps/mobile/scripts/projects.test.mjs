#!/usr/bin/env node
/**
 * Projects → sessions scoping (`GET /api/projects`, `GET /api/sessions?project=`).
 *
 *   node apps/mobile/scripts/projects.test.mjs
 *
 * What must hold (mirrors the web tests for the same feature, one test each):
 *
 *   1. no `projects.list` capability ⇒ no filter UI and **no `project=`** — the
 *      request is the SDK call the phone has always made;
 *   2. capable ⇒ the picker renders one row per project with its session count;
 *   3. picking a project puts `?project=<id>` on the first page *and* on every
 *      paging request;
 *   4. switching clears the rows, resets the cursor and issues exactly one new
 *      first-page request (a stale paging answer is dropped);
 *   5. the pick survives a restart (new store, same storage);
 *   6. the header line is `项目名 · 相对路径`, degrading to the project name
 *      alone when `sessions.path` is empty;
 *   7. `404 project_not_found` drops the pick, falls back to 全部项目, asks
 *      again and tells the user exactly once;
 *   8. with no project the URL is byte-for-byte what it was before this work.
 *
 * `src/sessions/projects.ts` has no runtime imports (type-only), so node's type
 * stripping loads it directly — same premise as `scripts/jobs.test.mjs`.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const {
  PROJECTS_CAPABILITY,
  createProjectScope,
  fetchSessionsPage,
  hasProjectsCapability,
  parseProjects,
  isProjectNotFound,
  parseSessionsPage,
  projectDisplayName,
  projectFilterOptions,
  projectScopeStorageKey,
  relativeToProject,
  sessionProjectLabel,
  sessionsPath,
} = await import(pathToFileURL(path.join(srcDir, 'sessions', 'projects.ts')).href);

/**
 * T756: every pick is keyed by the daemon it was made on. These tests are about
 * the *scope* (capability / request shape / 404 / paging), so they all speak to
 * one machine; `scope-per-server.test.mjs` owns the multi-machine cases.
 */
const SERVER = 'srv-a';

// T749: the same directory rule the store hands to the scope (`transport !==
// 'core'`), plus the UI's own copy of it.
const { parseAgents, projectScopeApplies } = await import(
  pathToFileURL(path.join(srcDir, 'agents', 'agents.ts')).href
);

const session = (id, extra = {}) => ({
  id,
  title: id,
  status: 'idle',
  created_at: '2026-12-07T10:00:00Z',
  updated_at: '2026-12-07T10:00:00Z',
  ...extra,
});

const page = (items, nextBefore = null) => ({
  items,
  hasMore: nextBefore !== null,
  nextBefore,
});

const projectNotFound = () =>
  Object.assign(new Error('project_not_found'), {
    name: 'NiniApiError',
    status: 404,
    code: 'project_not_found',
    body: { code: 'project_not_found' },
  });

/** AsyncStorage stand-in: one Map, shared by two "app launches" if wanted. */
function memoryStorage(seed) {
  const map = new Map();
  if (seed) {
    map.set(projectScopeStorageKey(SERVER), JSON.stringify({ project: seed }));
  }
  return {
    map,
    async getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
  };
}

/**
 * A scope wired to recorders. `pages` answers `loadPage` in order; an entry may
 * be a function `(query) => page` or an Error instance to reject with.
 */
function harness({
  capable = true,
  projects = [],
  pages = [],
  storage = memoryStorage(),
  agent,
  isProjectScopedAgent,
} = {}) {
  const calls = { projects: 0, pages: [] };
  const events = { onProjects: [], selection: [], resets: 0, pages: [], hasMore: [], gone: [] };
  const upcoming = [...pages];
  const scope = createProjectScope({
    isCapable: () => (typeof capable === 'function' ? capable() : capable),
    serverId: () => SERVER,
    lastServerId: () => SERVER,
    limit: 30,
    loadProjects: async () => {
      calls.projects += 1;
      return { items: projects };
    },
    loadPage: async (query) => {
      calls.pages.push({ ...query });
      const next = upcoming.length > 0 ? upcoming.shift() : page([]);
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(query) : next;
    },
    storage,
    // T749: the non-core (project-less) agent directory. `agent` is a mutable
    // holder (`{ current }`): the store owns the pick, `onAgentSelection` writes
    // it back exactly like `setSessionAgentFilterValue` does. Absent = unknown.
    ...(agent
      ? {
          agentId: () => agent.current,
          onAgentSelection: (next) => {
            agent.current = next;
          },
        }
      : {}),
    ...(isProjectScopedAgent ? { isProjectScopedAgent } : {}),
    onProjects: (rows) => events.onProjects.push(rows),
    onSelection: (id) => events.selection.push(id),
    onReset: () => {
      events.resets += 1;
    },
    onPage: (rows, info) => events.pages.push({ rows, info }),
    onHasMore: (value) => events.hasMore.push(value),
    onMoreError: (error) => (events.moreError = error),
    onProjectGone: (project) => events.gone.push(project),
    onError: (error) => {
      events.error = error;
    },
  });
  return { scope, calls, events, storage, upcoming };
}

const PROJECT_ROWS = [
  {
    id: 'p1',
    path: '/Users/jerry/nini',
    name: 'Nini',
    remote: null,
    last_used: '2026-12-07T09:00:00Z',
    sessions: ['s1', 's2', 's3'],
  },
  {
    id: 'p2',
    path: '/Users/jerry/other-repo',
    name: '',
    remote: 'origin',
    last_used: '2026-12-06T09:00:00Z',
    sessions: 7,
  },
];

/* ------------------------------------------------------- 1. capability gate */

test('能力位缺失：没有筛选 UI，请求也不带 project（走的还是 SDK 那次调用）', async () => {
  assert.equal(hasProjectsCapability(null), false);
  assert.equal(hasProjectsCapability([]), false);
  assert.equal(hasProjectsCapability(['sessions.pin']), false);
  assert.equal(hasProjectsCapability([PROJECTS_CAPABILITY]), true);

  const shared = memoryStorage('p1'); // a pick persisted against a newer daemon
  const { scope, calls, events } = harness({ capable: false, storage: shared });
  const started = await scope.start();

  assert.equal(started, true);
  assert.equal(scope.visible, false, 'no filter bar');
  assert.equal(scope.projectId, null, 'no scope is sent');
  assert.equal(calls.projects, 0, 'and /api/projects is never called');
  assert.equal(calls.pages.length, 1);
  assert.equal(calls.pages[0].project, null);
  assert.equal(events.onProjects[0].length, 0);

  // The store's request path: project === null ⇒ the SDK listSessions call,
  // zero transport requests (this is the "today" behaviour the test pins).
  const sdkCalls = [];
  const transportCalls = [];
  const http = {
    listSessions: async (...args) => {
      sdkCalls.push(args);
      return Object.assign([session('s1')], {
        items: [session('s1')],
        hasMore: false,
        nextBefore: null,
      });
    },
    transport: {
      request: async (...args) => {
        transportCalls.push(args);
        return {};
      },
    },
  };
  const result = await fetchSessionsPage(http, { limit: 30, before: null, project: null });
  assert.equal(sdkCalls.length, 1);
  assert.equal(transportCalls.length, 0, 'no project= request on an old daemon');
  assert.deepEqual(
    result.items.map((row) => row.id),
    ['s1'],
  );
});

/* ------------------------------------------------------ 2. the picker rows */

test('能力位在：项目列表渲染成 全部项目 + 每个项目（名字 + 会话数）', async () => {
  const { scope, calls, events } = harness({
    projects: PROJECT_ROWS,
    pages: [page([session('s1')])],
  });
  await scope.start();

  assert.equal(scope.visible, true);
  assert.equal(calls.projects, 1);
  const rows = events.onProjects.at(-1);
  assert.deepEqual(
    rows.map((row) => [row.id, row.name, row.sessionCount]),
    [
      ['p1', 'Nini', 3],
      ['p2', 'other-repo', 7], // no `name` on the wire → basename of `path`
    ],
  );

  const options = projectFilterOptions(rows);
  assert.deepEqual(options[0], { id: null, name: null, count: 10 }, '全部项目 with the total');
  assert.deepEqual(
    options.slice(1).map((row) => [row.id, row.name, row.count]),
    [
      ['p1', 'Nini', 3],
      ['p2', 'other-repo', 7],
    ],
  );

  // A malformed body never throws and never duplicates a row.
  assert.deepEqual(parseProjects({ items: [{ id: 'a' }, { id: 'a' }, null, 'x'] }), [
    {
      id: 'a',
      path: '',
      name: 'a',
      remote: null,
      lastUsed: null,
      sessionCount: 0,
    },
  ]);
  assert.deepEqual(parseProjects(undefined), []);
  assert.equal(projectDisplayName({ path: '/tmp/x/' }), 'x');
});

/* ------------------------------------------- 3. ?project= on every request */

test('选项目：第一页与分页都带 ?project=<id>', async () => {
  const { scope, calls, events } = harness({
    projects: PROJECT_ROWS,
    pages: [page([session('s1')]), page([session('a'), session('b')], 'c2'), page([session('c')])],
  });
  await scope.start();
  await scope.select('p1');
  assert.equal(calls.pages.at(-1).project, 'p1');
  assert.equal(calls.pages.at(-1).before, null);
  assert.equal(calls.pages.at(-1).limit, 30);

  const received = await scope.more();
  assert.equal(received, 1);
  assert.deepEqual(calls.pages.at(-1), { limit: 30, before: 'c2', project: 'p1' });
  assert.equal(events.pages.at(-1).info.first, false);
  assert.equal(events.pages.at(-1).info.project, 'p1');

  // The exact URL the provider builds for such a page.
  assert.equal(sessionsPath(30, 'c2', 'p1'), '/api/sessions?limit=30&before=c2&project=p1');

  // ...and it is what goes on the wire (transport path, no SDK cache merge).
  const transportCalls = [];
  const http = {
    listSessions: async () => assert.fail('a scoped page must not use listSessions'),
    transport: {
      request: async (...args) => {
        transportCalls.push(args);
        return { items: [session('x')], has_more: true, next_before: 'n2' };
      },
    },
  };
  const result = await fetchSessionsPage(http, { limit: 30, before: 'c2', project: 'p1' });
  assert.deepEqual(transportCalls, [
    ['GET', '/api/sessions?limit=30&before=c2&project=p1', undefined, undefined],
  ]);
  assert.deepEqual(
    result.items.map((row) => row.id),
    ['x'],
  );
  assert.equal(result.hasMore, true);
  assert.equal(result.nextBefore, 'n2');
});

/* ------------------------------------------------ 4. switch = clear + reset */

test('切换项目：清空列表、重置游标，只发一次新的第一页请求', async () => {
  const { scope, calls, events } = harness({
    projects: PROJECT_ROWS,
    pages: [
      page([session('s1')], 'all-cursor'), // start (全部项目)
      page([session('s1'), session('s2')], 'p1-next'), // select p1
      page([session('z1'), session('z2')], 'p2-next'), // select p2
      page([session('z0')]), // the next page in p2
    ],
  });
  await scope.start();
  await scope.select('p1');
  const beforeSwitch = calls.pages.length;

  await scope.select('p2');
  assert.equal(events.resets, 2, 'one clear per switch');
  assert.equal(calls.pages.length, beforeSwitch + 1, 'exactly one new first page');
  assert.deepEqual(calls.pages.at(-1), { limit: 30, before: null, project: 'p2', fresh: false });

  // The old project's cursor is gone: paging continues from p2's own cursor.
  await scope.more();
  assert.deepEqual(calls.pages.at(-1), { limit: 30, before: 'p2-next', project: 'p2' });

  // Switching back to 全部项目 also clears and resets.
  await scope.select(null);
  assert.equal(events.resets, 3);
  assert.equal(calls.pages.at(-1).project, null);
  assert.equal(calls.pages.at(-1).before, null);
});

/* -------------------------------------------------------- 5. persistence */

test('持久化：重启 store 后选中的项目仍然生效', async () => {
  const storage = memoryStorage();
  const first = harness({
    projects: PROJECT_ROWS,
    pages: [page([]), page([session('s1')])],
    storage,
  });
  await first.scope.start();
  await first.scope.select('p1');
  assert.equal(first.scope.selectedId, 'p1');
  assert.equal(storage.map.get(projectScopeStorageKey(SERVER)), JSON.stringify({ project: 'p1' }));

  // A fresh store (new scope object, same storage) = app relaunched.
  const second = harness({ projects: PROJECT_ROWS, pages: [page([session('s1')])], storage });
  await second.scope.start();
  assert.equal(second.scope.selectedId, 'p1');
  assert.equal(second.scope.projectId, 'p1');
  assert.equal(second.calls.pages[0].project, 'p1', 'the first page after launch is scoped');
});

/* ---------------------------------------------------- 6. the header line */

test('头部显示 项目名 · 相对路径，path 为空时只显示项目名', () => {
  const projects = parseProjects({ items: PROJECT_ROWS });
  const label = (row, selectedProjectId = null) =>
    sessionProjectLabel({ session: row, projects, selectedProjectId });

  assert.equal(label(session('s1', { project: 'p1', path: 'src/api' })), 'Nini · src/api');
  assert.equal(label(session('s1', { project: 'p1', path: '' })), 'Nini');
  assert.equal(label(session('s1', { project: 'p1' })), 'Nini');
  assert.equal(
    label(session('s1', { project: 'p1', path: '/Users/jerry/nini/src' })),
    'Nini · src',
    'an absolute path is made project-relative',
  );
  assert.equal(label(session('s1', { project: 'p1', path: '/Users/jerry/nini' })), 'Nini');
  // The documented row field is `project_id` (`docs/API.md` §14.3); both names work.
  assert.equal(label(session('s1', { project_id: 'p2', path: 'apps' })), 'other-repo · apps');
  // `.` is the root itself, exactly like an empty path.
  assert.equal(label(session('s1', { project_id: 'p1', path: '.' })), 'Nini');
  // An older row without `project`: the scope it was loaded in still names it.
  assert.equal(label(session('s1', { path: 'apps' }), 'p2'), 'other-repo · apps');
  // Unknown project (or a daemon without projects): no line at all.
  assert.equal(label(session('s1', { project: 'nope', path: 'x' })), null);
  assert.equal(label(session('s1', { path: 'x' })), null);
  assert.equal(relativeToProject('', '/abs/path'), '/abs/path');
});

/* ------------------------------------------- 7. 404 project_not_found */

test('404 project_not_found：清选择、退回全部、只提示一次', async () => {
  const storage = memoryStorage();
  const failure = projectNotFound();
  const { scope, calls, events } = harness({
    storage,
    projects: PROJECT_ROWS,
    pages: [
      page([session('s1')]), // start
      failure, // select p1 → gone
      page([session('s2')]), // the automatic unscoped retry
      failure, // select p1 again → still gone
      page([session('s2')]),
    ],
  });
  await scope.start();
  const ok = await scope.select('p1');

  assert.equal(ok, true, 'the fallback page succeeded');
  assert.equal(scope.selectedId, null);
  assert.equal(scope.projectId, null);
  assert.equal(JSON.parse(storage.map.get(projectScopeStorageKey(SERVER))).project, null);
  assert.deepEqual(events.gone, [{ id: 'p1', name: 'Nini' }]);
  const last = calls.pages.at(-1);
  assert.equal(last.project, null, 'fell back to 全部项目');
  assert.equal(last.before, null);
  assert.equal(events.pages.at(-1).info.project, null);

  // Once per project: a second 404 for the same id does not re-toast.
  await scope.select('p1');
  assert.equal(events.gone.length, 1);
  assert.equal(scope.selectedId, null);

  // A plain 404 (some other route) must not drop the pick.
  assert.equal(
    isProjectNotFound(Object.assign(new Error('nope'), { status: 404, code: 'not_found' })),
    false,
  );
  assert.equal(isProjectNotFound(failure), true);
});

/* ------------------------------------------------- 8. byte-identical URL */

test('无项目：请求 URL 与改动前逐字节一致', async () => {
  assert.equal(sessionsPath(30, null, null), '/api/sessions?limit=30');
  assert.equal(sessionsPath(30, 'abc', null), '/api/sessions?limit=30&before=abc');
  assert.equal(sessionsPath(50, null, null), '/api/sessions?limit=50');

  const sdkCalls = [];
  const transportCalls = [];
  const http = {
    listSessions: async (...args) => {
      sdkCalls.push(args);
      return Object.assign([], { items: [], hasMore: false, nextBefore: null });
    },
    transport: {
      request: async (...args) => {
        transportCalls.push(args);
        return {};
      },
    },
  };

  await fetchSessionsPage(http, { limit: 30, before: null, project: null });
  await fetchSessionsPage(http, { limit: 30, before: 'abc', project: null });
  await fetchSessionsPage(http, { limit: 30, before: null, project: null, fresh: true });

  assert.deepEqual(sdkCalls, [
    [30, null, undefined],
    [30, 'abc', undefined],
    [30, null, { cache: false }],
  ]);
  assert.equal(transportCalls.length, 0);
});

/* --------------------------------------------- paging / dedupe edge cases */

test('连接顺序：/api/info 晚于首屏时，恢复的项目会把先到的全部项目页顶掉', async () => {
  // The screen's `writable` effect can fire before `/api/info` answered, so the
  // first page is unscoped; `start()` then restores a persisted pick. The rows
  // already on screen belong to the wrong scope and must be cleared.
  const storage = memoryStorage('p2');
  let capable = false;
  const { scope, calls, events } = harness({
    storage,
    capable: () => capable,
    projects: PROJECT_ROWS,
    pages: [page([session('all-1')]), page([session('p2-1')])],
  });

  await scope.refresh(); // no capability known yet → unscoped page
  assert.equal(calls.pages.at(-1).project, null);

  capable = true;
  await scope.start(); // capabilities landed → persisted pick applies
  assert.equal(calls.pages.at(-1).project, 'p2');
  assert.equal(events.resets, 1, 'the unscoped rows are dropped');
  assert.equal(scope.projectId, 'p2');
  // The catalogue was skipped while the capability was unknown — it
  // must be read once it lands, or the sheet lists 全部项目 with 0 sessions.
  assert.equal(calls.projects, 1, 'capabilities landed → /api/projects is read');
  assert.equal(events.onProjects.at(-1).length, 2, 'the picker rows are the real list');
});

test('分页与并发：切换后迟到的分页结果被丢弃，连接与挂载的两次刷新合并成一次', async () => {
  let releasePage;
  const gate = new Promise((resolve) => {
    releasePage = resolve;
  });
  const { scope, calls, events } = harness({
    projects: PROJECT_ROWS,
    pages: [
      page([session('s1')], 'c1'), // start
      page([session('s2')], 'c9'), // the one page both refreshes join
      () => gate.then(() => page([session('late')])), // paging, answered late
      page([session('z1')]), // select p2
    ],
  });
  await scope.start();

  // `refresh()` twice before the first answers: one request, shared promise.
  const [a, b] = await Promise.all([scope.refresh(), scope.refresh()]);
  assert.equal(a, true);
  assert.equal(b, true);
  assert.equal(calls.pages.length, 2);

  // A paging request in flight while the scope switches: its rows are dropped.
  const pending = scope.more();
  await scope.select('p2');
  releasePage();
  assert.equal(await pending, 0);
  assert.equal(events.pages.at(-1).info.project, 'p2');
  assert.equal(events.pages.at(-1).info.first, true);
});

test('parseSessionsPage：bare array / has_more without cursor / 缺 pinned 都不炸', () => {
  assert.deepEqual(parseSessionsPage([session('a')]), {
    items: [session('a')],
    hasMore: false,
    nextBefore: null,
  });
  const noCursor = parseSessionsPage({ items: [session('a')], has_more: true });
  assert.equal(noCursor.hasMore, false, 'has_more without a cursor must stop');

  const withPinned = parseSessionsPage({
    items: [session('a')],
    pinned: [session('p')],
    has_more: true,
    next_before: 'n1',
  });
  assert.deepEqual(
    withPinned.pinned.map((row) => row.id),
    ['p'],
  );
  assert.equal(withPinned.hasMore, true);
  assert.equal(withPinned.nextBefore, 'n1');
  assert.equal(parseSessionsPage({ items: [session('a')] }).pinned, undefined);
});

/* ------------------------------------- 9. T749: 非 core agent 不按项目归档 */

/**
 * The reported bug: `?agent=opencode&project=<any>` is **0 rows** on the
 * service (an adopted OpenCode session is deliberately outside every project
 * view, `projects_backfill.py`), while `?agent=opencode` alone is 183. Picking
 * OpenCode after a project was picked therefore showed an empty list.
 *
 * The fix lives in the request layer: an agent the directory says is *not*
 * project-scoped drops `project=` from this request only. The pick stays
 * persisted and comes back with a core agent.
 */
const NON_CORE = (agentId) => agentId !== 'opencode';

test('T749 非 core agent：请求不带 project、仍带 agent，选中的项目不丢', async () => {
  const agent = { current: null };
  const { scope, calls, events } = harness({
    projects: PROJECT_ROWS,
    pages: [
      page([session('s1')]), // start (全部项目, no agent)
      page([session('s1')]), // select p1
      page([session('o1')], 'cur:opencode'), // selectAgent opencode (paging cursor)
      page([session('o0')]), // more
    ],
    agent,
    isProjectScopedAgent: NON_CORE,
  });

  await scope.start();
  await scope.select('p1');
  assert.equal(calls.pages.at(-1).project, 'p1', 'a core/mixed scope still filters by project');

  const asks = calls.pages.length;
  await scope.selectAgent('opencode');
  assert.equal(agent.current, 'opencode', 'the store owns the pick');
  assert.equal(calls.pages.length, asks + 1, 'a switch is exactly one new first page');
  const last = calls.pages.at(-1);
  assert.equal(last.project, null, 'no project= for an agent that is not project-scoped');
  assert.equal(last.agent, 'opencode', 'agent= is still carried');
  assert.equal(last.before, null, 'the switch resets the cursor');
  assert.equal(
    sessionsPath(last.limit, last.before, last.project, last.agent),
    '/api/sessions?limit=30&agent=opencode',
    'the wire URL carries no project=',
  );

  // The persisted pick is untouched — only the *effective* scope became null.
  assert.equal(scope.selectedId, 'p1', 'the pick survives the switch');
  assert.equal(scope.projectId, null, 'the effective scope is 全部项目');
  assert.equal(events.selection.at(-1), null, 'the UI is told the effective value');
  assert.equal(events.resets, 2, 'one clear per switch (p1 → opencode)');

  // Paging keeps the same (project-less) filter and the switched agent.
  await scope.more();
  assert.equal(calls.pages.at(-1).before, 'cur:opencode');
  assert.equal(calls.pages.at(-1).project, null);
  assert.equal(calls.pages.at(-1).agent, 'opencode');
});

test('T749 切回 core agent：项目过滤恢复成原来的 id', async () => {
  const agent = { current: null };
  const { scope, calls, events } = harness({
    projects: PROJECT_ROWS,
    pages: [
      page([]), // start
      page([session('s1')]), // select p1
      page([session('o1')]), // opencode: unscoped
      page([session('s1')]), // back to nini: scoped again
      page([session('s1')]), // 所有 agent: the project still applies
    ],
    agent,
    isProjectScopedAgent: NON_CORE,
  });

  await scope.start();
  await scope.select('p1');
  await scope.selectAgent('opencode');
  assert.equal(calls.pages.at(-1).project, null);
  assert.equal(scope.selectedId, 'p1');

  await scope.selectAgent('nini');
  assert.equal(calls.pages.at(-1).project, 'p1', 'the original pick comes back');
  assert.equal(calls.pages.at(-1).agent, 'nini');
  assert.equal(calls.pages.at(-1).before, null);
  assert.equal(scope.selectedId, 'p1');
  assert.equal(scope.projectId, 'p1');
  assert.equal(events.selection.at(-1), 'p1');

  // 所有 agent (`null`) keeps the server semantics: the project filter applies.
  await scope.selectAgent(null);
  assert.equal(agent.current, null);
  assert.equal(calls.pages.at(-1).project, 'p1', 'agent=null keeps the project filter');
  assert.equal('agent' in calls.pages.at(-1), false, 'and no agent= either');
});

test('T749 目录未知：没有 isProjectScopedAgent 时维持现状（继续带 project）', async () => {
  // An older daemon has no `/api/agents`: the store cannot classify the agent,
  // so guessing "not project-scoped" would change the request for no reason.
  const agent = { current: null };
  const { scope, calls } = harness({
    projects: PROJECT_ROWS,
    pages: [page([]), page([]), page([])],
    agent,
    // no isProjectScopedAgent
  });

  await scope.start();
  await scope.select('p1');
  assert.equal(calls.pages.at(-1).project, 'p1');

  await scope.selectAgent('opencode');
  assert.equal(calls.pages.at(-1).project, 'p1', "unknown directory ⇒ today's behaviour");
  assert.equal(calls.pages.at(-1).agent, 'opencode');
});

test('T749 UI 判定：只有确定的非 core agent 才隐藏项目过滤', () => {
  const catalogue = parseAgents({
    items: [
      { id: 'nini', name: 'Nini', transport: 'core', default: true },
      { id: 'opencode', name: 'OpenCode', transport: 'stdio' },
    ],
    default: 'nini',
  });
  assert.equal(projectScopeApplies(catalogue, 'opencode'), false);
  assert.equal(projectScopeApplies(catalogue, 'nini'), true);
  assert.equal(projectScopeApplies(catalogue, null), true, '所有 agent keeps server semantics');
  assert.equal(projectScopeApplies(null, 'opencode'), true, 'unknown directory ⇒ unchanged');
  assert.equal(projectScopeApplies(catalogue, 'gone'), true, 'a stale id ⇒ unchanged');
  // A row without `transport` is not a non-core classification (same rule as
  // `agentClassMapOf`): old bridges must keep the project filter.
  const noTransport = parseAgents({ items: [{ id: 'acp', name: 'ACP' }] });
  assert.equal(projectScopeApplies(noTransport, 'acp'), true);
});

/* ------------------------------------------- T754: the cold-start re-key */

/**
 * 冷启动顺序（真机上可复现）：socket 一上线，列表屏的 `writable` effect 就发第一页
 * ——那时 `/api/agents` 还没回来，scope key 是 `*|`。目录回来把筛选定成守护进程
 * 自己的 core agent 后，key 变成 `*|nini`。旧实现把它当成「换了 scope」→
 * `onReset` → `sessions-reset`，刚 seed 的本地行整片消失：这就是用户看到的
 * 「空 → 内容 → 又空 → 加载最新内容」的第三帧。
 */
test('T754 冷启动：目录把 agent 从 null 定成 core 时 adopt，不清空列表', async () => {
  const agent = { current: null };
  const { scope, calls, events } = harness({
    projects: PROJECT_ROWS,
    pages: [
      page([session('all-1')], 'c-all'), // the early, unfiltered first page
      page([session('s1')], 'c-core'), // the core agent's first page
    ],
    agent,
  });

  await scope.refresh();
  assert.equal(calls.pages.at(-1).agent, undefined, 'the early page cannot carry an agent yet');
  assert.equal(events.resets, 0, 'the very first request never clears');

  // `/api/agents` answered: the catalogue names the daemon's own core agent.
  scope.adoptAgentFilter('nini');
  assert.equal(agent.current, 'nini');
  assert.equal(events.resets, 0, 'the catalogue publishing the default agent is not a switch');

  await scope.start();
  assert.equal(calls.pages.at(-1).agent, 'nini', 'the page that follows carries the filter');
  assert.equal(calls.pages.at(-1).before, null);
  assert.equal(events.resets, 0, 'the whole cold-start sequence dispatches no sessions-reset');
  assert.deepEqual(
    events.pages.map((entry) => entry.info.first && entry.rows.items.map((row) => row.id)),
    [['all-1'], ['s1']],
    'both first pages paint — the filtered one merges over the wider one by id',
  );

  // A real user pick is still a switch: clear + exactly one new first page.
  await scope.selectAgent('opencode');
  assert.equal(events.resets, 1, 'a user switch still clears');
  assert.equal(calls.pages.at(-1).agent, 'opencode');
});

test('T754 adopt 之后，迟到的未筛选页被丢弃（它属于更宽的那个窗口）', async () => {
  const agent = { current: null };
  let release;
  let inFlight;
  const began = new Promise((resolve) => {
    inFlight = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { scope, events } = harness({
    projects: [],
    pages: [
      () => {
        inFlight();
        return gate.then(() => page([session('other-agent')])); // early unscoped page, answered late
      },
      page([session('mine')]), // the core agent's page
    ],
    agent,
  });

  const early = scope.refresh();
  await began;
  scope.adoptAgentFilter('nini');
  release();
  assert.equal(await early, false, 'the superseded request is not a page');
  assert.equal(events.pages.length, 0, 'it must not paint the wider window');

  await scope.start();
  assert.equal(events.pages.length, 1);
  assert.deepEqual(
    events.pages[0].rows.items.map((row) => row.id),
    ['mine'],
  );
  assert.equal(events.resets, 0);
});

test('T754 adopt 与用户切换的分界：同一 key 不动、非 core agent 收起项目过滤', async () => {
  const agent = { current: 'nini' };
  const { scope, calls, events } = harness({
    projects: PROJECT_ROWS,
    pages: [page([session('s1')]), page([session('s1')])],
    agent,
    isProjectScopedAgent: NON_CORE,
  });
  await scope.start();
  await scope.select('p1');
  const before = calls.pages.length;

  const resets = events.resets; // 1: the user's own p1 pick did clear (unchanged rule)
  assert.equal(resets, 1);

  // Re-publishing the value already in force is a no-op (no request, no clear).
  scope.adoptAgentFilter('nini');
  assert.equal(calls.pages.length, before, 'nothing to re-ask');
  assert.equal(events.resets, resets);

  // Adoption of a non-core agent collapses `project=` exactly like a pick does.
  scope.adoptAgentFilter('opencode');
  assert.equal(events.selection.at(-1), null, 'the effective project scope is announced');
  assert.equal(scope.projectId, null);
  assert.equal(events.resets, resets, 'still not a switch');
  await scope.start();
  assert.equal(calls.pages.at(-1).project, null);
  assert.equal(calls.pages.at(-1).agent, 'opencode');
});
