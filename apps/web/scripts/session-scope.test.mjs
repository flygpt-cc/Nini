#!/usr/bin/env node
/**
 * T758 — **a filtered list only ever holds that filter's rows.**
 *
 *   node apps/web/scripts/session-scope.test.mjs
 *
 * 用户反馈（原话）：「Web 窄屏的过滤操作时好时坏」→「选了但列表还是混着别的」。
 * 症状的「时好时坏」来自本地库：`fillSessionsFromLocal()` 读的是整库，网络首页
 * 又是 merge 不是 replace，于是范围外的行一直留在列表里，取决于这台浏览器缓存
 * 过哪些会话。这一层钉住的正是那三条规则，用真实的 store action 驱动：
 *
 *   ① 本地回填先按 scope 收窄 —— 两条不同 project / 不同 agent 的本地行，选 A
 *     之后列表里只有 A；
 *   ② 网络第一页落地后列表与 scope 严格一致 —— 范围外的行（含已经在内存里的、
 *     事件塞进来的）当场移除，不靠下一次换过滤；
 *   ③ 换 scope 的竞态 —— 旧 scope 在飞的本地回填与网络页都不落进新 scope
 *     （T727 的「await 前后比对」从 agent 扩展成 project + agent 二元组）；
 *   ④ `localRead() === null`（kill switch / 无 IndexedDB / 测试）时与改动前
 *     逐项一致：一个额外请求都没有；
 *   ⑤ 选「所有 agent」后 `loadAgents()` 不许把它改回主引擎（哨兵值区分
 *     「用户显式选了所有 agent」与「从没存过」）。
 *
 * Harness 与 `session-filters.test.mjs` 同源（store 用 workspace 的 `tsc` 编到
 * 临时目录），但请求走一个手写的假 transport：每个 `/api/sessions` 调用按
 * **请求时**的 `project`/`agent` 过滤，并按需挂一个闸门，用来精确复现「响应比
 * 换 scope 晚到」。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-session-scope-'));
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

/* -------------------------------------------------------------------------- */
/* fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const tap = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/localTap.js')).href);
const filters = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/sessionAgentFilter.js')).href
);
const projectsLib = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/projects.js')).href
);

const CAPS = ['files', 'pty', 'projects.list', 'projects.select', 'agents.multi'];

const PROJECTS = [
  {
    id: 'prj_nini',
    path: '/work/nini',
    name: 'nini',
    remote: 'origin',
    last_used: null,
    sessions: 2,
  },
  { id: 'prj_web', path: '/work/web', name: 'web', remote: null, last_used: null, sessions: 1 },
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
const CATALOGUE = { items: AGENTS, default: 'nini' };

const row = (id, agent, project_id, updated_at) => ({
  id,
  title: `会话 ${id}`,
  cwd: project_id === 'prj_web' ? '/work/web' : '/work/nini',
  model: null,
  status: 'idle',
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at,
  agent,
  project_id,
  path: '',
});

/** The daemon's rows; every list answer is this set filtered by the scope. */
const SERVER_ROWS = [
  row('ses_nini_a', 'nini', 'prj_nini', '2026-12-02T00:00:05.000Z'),
  row('ses_nini_b', 'nini', 'prj_nini', '2026-12-02T00:00:04.000Z'),
  row('ses_nini_w', 'nini', 'prj_web', '2026-12-02T00:00:03.000Z'),
  row('ses_acp', 'opencode', 'prj_web', '2026-12-02T00:00:02.000Z'),
];

/**
 * What this browser's local database holds: **all four rows** — that is the
 * whole bug ("取决于这台浏览器缓存过哪些会话").
 */
const LOCAL_ROWS = SERVER_ROWS;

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

globalThis.localStorage = fakeStorage;
globalThis.window = { localStorage: fakeStorage };

/* ------------------------------------------------------- fake "time" helpers */

function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

