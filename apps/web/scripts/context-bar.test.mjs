#!/usr/bin/env node
/**
 * 会话上下文条（composer 下方：项目 · 路径 / agent / 模型）。
 *
 *   node apps/web/scripts/context-bar.test.mjs
 *
 * 用户反馈（2026-12-07）：「路径和项目的映射、agent 选择、模型切换都可以放到会话
 * 输入框的下方进行处理，避免前置信息太多导致体验很差。项目路径的绑定就决定了映射
 * 关系。」这里钉住三件事的语义，以及「搬下去」之后头部真的空了：
 *
 *   1. 头部不再渲染项目/路径行、agent 徽章、模型按钮（反向断言）；
 *   2. 上下文条渲染三项，项目是 `项目名 · 相对路径`，`path` 空时只有项目名；
 *   3. 选项目 → 二次确认 → `PATCH {"cwd": 项目根}` 恰好一次；取消不发请求；
 *   4. 成功后会话行被响应整行替换（`project_id` / `path` 立即生效）；
 *   5. `403 root_not_allowed` / `404` → 可读提示，行不变；
 *   6. agent 点击只给说明（换 agent = 换会话），不发请求；
 *   7. 模型 chip 走 `PATCH sessions.model`，不是 `PUT /api/providers/default`；
 *   8. 能力位缺失的三处降级：项目 chip 隐藏 / 模型只读 / agent 常显。
 *
 * Two harnesses, like the rest of the suite: `compileForNode` for the pure module,
 * and the session-model-style tsc program for the store (fake `fetch` + fake
 * `WebSocket`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileForNode, rewriteWorkspaceSpecifiers, WORKSPACE_PATHS } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const SRC = path.join(webDir, 'src');

const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

/* -------------------------------------------------------------------------- */
/* harness A: the pure module (lib/contextBar.ts)                            */
/* -------------------------------------------------------------------------- */

const build = await compileForNode(
  [path.join(SRC, 'lib', 'contextBar.ts'), path.join(SRC, 'lib', 'sessionAgent.ts')],
  'nini-context-bar-',
);
const bar = await build.load('lib/contextBar.js');
const sessionAgentLib = await build.load('lib/sessionAgent.js');
const {
  agentChip,
  modelChipLabel,
  modelChipMode,
  moveFailureMessage,
  moveSessionOnServer,
  newSessionProjectChip,
  projectChip,
  projectMovePlan,
  runProjectMove,
} = bar;
const i18n = await import(
  new URL(`file://${path.join(build.outDir, 'apps/web/src/lib/i18n.js')}`).href
);

test.after(() => build.cleanup());

/* -------------------------------------------------------------------------- */
/* harness B: the real store (fake fetch + fake WebSocket)                    */
/* -------------------------------------------------------------------------- */

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-context-bar-'));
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
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: buildDir,
        rootDir: repoRoot,
        baseUrl: repoRoot,
        paths: WORKSPACE_PATHS,
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        noCheck: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/store/useStore.ts'),
        path.join(webDir, 'src/store/events.ts'),
        path.join(webDir, 'src/lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(path.join(repoRoot, 'node_modules', '.bin', 'tsc'), ['-p', tsconfigPath], {
  stdio: ['ignore', 'ignore', 'inherit'],
});

// `tsc` keeps the bare workspace specifiers verbatim; point the emit at the
// compiled sources of the same program (`@nini/sdk-ts`, `@nini/client-data`).
rewriteWorkspaceSpecifiers(path.join(buildDir, 'apps'), buildDir);

const NOW = '2026-12-07T00:00:00.000Z';

/** The open session: `apps/web` inside the `nini` project. */
const SESSION_A = {
  id: 'ses_a',
  title: '上下文条',
  cwd: '/w/nini/apps/web',
  model: 'alpha/alpha-1',
  status: 'idle',
  created_at: NOW,
  updated_at: NOW,
  project_id: 'prj_nini',
  path: 'apps/web',
  agent: 'claude',
};

/** `PATCH … {cwd}` acknowledgement: the service recomputed project + path. */
const ACKED_MOVE = {
  ...SESSION_A,
  cwd: '/w/other',
  project_id: 'prj_other',
  // A project-root session: the service answers `path: ""`.
  path: '',
  // Deliberately different from SESSION_A so a wholesale replacement is the
  // only way this value can land in the store.
  updated_at: '2026-12-07T00:00:09.000Z',
};

