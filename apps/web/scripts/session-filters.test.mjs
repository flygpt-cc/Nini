#!/usr/bin/env node
/**
 * Session filter row — 项目 + Agent under the search box (no browser).
 *
 *   node apps/web/scripts/session-filters.test.mjs
 *
 * 用户要求（原话）：「桌面的会话列表上方的项目选择器去掉，在搜索下方增加过滤器
 * 项目过滤、agent过滤，默认所有项目和 nini 自有会话。」
 *
 * 所以在这一层钉住的是「界面的结构」和「线上真正发出的参数」：
 *
 *   1. `SessionList` 搜索框上方不再渲染 `<ProjectSwitcher>`，过滤器行在搜索框
 *      **下面**、列表 **上面**（源码顺序断言，组件本身留给 ContextBar 用）；
 *   2. 渲染出来的过滤器行只有两个下拉（项目 / Agent），没有旧的项目切换条；
 *   3. 首次连接：`project` 不传（所有项目）、`agent=nini`（内置引擎）；
 *   4. 没有 `/api/agents`（或没有 core 行）⇒ 不传 `agent`，列表照常；
 *   5. 切项目 → 请求带 `project`，游标重置、只发一次首页；
 *   6. 切 Agent → 请求带 `agent`；
 *   7. 第二页（`before`）带同样的过滤参数；
 *   8. 「＋ 新建项目…」挂在项目下拉里（`ProjectMenu` + `onAddProject`），不再
 *      需要一个独立的顶部切换器。
 *
 * Harness 与 `projects.test.mjs` 同源：store 用 workspace 的 `tsc` 编到临时目录，
 * `fetch` / `WebSocket` / `localStorage` 是假的。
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
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-session-filters-'));
const buildDir = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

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
        path.join(webDir, 'src/components/SessionFilters.tsx'),
        // Ambient shim for the untyped `diff` package (same file the app uses).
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

/* -------------------------------------------------------------------------- */
/* fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const PROJECTS = [
  {
    id: 'prj_nini',
    path: '/work/nini',
    name: 'nini',
    remote: 'origin',
    last_used: '2026-12-07T10:00:00.000Z',
    sessions: 2,
  },
  {
    id: 'prj_web',
    path: '/work/web',
    name: 'web',
    remote: null,
    last_used: '2026-12-06T10:00:00.000Z',
    sessions: 1,
  },
];

/** The stock daemon: built-in `nini` (transport core) + one ACP agent. */
const AGENTS = [
  {
    id: 'nini',
    name: 'Nini',
    transport: 'core',
    default: true,
    running: true,
    capabilities: {},
    error: null,
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    transport: 'stdio',
    default: false,
    running: true,
    capabilities: {},
    error: null,
  },
];

/** Same catalogue without the built-in engine (`?mock=1&agents=single` shape). */
const AGENTS_NO_CORE = [
  {
    id: 'opencode',
    name: 'OpenCode',
    transport: 'stdio',
    default: true,
    running: true,
    capabilities: {},
    error: null,
  },
];

const row = (id, agent, project_id, extra = {}) => ({
  id,
  title: `会话 ${id}`,
  cwd: project_id === 'prj_web' ? '/work/web' : '/work/nini',
  model: null,
  status: 'idle',
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:02.000Z',
  agent,
  project_id,
  path: '',
  ...extra,
});

const SESSIONS = [
  row('ses_core_a', 'nini', 'prj_nini'),
  row('ses_core_b', 'nini', 'prj_nini'),
  row('ses_acp', 'opencode', 'prj_web'),
];

const CAPS = ['files', 'pty', 'projects.list', 'projects.select', 'agents.multi'];

/** The stock catalogue, restored by every `reset()` (never mutated in place). */
const STOCK_AGENTS = { items: AGENTS, default: 'nini' };

/** Mutable per-test daemon behaviour. */
let capabilities = CAPS;
let agentsPayload = STOCK_AGENTS;
let agentsStatus = 200;
/** T1300 — optional `/api/info.effective` snapshot for the connected caller. */
let effectivePayload = null;

const storage = new Map();
const fakeStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
  clear: () => storage.clear(),
  key: (index) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
};

class FakeWebSocket {
  static instances = [];
  readyState = 0;

  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send() {}