async function waitFor(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${label}`);
}

/* ------------------------------------------------------------- the transport */

let pageGate = null; // deferred | null — holds every `/api/sessions` answer
let requests = [];

function handleRequest(method, target) {
  const url = new URL(String(target), 'http://local');
  requests.push({ method, path: url.pathname, search: url.search });
  if (url.pathname === '/api/agents') return { items: AGENTS, default: 'nini' };
  if (url.pathname === '/api/projects') return { items: PROJECTS };
  if (url.pathname === '/api/sessions') {
    const project = url.searchParams.get('project');
    const agent = url.searchParams.get('agent');
    let items = SERVER_ROWS.map((item) => ({ ...item }));
    if (project) items = items.filter((item) => item.project_id === project);
    if (agent) items = items.filter((item) => item.agent === agent);
    // The answer is computed from the request's own scope, then held: that is
    // exactly the "response for the old scope lands after the switch" case.
    return { items, has_more: false, next_before: null, pinned: [], __gate: true };
  }
  return { items: [] };
}

function makeTransport() {
  const transport = {
    request: async (method, target) => {
      const body = handleRequest(method, target);
      if (body.__gate && pageGate) await pageGate.promise;
      if (body.__gate) delete body.__gate;
      return body;
    },
    listSessions: async (limit, before) => {
      const query = new URLSearchParams({ limit: String(limit) });
      if (before) query.set('before', before);
      // Same fold the SDK installs: the array **is** the page, the extras ride
      // along non-enumerable (`applyPinPage` reads `page.items`).
      return projectsLib.parseSessionsPage(
        await transport.request('GET', `/api/sessions?${query.toString()}`),
      );
    },
    close() {},
  };
  return {
    transport: {
      transport: {
        request: transport.request,
        close() {},
      },
      listSessions: transport.listSessions,
      close() {},
    },
  };
}

/* ------------------------------------------------------- the local provider */

let localRows = [];
let localGate = null; // deferred | null — holds the local read
const localCalls = { readSessions: 0, writeSummaries: 0 };

const provider = {
  readSessions: async () => {
    localCalls.readSessions += 1;
    if (localGate) await localGate.promise;
    return localRows;
  },
  readSession: async () => undefined,
  writeSession: async () => 1,
  writeSummaries: async () => {
    localCalls.writeSummaries += 1;
    return 1;
  },
  status: { open: true, database_name: 'nini-client-test' },
};

/* ------------------------------------------------------------ store helpers */

function resetStore({ agentFilter = 'nini', selectedProject = null, agents = CATALOGUE } = {}) {
  useStore.getState().disconnect?.();
  const { transport } = makeTransport();
  useStore.setState({
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities: CAPS },
    status: 'connected',
    statusDetail: undefined,
    booted: true,
    visible: true,
    transport,
    scope: 'direct:http://local',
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
    queues: {},
    sessionsHydrated: false,
    sessionHasMore: false,
    sessionCursor: null,
    loadingMoreSessions: false,
    sessionLoadError: null,
    toasts: [],
    jobs: {},
    jobsLoaded: {},
    agents,
    agentsError: undefined,
    agentSelection: 'nini',
    agentFilter,
    projects: PROJECTS,
    projectsError: undefined,
    selectedProject,
    gitProbe: null,
    gitStatus: null,
  });
  return transport;
}

function resetWorld({
  local = null,
  agentFilter = 'nini',
  selectedProject = null,
  keepStorage = false,
} = {}) {
  if (!keepStorage) storage.clear();
  requests = [];
  pageGate = null;
  localGate = null;
  localRows = LOCAL_ROWS;
  localCalls.readSessions = 0;
  localCalls.writeSummaries = 0;
  tap.setLocalReadProvider(local === 'provider' ? provider : null);
  return resetStore({ agentFilter, selectedProject });
}

/** List reads only (`/api/sessions`), as `{search}`. */
const listReads = () => requests.filter((call) => call.path === '/api/sessions');
const listSearches = () => listReads().map((call) => call.search);

test.after(() => {
  useStore.getState().disconnect?.();
  tap.setLocalReadProvider(null);
  rmSync(outDir, { recursive: true, force: true });
});

/* ========================================================================== */
/* ① 本地回填先按 scope 收窄                                                   */
/* ========================================================================== */

test('① 本地两条行分属不同 project / 不同 agent，选 A ⇒ 列表里只有 A', async () => {
  resetWorld({ local: 'provider' });
  // 服务端这次什么都没返回：屏幕上能看见的行只可能来自本地回填。于是「列表里
  // 有什么」等于「回填时按 scope 收窄了没有」，没有第二层掩护。
  await waitFor(() => useStore.getState().agents !== null, 'catalogue');
  requests = [];

  await useStore.getState().selectProject('prj_nini');

  const state = useStore.getState();
  assert.deepEqual(
    state.sessionOrder,
    ['ses_nini_a', 'ses_nini_b'],
    '选 prj_nini + nini：只有这个 scope 的本地行；prj_web 的 / opencode 的不许混进来',
  );
  assert.equal(state.sessions['ses_nini_w'], undefined, '另一个项目（同 agent）的行不进 sessions');
  assert.equal(state.sessions['ses_acp'], undefined, '同项目另一个 agent 的行也不进 sessions');
  assert.ok(localCalls.readSessions > 0, '确实读了本地库（否则这条用例测的不是回填）');
});

/* ========================================================================== */
/* ② 第一页落地后与 scope 严格一致                                             */
/* ========================================================================== */

test('② 网络第一页落地后，scope 外的行（已在内存里）当场移除', async () => {
  resetWorld({ local: null, selectedProject: 'prj_nini' });
  // 内存里已经混着别的行：事件流在过滤生效前塞进来的（别人的 agent）、上一次
  // scope 的残留（另一个项目）。它们不是「这一页没带上的旧行」，是这个 scope
  // 之外的行 —— 第一页落地就得消失，不能等下一次换过滤。
  useStore.setState({
    sessions: {
      ses_nini_a: SERVER_ROWS[0],
      ses_nini_w: SERVER_ROWS[2],
      ses_acp: SERVER_ROWS[3],
    },
    sessionOrder: ['ses_nini_a', 'ses_acp', 'ses_nini_w'],
    pinnedIds: [],
  });

  await useStore.getState().refreshSessions({ cache: false });

  const state = useStore.getState();
  assert.deepEqual(state.sessionOrder, ['ses_nini_a', 'ses_nini_b'], '列表只剩 scope 内的行');
  assert.equal(state.sessions['ses_acp'], undefined, '别的 agent 的行连 sessions 里都不留');
  assert.equal(state.sessions['ses_nini_w'], undefined, '别的项目的行也不留');
  assert.deepEqual(
    listSearches(),
    ['?limit=30&project=prj_nini&agent=nini'],
    '第一页本来就是按 scope 读的',
  );
});

/* ========================================================================== */
/* ③ 换 scope 的竞态                                                          */
/* ========================================================================== */

test('③a 旧 scope 在飞的本地回填不落进新 scope', async () => {
  resetWorld({ local: 'provider', selectedProject: 'prj_nini' });
  localGate = deferred();
  pageGate = deferred();

  // 正在为 prj_nini 做本地首帧（await 卡在闸门上）……
  const inflight = useStore.getState().refreshSessions({ cache: false });
  await waitFor(() => localCalls.readSessions > 0, '本地读发出');

  // ……用户把项目换成 prj_web。
  useStore.setState({ selectedProject: 'prj_web' });

  // 旧 scope 的本地行这时才回来。
  localGate.resolve();
  localGate = null;
  await tick();

  assert.deepEqual(
    useStore.getState().sessionOrder,
    [],
    '旧 scope 的回填被丢弃：prj_nini 的行不许出现在 prj_web 的列表里',
  );
  assert.deepEqual(useStore.getState().sessions, {}, '一行都不许落进 sessions');

  pageGate.resolve();
  pageGate = null;
  await inflight;
  assert.deepEqual(
    useStore.getState().sessionOrder,
    ['ses_nini_w'],
    '随后落地的是新 scope（prj_web + nini）的页',
  );
});

test('③b 旧 scope 在飞的网络页被丢弃，不回灌', async () => {
  resetWorld({ local: null, selectedProject: 'prj_nini' });
  pageGate = deferred();

  const inflight = useStore.getState().refreshSessions({ cache: false });
  await waitFor(() => listReads().length > 0, '首页请求发出');
  assert.equal(listReads()[0].search, '?limit=30&project=prj_nini&agent=nini');

  // 这一页是给 prj_nini 的；换到 prj_web 之后它才回来。
  useStore.setState({ selectedProject: 'prj_web' });
  pageGate.resolve();
  pageGate = null;
  await inflight;

  assert.deepEqual(
    useStore.getState().sessionOrder,
    [],
    '旧 scope 的响应不许落地（新 scope 的读由换过滤的那条路径负责）',
  );
  assert.deepEqual(useStore.getState().sessions, {}, '也不许写进 sessions');
});

/* ========================================================================== */
/* ④ 没有本地层时行为不变                                                      */
/* ========================================================================== */

test('④ localRead() 为 null ⇒ 零额外请求，列表完全由网络给出', async () => {
  resetWorld({ local: null });

  await useStore.getState().refreshSessions({ cache: false });
  assert.deepEqual(listSearches(), ['?limit=30&agent=nini'], '有且只有一个首页请求');
  assert.deepEqual(
    useStore.getState().sessionOrder,
    ['ses_nini_a', 'ses_nini_b', 'ses_nini_w'],
    '所有项目 + nini：页给出什么就是什么（没有本地层可回填）',
  );
  assert.equal(useStore.getState().sessionsHydrated, true);

  await useStore.getState().selectProject('prj_nini');
  assert.equal(listReads().length, 2, '换过滤：正好多一个首页请求，没有别的读');
  assert.deepEqual(useStore.getState().sessionOrder, ['ses_nini_a', 'ses_nini_b']);
  assert.equal(localCalls.readSessions, 0, '没有 provider 就不会去问本地');
});

/* ========================================================================== */
/* ⑤ 「所有 agent」是用户的选择，不是默认值                                     */
/* ========================================================================== */

test('⑤ 选「所有 agent」后 loadAgents()（连接/重连/增删 Agent 都会跑）仍是所有 agent', async () => {
  resetWorld({ local: null });
  await useStore.getState().loadAgents();
  assert.equal(useStore.getState().agentFilter, 'nini', '首次：默认是内置引擎');

  await useStore.getState().selectAgentFilter(null);
  assert.equal(useStore.getState().agentFilter, null, '用户选了所有 agent');

  await useStore.getState().loadAgents();
  assert.equal(
    useStore.getState().agentFilter,
    null,
    'loadAgents 不许把用户选的「所有 agent」改回主引擎',
  );

  // 落库值必须是**可区分的**：哨兵值 ≠ 没有这个 key。
  assert.equal(
    storage.get(filters.AGENT_FILTER_STORAGE_KEY),
    filters.AGENT_FILTER_ALL,
    '显式选所有 agent 写哨兵，而不是删 key',
  );
  assert.equal(filters.readAgentFilter(), null, '哨兵读回来仍然是所有 agent');
  assert.equal(filters.agentFilterChosenAll(), true, '而且能分辨出「是用户选的」');

  // 冷启动（新连接读同一个 localStorage）也保持所有 agent：线上不带 agent。
  // `keepStorage`: 这是「重新加载页面」，库里的哨兵必须原样读回来。
  resetWorld({ local: null, agentFilter: filters.readAgentFilter(), keepStorage: true });
  await useStore.getState().loadAgents();
  assert.equal(useStore.getState().agentFilter, null, '冷启动仍读成所有 agent');
  await useStore.getState().refreshSessions({ cache: false });
  assert.deepEqual(listSearches(), ['?limit=30'], '请求里没有 agent 参数');
});

test('⑤ 从没存过 ⇒ 仍然默认内置引擎（既有行为不改）', async () => {
  resetWorld({ local: null, agentFilter: null });
  assert.equal(storage.has(filters.AGENT_FILTER_STORAGE_KEY), false, '库里确实什么都没有');

  await useStore.getState().loadAgents();
  assert.equal(useStore.getState().agentFilter, 'nini', '第一次没有偏好 ⇒ 主引擎');
  await useStore.getState().refreshSessions({ cache: false });
  assert.deepEqual(listSearches(), ['?limit=30&agent=nini'], '线上带主引擎');
});

test('⑤ 目录里还有效的 pick 仍然保留', async () => {
  storage.clear();
  storage.set(filters.AGENT_FILTER_STORAGE_KEY, 'opencode');
  resetWorld({ local: null, agentFilter: filters.readAgentFilter() });

  await useStore.getState().loadAgents();
  assert.equal(useStore.getState().agentFilter, 'opencode', '有效 pick 不被默认值覆盖');
});