const PROJECTS = [
  { id: 'prj_nini', name: 'nini', path: '/w/nini', sessions: 3 },
  { id: 'prj_other', name: 'other', path: '/w/other', sessions: 0 },
];
const CAPABILITIES = [
  'files',
  'sessions.model',
  'projects.list',
  'projects.select',
  'agents.multi',
];

class FakeWebSocket {
  static instances = [];
  readyState = 0;
  closed = false;
  sent = [];
  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(data) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

const jsonResponse = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const calls = [];
/** `ok` | `root_not_allowed` | `not_found` — what `PATCH … {cwd}` answers. */
let moveMode = 'ok';
/** T1091 — `ok` | `unsupported` | `not_available` for `PATCH … {agent}`. */
let agentMode = 'ok';
let sessions = [SESSION_A];
let capabilities = CAPABILITIES;

async function fakeFetch(url, init) {
  const parsed = new URL(String(url), 'http://local');
  const pathname = parsed.pathname;
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ path: pathname, method, body });

  if (pathname === '/api/info') {
    return jsonResponse({
      server_id: 'srv',
      name: 'nini-test',
      version: '0.1.0',
      protocol: 1,
      capabilities,
      model: 'alpha/alpha-1',
      model_source: 'file',
      provider_id: 'alpha',
    });
  }
  if (pathname === '/api/sessions' && method === 'GET') {
    return jsonResponse({ items: sessions });
  }
  if (pathname === '/api/projects' && method === 'GET') {
    return jsonResponse({ items: PROJECTS });
  }
  if (pathname === '/api/agents' && method === 'GET') {
    return jsonResponse({
      items: [{ id: 'claude', name: 'Claude', running: true, default: true }],
      default: 'claude',
    });
  }
  if (pathname === '/api/providers' && method === 'GET') {
    return jsonResponse({
      default: 'alpha/alpha-1',
      providers: [
        {
          id: 'alpha',
          name: 'Alpha',
          base_url: 'https://example.invalid/v1',
          has_key: true,
          models: [{ id: 'alpha-1', name: 'Alpha One' }],
        },
      ],
    });
  }
  if (pathname === '/api/providers/default' && method === 'PUT') {
    return jsonResponse({ ok: true, default: String(body?.model ?? '') });
  }
  const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
  if (snapshot) {
    return jsonResponse({
      session: sessions.find((item) => item.id === snapshot[1]) ?? SESSION_A,
      messages: [],
      parts: [],
      last_seq: 7,
      has_more: false,
      oldest_seq: null,
    });
  }
  if (/^\/api\/sessions\/[^/]+\/messages$/.test(pathname)) {
    return jsonResponse({ items: [], has_more: false, oldest_seq: null });
  }
  if (/^\/api\/sessions\/[^/]+\/queue$/.test(pathname)) {
    return jsonResponse({ items: [] });
  }
  if (pathname === '/api/sessions/ses_a' && method === 'PATCH') {
    // T1091 — agent rebind has its own two refusals.
    if (body?.agent) {
      if (agentMode === 'unsupported') {
        return jsonResponse(
          {
            code: 'agent_switch_unsupported',
            message: 'this runtime cannot bind a session to an agent',
          },
          501,
        );
      }
      if (agentMode === 'not_available') {
        return jsonResponse(
          {
            code: 'agent_not_available',
            message: 'listed by this daemon but cannot serve sessions here',
          },
          422,
        );
      }
      const next = { ...sessions[0], agent: body.agent, updated_at: '2026-12-07T00:00:11.000Z' };
      sessions = [next];
      return jsonResponse({ session: next });
    }
    if (moveMode === 'root_not_allowed') {
      return jsonResponse(
        { code: 'root_not_allowed', message: 'cwd is outside the allowed roots' },
        403,
      );
    }
    if (moveMode === 'not_found') {
      return jsonResponse({ code: 'not_found', message: 'no such session' }, 404);
    }
    sessions = [{ ...ACKED_MOVE }];
    return jsonResponse({ session: ACKED_MOVE });
  }
  return jsonResponse({ code: 'not_found', message: pathname }, 404);
}