  close() {
    this.readyState = 3;
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Every request that left the client, as `{method, path, search}`. */
const calls = [];

/** Cursor per filter combination, so page 2 keeps every parameter. */
const cursorFor = (searchParams) =>
  `${searchParams.get('project') ?? ''}|${searchParams.get('agent') ?? ''}`;

async function fakeFetch(url, init) {
  const parsed = new URL(String(url), 'http://local');
  const { pathname, searchParams } = parsed;
  const method = init?.method ?? 'GET';
  calls.push({ method, path: pathname, search: parsed.search });

  if (pathname === '/api/info') {
    return jsonResponse({
      server_id: 'srv',
      name: 'nini-test',
      version: '0',
      protocol: 1,
      workspace: '/work/nini',
      capabilities,
      ...(capabilities.includes('agents.multi') ? { agents: agentsPayload } : {}),
      ...(effectivePayload ? { effective: effectivePayload } : {}),
    });
  }
  if (pathname === '/api/agents') {
    if (agentsStatus !== 200) {
      return jsonResponse({ code: 'agents_unsupported', message: 'single agent' }, agentsStatus);
    }
    return jsonResponse(agentsPayload);
  }
  if (pathname === '/api/projects') {
    if (!capabilities.includes('projects.list')) {
      return jsonResponse({ code: 'not_found', message: 'no projects' }, 404);
    }
    return jsonResponse({ items: PROJECTS });
  }
  if (pathname === '/api/sessions' && method === 'GET') {
    const project = searchParams.get('project');
    const agent = searchParams.get('agent');
    let items = SESSIONS;
    if (project) items = items.filter((session) => session.project_id === project);
    if (agent) items = items.filter((session) => session.agent === agent);
    if (searchParams.get('before')) {
      return jsonResponse({ items: [], has_more: false, next_before: null, pinned: [] });
    }
    return jsonResponse({
      items,
      has_more: true,
      next_before: `cur:${cursorFor(searchParams)}`,
      pinned: [],
    });
  }
  const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
  if (snapshot) {
    const session = SESSIONS.find((item) => item.id === snapshot[1]) ?? SESSIONS[0];
    return jsonResponse({
      session,
      messages: [],
      parts: [],
      last_seq: 1,
      has_more: false,
      oldest_seq: null,
    });
  }
  if (/^\/api\/sessions\/[^/]+\/(messages|queue)$/.test(pathname)) {
    return jsonResponse({ items: [], has_more: false, oldest_seq: null });
  }
  if (/^\/api\/sessions\/[^/]+\/(children|loop)$/.test(pathname)) {
    return jsonResponse({ items: [] });
  }
  return jsonResponse({ code: 'not_found', message: pathname }, 404);
}

globalThis.localStorage = fakeStorage;
globalThis.window = { localStorage: fakeStorage };
globalThis.fetch = fakeFetch;
globalThis.WebSocket = FakeWebSocket;

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const filters = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/sessionAgentFilter.js')).href
);
const projectsLib = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/projects.js')).href
);

const flush = () => new Promise((resolve) => setTimeout(resolve, 40));

function reset({
  caps = CAPS,
  agents = STOCK_AGENTS,
  status = 200,
  stored = {},
  effective = null,
} = {}) {
  useStore.getState().disconnect();
  capabilities = caps;
  agentsPayload = agents;
  agentsStatus = status;
  effectivePayload = effective;
  storage.clear();
  for (const [key, value] of Object.entries(stored)) storage.set(key, value);
  calls.length = 0;
  FakeWebSocket.instances = [];
}

const connect = () =>
  useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });

/** List reads only (`/api/sessions`, not `/snapshot` / `/queue`). */
const listCalls = () => calls.filter((call) => call.path === '/api/sessions');