globalThis.window = {
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
};
globalThis.fetch = fakeFetch;
globalThis.WebSocket = FakeWebSocket;

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

async function connect() {
  useStore.getState().disconnect();
  calls.length = 0;
  FakeWebSocket.instances = [];
  moveMode = 'ok';
  agentMode = 'ok';
  capabilities = CAPABILITIES;
  sessions = [{ ...SESSION_A }];
  await useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });
  await flush();
}

test.after(() => {
  useStore.getState().disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* 1. the head is down to title / status / actions                            */
/* -------------------------------------------------------------------------- */

test('1. 头部不再渲染项目/路径行、agent 徽章、模型按钮', () => {
  const chat = read('components/ChatView.tsx');
  // The old header line carried `· <cwd>`, the project location span and the
  // agent badge; the model button lived in the global top bar.
  assert.doesNotMatch(chat, /chat-location/, '地址行已从头部移除');
  assert.doesNotMatch(chat, /sessionHeaderLocation/, '头部不再计算项目行');
  assert.doesNotMatch(chat, /AgentBadge/, 'agent 徽章已从头部移除');
  assert.doesNotMatch(chat, /session\.model \?/, '头部不再拼 ` · model`');
  // …and the three moved under the composer instead of disappearing.
  // 2026-12-07（第二轮）：上下文行进一步搬进 **输入卡内部**，所以 ChatView 只
  // 渲染悬浮坞 + 卡片；卡片自己渲染 `<ContextBar />`（同一个圆角、同一条内分隔）。
  const dockAt = chat.lastIndexOf('<ComposerDock>');
  const composerAt = chat.indexOf('<Composer />', dockAt);
  assert.ok(dockAt > 0 && composerAt > dockAt, '输入卡在底栏坞里');
  assert.doesNotMatch(chat, /<ContextBar \/>/, 'ChatView 不再单独渲染上下文条');
  const composerCard = read('components/Composer.tsx');
  const bodyAt = composerCard.indexOf('<div className="composer-body">');
  const barAt = composerCard.indexOf('<ContextBar');
  assert.ok(bodyAt > 0 && barAt > bodyAt, '上下文行在卡片内部、输入区之后');

  const layout = read('components/AppLayout.tsx');
  assert.doesNotMatch(layout, /ModelPicker/, '顶栏与 ⋯ 菜单不再持有模型按钮');
  assert.doesNotMatch(layout, /topbar-action-model/);
});

/* -------------------------------------------------------------------------- */
/* 2. the three chips                                                         */
/* -------------------------------------------------------------------------- */

test('2. 上下文条渲染三项，项目是「项目名 · 相对路径」', () => {
  const chip = projectChip({
    capabilities: CAPABILITIES,
    projects: PROJECTS,
    session: SESSION_A,
  });
  assert.ok(chip, '有 projects.list + 会话 → 项目 chip 存在');
  assert.equal(chip.label, 'nini · apps/web');
  assert.equal(chip.projectName, 'nini');
  assert.equal(chip.root, '/w/nini', '移动写的是项目根，不是会话目录');
  assert.equal(chip.projectId, 'prj_nini');

  // A project-root session (`sessions.path` empty) shows the name alone.
  const rootSession = { ...SESSION_A, path: '' };
  assert.equal(
    projectChip({ capabilities: CAPABILITIES, projects: PROJECTS, session: rootSession }).label,
    'nini',
  );

  // The bar renders all three, each with its own hook for the tests above.
  const contextBar = read('components/ContextBar.tsx');
  assert.match(contextBar, /data-context="project"/);
  assert.match(contextBar, /data-context="agent"/);
  assert.match(contextBar, /data-context="model"/);
  assert.match(contextBar, /data-testid="context-bar"/);
});

/* -------------------------------------------------------------------------- */
/* 3. pick → confirm → exactly one PATCH; cancel sends nothing                */
/* -------------------------------------------------------------------------- */

test('3. 选项目 → 二次确认 → PATCH {"cwd"} 恰好一次；取消不发请求', async () => {
  // The wire call itself.
  const wire = [];
  const client = {
    transport: {
      async request(method, url, body) {
        wire.push({ method, url, body });
        return { session: ACKED_MOVE };
      },
    },
  };
  const acked = await moveSessionOnServer(client, 'ses_a', ' /w/other ');
  assert.deepEqual(wire, [
    { method: 'PATCH', url: '/api/sessions/ses_a', body: { cwd: '/w/other' } },
  ]);
  assert.equal(acked.project_id, 'prj_other', '响应里的行就是权威行');

  // The decision: another project needs a question first.
  const plan = projectMovePlan(SESSION_A, { id: 'prj_other', name: 'other', path: '/w/other' });
  assert.equal(plan.kind, 'move');
  assert.equal(plan.cwd, '/w/other');
  assert.match(plan.question, /other/);
  assert.equal(
    projectMovePlan(SESSION_A, { id: 'prj_nini', name: 'nini', path: '/w/nini' }).kind,
    'same',
    '同一个项目不弹确认、不发请求',
  );

  // Cancel: the dialog says no → the store is never called.
  const cancelled = [];
  const outcome = await runProjectMove({
    sessionId: 'ses_a',
    session: SESSION_A,
    project: { id: 'prj_other', name: 'other', path: '/w/other' },
    confirm: async (question) => {
      assert.match(question, /后续回合将从该目录运行/);
      return false;
    },
    move: async (id, cwd) => {
      cancelled.push({ id, cwd });
      return { ok: true };
    },
  });
  assert.equal(outcome.status, 'cancelled');
  assert.deepEqual(cancelled, [], '取消不发请求');

  // Confirm: exactly one store write, through the real store + fake service.
  await connect();
  const result = await runProjectMove({
    sessionId: 'ses_a',
    session: useStore.getState().sessions.ses_a,
    project: { id: 'prj_other', name: 'other', path: '/w/other' },
    confirm: async () => true,
    move: (id, cwd) => useStore.getState().moveSessionToProject(id, cwd),
  });
  await flush();
  assert.equal(result.status, 'moved');
  const patches = calls.filter(
    (call) => call.method === 'PATCH' && call.path === '/api/sessions/ses_a',
  );
  assert.equal(patches.length, 1, '确认后恰好一次 PATCH');
  assert.deepEqual(patches[0].body, { cwd: '/w/other' });
  assert.equal(
    calls.some((call) => call.method === 'PUT'),
    false,
    '移动项目不碰 PUT default',
  );
});

/* -------------------------------------------------------------------------- */
/* 4. the acknowledged row replaces the cached one                            */
/* -------------------------------------------------------------------------- */

test('4. PATCH 成功后会话行被整行替换（project_id / path 立即生效）', async () => {
  await connect();
  const before = useStore.getState().sessions.ses_a;
  assert.equal(before.project_id, 'prj_nini');
  assert.equal(before.path, 'apps/web');
  assert.equal(
    projectChip({ capabilities: CAPABILITIES, projects: PROJECTS, session: before }).label,
    'nini · apps/web',
  );

  const outcome = await useStore.getState().moveSessionToProject('ses_a', '/w/other');
  await flush();
  assert.equal(outcome.ok, true);

  const after = useStore.getState().sessions.ses_a;
  assert.equal(after.id, 'ses_a');
  assert.equal(after.project_id, 'prj_other');
  assert.equal(after.path, undefined, '项目根会话：path 为空');
  assert.equal(after.cwd, '/w/other');
  assert.equal(after.updated_at, ACKED_MOVE.updated_at, '行来自响应，不是本地补丁');
  // The chip is derived from that row, so it re-renders with the new project.
  assert.equal(
    projectChip({ capabilities: CAPABILITIES, projects: PROJECTS, session: after }).label,
    'other',
  );
});

/* -------------------------------------------------------------------------- */
/* 5. readable failure, row untouched                                         */
/* -------------------------------------------------------------------------- */

test('5. 403 root_not_allowed / 404 → 可读提示、行不变', async () => {
  i18n.setLang('zh');
  assert.equal(
    moveFailureMessage({ status: 403, code: 'root_not_allowed' }),
    '该目录不在服务允许的项目根内，无法把会话移动过去。',
  );
  assert.equal(
    moveFailureMessage({ status: 404, code: 'not_found' }),
    '这条会话已不存在，可能已被删除。',
  );
  i18n.setLang('en');
  assert.match(
    moveFailureMessage({ status: 403, code: 'root_not_allowed' }),
    /a root the service allows/i,
  );
  i18n.setLang('zh');

  for (const mode of ['root_not_allowed', 'not_found']) {
    await connect();
    moveMode = mode;
    const outcome = await useStore.getState().moveSessionToProject('ses_a', '/w/other');
    await flush();
    assert.equal(outcome.ok, false, `${mode} 不成功`);
    assert.ok(outcome.message && outcome.message !== '', '有一句可读提示');
    const row = useStore.getState().sessions.ses_a;
    assert.equal(row.project_id, 'prj_nini', '行不变（项目）');
    assert.equal(row.path, 'apps/web', '行不变（路径）');
    assert.equal(row.cwd, '/w/nini/apps/web', '行不变（cwd）');
    const patches = calls.filter(
      (call) => call.method === 'PATCH' && call.path === '/api/sessions/ses_a',
    );
    assert.equal(patches.length, 1, '失败也只发一次 PATCH，不重试');
  }
});

/* -------------------------------------------------------------------------- */
/* 6. the agent chip is read-only                                             */
/* -------------------------------------------------------------------------- */

test('6. T1091: agent 可以改绑；501 与 422 文案与可操作项不同，422 带可选列表', async () => {
  i18n.setLang('zh');
  const catalogue = {
    items: [
      {
        id: 'claude',
        name: 'Claude',
        transport: 'stdio',
        default: true,
        running: true,
        capabilities: [],
        error: null,
      },
      {
        id: 'codex',
        name: 'Codex',
        transport: 'stdio',
        default: false,
        running: true,
        capabilities: [],
        error: null,
      },
    ],
    default: 'claude',
  };
  const chip = agentChip({ catalogue, session: SESSION_A });
  assert.ok(chip, 'agent chip 始终显示');
  assert.equal(chip.label, 'Claude');
  assert.match(chip.title, /Claude/, 'hover 有内容');
  // No catalogue (single-agent daemon): the raw id still shows.
  assert.equal(agentChip({ catalogue: null, session: SESSION_A }).label, 'claude');
  // Nothing recorded: say so rather than render an empty chip.
  assert.equal(
    agentChip({ catalogue: null, session: { ...SESSION_A, agent: undefined } }).label,
    '未记录',
  );

  // Pure classification: 501 and 422 are different outcomes, and only 422
  // carries selectable options (from the catalogue, not from copy).
  const { switchAgentFailure } = sessionAgentLib;
  const unsupported = switchAgentFailure(
    Object.assign(new Error('no bind_session_agent'), {
      status: 501,
      code: 'agent_switch_unsupported',
    }),
    { catalogue, targetId: 'codex' },
  );
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.kind, 'unsupported');
  assert.match(unsupported.message ?? '', /此环境不支持切换 agent/);
  assert.equal(unsupported.options, undefined, '501 has nothing to pick/retry');

  const unavailable = switchAgentFailure(
    Object.assign(new Error('listed but cannot serve'), {
      status: 422,
      code: 'agent_not_available',
    }),
    { catalogue, targetId: 'codex' },
  );
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.kind, 'not_available');
  assert.match(unavailable.message ?? '', /该 agent 在此环境不可用/);
  assert.ok(
    Array.isArray(unavailable.options) && unavailable.options.length > 0,
    '422 gives options',
  );
  assert.ok(unavailable.options.some((option) => option.id === 'claude'));
  assert.equal(
    unavailable.options.some((option) => option.id === 'codex'),
    false,
    'the agent that just failed is not offered as the next pick',
  );
  // 反证：两种拒绝的文案不同。
  assert.notEqual(unsupported.message, unavailable.message);

  const generic = switchAgentFailure(
    Object.assign(new Error('boom'), { status: 500, code: 'future_code' }),
    { catalogue, targetId: 'codex' },
  );
  assert.equal(generic.kind, 'failed');
  assert.equal(generic.options, undefined);
  assert.match(generic.message ?? '', /切换 agent 失败/);

  // Store: one PATCH `{agent}` per attempt; row untouched on refusal, replaced on success.
  await connect();
  agentMode = 'unsupported';
  const first = await useStore.getState().switchSessionAgent('ses_a', 'codex');
  await flush();
  assert.equal(first.kind, 'unsupported');
  assert.equal(first.options, undefined);
  assert.equal(useStore.getState().sessions.ses_a.agent, 'claude', 'row untouched on 501');
  const agentPatches = () =>
    calls.filter(
      (call) => call.method === 'PATCH' && call.path === '/api/sessions/ses_a' && call.body?.agent,
    );
  assert.equal(agentPatches().length, 1);
  assert.deepEqual(agentPatches()[0].body, { agent: 'codex' });

  agentMode = 'not_available';
  const second = await useStore.getState().switchSessionAgent('ses_a', 'codex');
  await flush();
  assert.equal(second.kind, 'not_available');
  assert.ok(
    second.options?.some((option) => option.id === 'claude'),
    'catalogue options came back',
  );
  assert.equal(useStore.getState().sessions.ses_a.agent, 'claude', 'row untouched on 422');

  agentMode = 'ok';
  const third = await useStore.getState().switchSessionAgent('ses_a', 'codex');
  await flush();
  assert.equal(third.ok, true);
  assert.equal(third.kind, 'switched');
  assert.equal(useStore.getState().sessions.ses_a.agent, 'codex');
  assert.equal(
    useStore.getState().sessions.ses_a.updated_at,
    '2026-12-07T00:00:11.000Z',
    'row came from the acknowledgement',
  );
});