test.after(() => {
  useStore.getState().disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* 1. 搜索框上方不再有项目切换器（源码结构与组件树）                            */
/* -------------------------------------------------------------------------- */

test('the sidebar renders the filter row under the search box, not a switcher above it', () => {
  const list = readFileSync(path.join(webDir, 'src/components/SessionList.tsx'), 'utf8');
  const bar = readFileSync(path.join(webDir, 'src/components/SessionFilters.tsx'), 'utf8');

  // No switcher import, no switcher element: the entry moved into the filter row.
  assert.equal(
    /from '\.\/ProjectSwitcher'/.test(list),
    false,
    'SessionList must not import ProjectSwitcher any more',
  );
  assert.equal(/<ProjectSwitcher/.test(list), false, 'no <ProjectSwitcher> element in the sidebar');

  // Structure: search box → filter row → the scrolling list (assertions on the
  // JSX order, the only way to pin "under the search box" without a browser).
  const search = list.indexOf('className="session-search"');
  const row = list.indexOf('<SessionFilters />');
  const scroll = list.indexOf('className="session-scroll"');
  assert.ok(search > 0 && row > search && scroll > row, 'search < SessionFilters < session-scroll');

  // The row itself is the two dropdowns, both capability gated inside.
  assert.match(bar, /testId="project-filter-trigger"/);
  assert.match(bar, /testId="agent-filter-trigger"/);
  assert.match(bar, /<ProjectMenu/);
});

test('the filter row is built from the two models: 全部项目 + Nini, 主引擎 badge', () => {
  // The row is two `Dropdown`s fed by the project switcher model and the agent
  // model (the real DOM twin of this assertion is `capture-session-filters.mjs`,
  // which screenshots the row with both menus open).
  const bar = readFileSync(path.join(webDir, 'src/components/SessionFilters.tsx'), 'utf8');
  assert.match(bar, /data-testid="session-filters"/);
  assert.match(bar, /projectSwitcherModel\(/);
  assert.match(bar, /agentFilterModel\(agents, agentFilter\)/);
  assert.equal((bar.match(/<Dropdown/g) ?? []).length, 2, 'exactly two dropdowns: 项目 + Agent');

  const catalogue = filters.agentFilterModel(
    {
      items: AGENTS.map((agent) => ({
        ...agent,
        capabilities: [],
        caps: {},
        auth: null,
      })),
      default: 'nini',
    },
    'nini',
  );
  assert.ok(catalogue, 'the agent dropdown renders with a catalogue');
  assert.equal(catalogue.selected, 'nini', 'the built-in engine is selected');
  assert.deepEqual(
    catalogue.options.map((option) => [option.value, option.label, option.core]),
    [
      ['nini', 'Nini', true],
      ['opencode', 'OpenCode', false],
    ],
    'every catalogue row, the core one badged 主引擎',
  );
  assert.equal(catalogue.all.label, '所有 agent');
  assert.equal(catalogue.all.value, '');

  // The project side still offers 全部项目 first (the same model the old
  // switcher used, so grouping / counts / add-project did not change).
  const projectsModel = projectsLib.projectSwitcherModel({
    capabilities: CAPS,
    projects: PROJECTS,
    selected: null,
  });
  assert.ok(projectsModel);
  assert.equal(projectsModel.options[0].name, '', '全部项目 comes first');
  assert.match(projectsModel.options[0].label, /^全部项目/);
});

/* -------------------------------------------------------------------------- */
/* 2. 默认值：所有项目 + 内置引擎                                               */
/* -------------------------------------------------------------------------- */

test('the first page asks for no project and the built-in agent', async () => {
  reset();
  await connect();
  await flush();

  const lists = listCalls();
  assert.equal(lists.length, 1, 'one first page');
  assert.equal(lists[0].search, '?limit=30&agent=nini', '所有项目 + nini');
  assert.equal(useStore.getState().agentFilter, 'nini', 'the dropdown shows Nini');
  assert.equal(useStore.getState().selectedProject, null, 'the dropdown shows 全部项目');
  // And it is the core row that was picked, by its transport, not by its name.
  assert.equal(filters.coreAgentId(useStore.getState().agents), 'nini');
});

/* -------------------------------------------------------------------------- */
/* 3. 没有 /api/agents（或没有 core）⇒ 不传 agent                              */
/* -------------------------------------------------------------------------- */

test('without /api/agents a stored agent pick never reaches the wire', async () => {
  // A pick saved while a multi-agent daemon was connected, read by an older one.
  reset({ stored: { 'nini.web.agentFilter': 'nini' }, status: 404 });
  await connect();
  await flush();

  const lists = listCalls();
  assert.equal(lists.length, 1);
  assert.equal(lists[0].search, '?limit=30', 'no agent parameter at all');
  assert.equal(useStore.getState().agents, null, 'no catalogue');
  assert.equal(filters.effectiveAgentFilter(useStore.getState().agents, 'nini'), null);
});

test('a catalogue without a core row falls back to 所有 agent', async () => {
  reset({ agents: { items: AGENTS_NO_CORE, default: 'opencode' } });
  await connect();
  await flush();

  assert.equal(listCalls()[0].search, '?limit=30', 'all agents, not the only row');
  assert.equal(useStore.getState().agentFilter, null);
  assert.equal(filters.coreAgentId(useStore.getState().agents), null);
});

/* -------------------------------------------------------------------------- */
/* 4. 切过滤器：重拉首页 + 清游标                                              */
/* -------------------------------------------------------------------------- */

test('picking a project rescopes the list, resets the cursor and keeps the agent', async () => {
  reset();
  await connect();
  await flush();
  assert.equal(useStore.getState().sessionCursor, 'cur:|nini', 'the first page’s cursor');
  calls.length = 0;

  await useStore.getState().selectProject('prj_nini');
  await flush();

  const lists = listCalls();
  assert.equal(lists.length, 1, 'exactly one new first page');
  assert.equal(lists[0].search, '?limit=30&project=prj_nini&agent=nini');
  assert.equal(
    useStore.getState().sessionCursor,
    'cur:prj_nini|nini',
    'the cursor is the new scope’s, not the old one’s',
  );
  assert.deepEqual(
    useStore.getState().sessionOrder,
    ['ses_core_a', 'ses_core_b'],
    'the rows are the new scope’s rows',
  );
});

test('picking an agent rescopes the list and resets the cursor', async () => {
  reset();
  await connect();
  await flush();
  await useStore.getState().loadMoreSessions();
  await flush();
  calls.length = 0;

  await useStore.getState().selectAgentFilter('opencode');
  await flush();

  const lists = listCalls();
  assert.equal(lists.length, 1, 'exactly one new first page');
  assert.equal(lists[0].search, '?limit=30&agent=opencode');
  assert.equal(storage.get('nini.web.agentFilter'), 'opencode', 'the pick is persisted');
  assert.deepEqual(useStore.getState().sessionOrder, ['ses_acp']);
});

/* -------------------------------------------------------------------------- */
/* 5. 分页带上同样的过滤参数                                                    */
/* -------------------------------------------------------------------------- */

test('the second page carries the same project and agent parameters', async () => {
  reset();
  await connect();
  await flush();
  await useStore.getState().selectProject('prj_nini');
  await flush();
  calls.length = 0;

  await useStore.getState().loadMoreSessions();
  await flush();

  const lists = listCalls();
  assert.equal(lists.length, 1, 'one older page');
  assert.equal(
    lists[0].search,
    `?limit=30&before=${encodeURIComponent('cur:prj_nini|nini')}&project=prj_nini&agent=nini`,
    'before + the same filters',
  );
});

/* -------------------------------------------------------------------------- */
/* 6. 「＋ 新建项目…」在项目下拉里                                              */
/* -------------------------------------------------------------------------- */

test('「＋ 新建项目…」 belongs to the project dropdown, gated on workspaces', () => {
  const bar = readFileSync(path.join(webDir, 'src/components/SessionFilters.tsx'), 'utf8');
  // The entry is the switcher's own menu (`ProjectMenu`) with `onAddProject`,
  // which the component only passes when the daemon advertises `workspaces`.
  assert.match(bar, /onAddProject=\{\s*canAddProject\(server\?\.capabilities\)/);
  assert.match(bar, /<ProjectAddDialog/);
  // And the sidebar has no second add-project entry of its own.
  const list = readFileSync(path.join(webDir, 'src/components/SessionList.tsx'), 'utf8');
  assert.equal(/ProjectAddDialog/.test(list), false);
});

/* -------------------------------------------------------------------------- */
/* 7. T1300 — echo-only effective: no agent filter / no ?agent= on the wire    */
/* -------------------------------------------------------------------------- */

test('T1300: echo-only effective 不发 ?agent=，也不把旧的持久化偏好带上请求', async () => {
  reset({
    effective: { capabilities: ['sessions.list', 'sessions.create'], source: 'default' },
    stored: { 'nini.web.agentFilter': 'nini' },
  });
  await connect();
  await flush();

  const lists = listCalls();
  assert.equal(lists.length, 1);
  assert.equal(lists[0].search, '?limit=30', 'echo-only 不带 agent 参数');
  assert.equal(useStore.getState().agentFilter, null, '过滤器归一为所有 agent');
  assert.ok(useStore.getState().agents, 'catalogue 仍然加载（过滤入口隐藏靠判定）');
  assert.equal(
    storage.get('nini.web.agentFilter'),
    'nini',
    '旧偏好保留，不因当前无权限而改写成用户选择',
  );
});

test('T1300/T1302: 只有 effective 允许 agents.select 才保留默认 ?agent=nini', async () => {
  reset({ effective: { capabilities: ['sessions.list', 'agents.select'], source: 'default' } });
  await connect();
  await flush();
  assert.equal(listCalls()[0].search, '?limit=30&agent=nini', 'agents.select 保持默认 agent');
  assert.equal(useStore.getState().agentFilter, 'nini');

  // T1302: agents.use alone (the shipped default guest matrix) does NOT open
  // the agent filter and must not put `?agent=` on the wire.
  for (const capabilities of [
    ['sessions.list', 'agents.use'],
    [
      'sessions.list',
      'sessions.read',
      'sessions.prompt',
      'agents.list',
      'agents.use',
      'projects.list',
      'files.read',
      'git.read',
      'questions.answer',
      'info.read',
    ],
  ]) {
    reset({
      effective: { capabilities, source: 'default' },
      stored: { 'nini.web.agentFilter': 'nini' },
    });
    await connect();
    await flush();
    assert.equal(listCalls()[0].search, '?limit=30', 'agents.use 不带 agent 参数');
    assert.equal(useStore.getState().agentFilter, null, '过滤器归一为所有 agent');
    assert.equal(
      storage.get('nini.web.agentFilter'),
      'nini',
      '旧偏好保留，不因当前无权限而改写成用户选择',
    );
  }
});

test('T1300: 无 effective 的老 daemon 保持原默认（nini）', async () => {
  reset();
  await connect();
  await flush();
  assert.equal(listCalls()[0].search, '?limit=30&agent=nini');
  assert.equal(useStore.getState().agentFilter, 'nini');
});