test('6b. T1091 UI wiring: agent popover renders 501 without options, 422 with one-click options', () => {
  const contextBar = read('components/ContextBar.tsx');
  assert.match(contextBar, /switchSessionAgent\(session\.id, agentId\)/);
  assert.match(contextBar, /onClick=\{toggleAgentMenu\}/);
  assert.doesNotMatch(
    contextBar,
    /onClick=\{\(\) => notify\(agent\.note, 'info'\)\}/,
    'the read-only toast is replaced by the rebind menu',
  );
  // 501: only the result block (no options / no retry button).
  assert.match(contextBar, /data-testid=\{`agent-switch-\$\{agentOutcome\.kind\}`\}/);
  assert.match(
    contextBar,
    /\(!agentOutcome \|\| agentOutcome\.kind === 'failed'\) && \(/,
    'the normal option list is hidden once the switch was refused',
  );
  // 422: the option list under the result comes from `outcome.options`.
  assert.match(
    contextBar,
    /agentOutcome\.kind === 'not_available' &&\s*\(agentOutcome\.options\?\.length \?\? 0\) > 0/,
  );
  assert.match(contextBar, /data-testid="agent-switch-available"/);
  assert.match(contextBar, /data-testid=\{`agent-switch-pick-\$\{option\.id\}`\}/);
});

/* -------------------------------------------------------------------------- */
/* 7. the model chip writes the session row (§35.5)                           */
/* -------------------------------------------------------------------------- */

test('7. 模型 chip 走 PATCH sessions.model，不是 PUT default', async () => {
  assert.equal(modelChipMode({ capabilities: CAPABILITIES, hasSession: true }), 'switch');
  assert.equal(modelChipLabel('alpha/alpha-1', 'none'), 'alpha-1');

  // The chip is the existing picker, mounted in the bar.
  const contextBar = read('components/ContextBar.tsx');
  assert.match(contextBar, /mode === 'switch' \? \(/);
  assert.match(contextBar, /<ModelPicker \/>/);
  assert.equal(
    (read('components/AppLayout.tsx').match(/<ModelPicker \/>/g) ?? []).length,
    0,
    '顶栏不再挂模型按钮',
  );

  await connect();
  const outcome = await useStore.getState().setSessionModel('ses_a', 'beta/beta-1');
  await flush();
  assert.equal(outcome.ok, true);
  const patch = calls.filter(
    (call) => call.method === 'PATCH' && call.path === '/api/sessions/ses_a',
  );
  assert.equal(patch.length, 1);
  assert.deepEqual(patch[0].body, { model: 'beta/beta-1' });
  assert.equal(
    calls.some((call) => call.method === 'PUT' && call.path === '/api/providers/default'),
    false,
    '有活动会话时不是 PUT default',
  );
});

/* -------------------------------------------------------------------------- */
/* 8. capability gaps: project hidden / model read-only / agent always shown  */
/* -------------------------------------------------------------------------- */

test('8. 能力位缺失的降级：项目隐藏 / 模型只读 / agent 常显', () => {
  // No `projects.list` → no project chip at all.
  assert.equal(
    projectChip({ capabilities: ['files'], projects: PROJECTS, session: SESSION_A }),
    null,
  );
  assert.equal(
    projectChip({ capabilities: undefined, projects: PROJECTS, session: SESSION_A }),
    null,
  );
  // No session → nothing to bind.
  assert.equal(
    projectChip({ capabilities: CAPABILITIES, projects: PROJECTS, session: undefined }),
    null,
  );

  // No `sessions.model` → the chip is text, not a picker.
  assert.equal(
    modelChipMode({ capabilities: ['files', 'projects.list'], hasSession: true }),
    'readonly',
  );
  // …but the new-session state keeps the picker (PUT default is its only write).
  assert.equal(modelChipMode({ capabilities: ['files'], hasSession: false }), 'switch');

  // The agent chip ignores capabilities entirely.
  assert.ok(agentChip({ catalogue: null, session: SESSION_A }));
  const contextBar = read('components/ContextBar.tsx');
  assert.match(contextBar, /\{project && switcher && \(/, '项目 chip 有能力位门禁');
  assert.match(contextBar, /data-testid="context-model-readonly"/, '只读模型 chip 存在');
  assert.match(contextBar, /\{agent && \(/, 'agent chip 不设门禁');
});

/* -------------------------------------------------------------------------- */
/* 9. T1362 — new-session project chip (no session open)                      */
/* -------------------------------------------------------------------------- */

test('9. T1362: newSessionProjectChip — 无 session 时才成立，全部项目/当前项目，能力位门禁', () => {
  i18n.setLang('zh');
  const base = { capabilities: CAPABILITIES, projects: PROJECTS };
  const all = newSessionProjectChip({ ...base, selected: null });
  assert.deepEqual(all, { projectId: '', label: '全部项目' });
  const picked = newSessionProjectChip({ ...base, selected: 'prj_nini' });
  assert.deepEqual(picked, { projectId: 'prj_nini', label: 'nini' });
  // A stale stored id falls back to 全部项目 instead of inventing a row.
  assert.deepEqual(newSessionProjectChip({ ...base, selected: 'prj_gone' }), {
    projectId: '',
    label: '全部项目',
  });

  // No projects.select → null (guest may list but not pick).
  assert.equal(
    newSessionProjectChip({
      capabilities: ['files', 'projects.list'],
      projects: PROJECTS,
      selected: 'prj_nini',
    }),
    null,
  );
  // No projects.list capability at all → null (old daemon).
  assert.equal(
    newSessionProjectChip({ capabilities: ['files'], projects: PROJECTS, selected: 'prj_nini' }),
    null,
  );
  assert.equal(newSessionProjectChip({ ...base, selected: 'prj_nini', echo: true }), null);
  // Effective deny wins over the feature list.
  assert.equal(
    newSessionProjectChip({
      ...base,
      selected: 'prj_nini',
      effective: { capabilities: ['sessions.list'], source: 'default' },
    }),
    null,
  );
  // English copy.
  i18n.setLang('en');
  assert.equal(newSessionProjectChip({ ...base, selected: null }).label, 'All projects');
  i18n.setLang('zh');
});

test('9b. T1362: ContextBar new-session pick only calls selectProject — no confirm, no PATCH', async () => {
  const contextBar = read('components/ContextBar.tsx');
  // The no-session branch returns before `runProjectMove` (the move path).
  assert.match(
    contextBar,
    /if \(!session\) \{\s*void selectProject\(id\);\s*return;\s*\}/,
    'no session: selectProject then return',
  );
  assert.match(
    contextBar,
    /\{!project && newProject && switcher && \(/,
    'new-session chip is rendered next to (not instead of) the session chip',
  );
  assert.match(contextBar, /data-testid="context-project"/);
  assert.match(contextBar, /newSessionProjectChip\(/);

  // Store level: an open-session move still PATCHes exactly once, while a plain
  // selectProject (what the new-session chip calls) only re-reads the scoped list.
  await connect();
  calls.length = 0;
  await useStore.getState().selectProject('prj_other');
  await flush();
  assert.equal(
    calls.filter((call) => call.method === 'PATCH').length,
    0,
    'picking a project for the next session sends no PATCH',
  );
  assert.ok(
    calls.some((call) => call.path === '/api/sessions' && call.method === 'GET'),
    'selectProject re-reads the session list under the new scope',
  );
});
