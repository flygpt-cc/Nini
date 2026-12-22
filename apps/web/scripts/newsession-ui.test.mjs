#!/usr/bin/env node
/**
 * T818 — 新建会话 UI 收口（三态写死）。
 *
 *   node apps/web/scripts/newsession-ui.test.mjs
 *
 * 这一层把「用户看到什么」与「线上会发什么」一起钉住：
 *
 *   1. Agent 选择器第一项永远是「Nini 主引擎」（catalogue 的 builtin/core 行，
 *      或 `/api/agents` 缺席时合成的行），其余按目录顺序，echo 不在里面；
 *   2. 选 Nini → 模型下拉（`ModelPicker`）；选其它 agent → 只有只读文案，
 *      DOM 里没有 `<select>` / `combobox`，也没有模型触发按钮；
 *   3. `engine === "echo"` 的会话：详情条不出现 agent / 项目两项，但保留
 *      模型下拉（T1113：`ProviderDialog` 的唯一入口），列表行不出现项目名，
 *      整段 HTML 搜不到 "echo"；
 *   4. 没有 `projects.select`：项目过滤器不渲染，列表行/详情头/空态里都不出现
 *      项目名（判定唯一实现是 `projects.ts#sessionProjectLabel`）；
 *   5. 老 daemon（响应没有 `engine` 字段）：`agent == null && model != null`
 *      视为主引擎，合成 Nini 项且模型下拉可用；
 *   6. `sessions.create` deny（§43 策略快照里带 `info.read` 却没有 create）：
 *      新建入口不渲染，且 `newSession()` 在 store 层也不发 POST。
 *
 * Harness：真实组件用 `react-dom/server` 画；store 用 workspace 的 `tsc` 编到
 * 临时目录（与 `session-filters.test.mjs` 同源），`fetch` / `WebSocket` 是假的。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { compileForNode, rewriteWorkspaceSpecifiers, WORKSPACE_PATHS } from './lib/compile-ts.mjs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const SRC = path.join(webDir, 'src');

/* -------------------------------------------------------------------------- */
/* harness A: the pure rules                                                  */
/* -------------------------------------------------------------------------- */

const pure = await compileForNode(
  [
    path.join(SRC, 'lib/engine.ts'),
    path.join(SRC, 'lib/sessionCreate.ts'),
    path.join(SRC, 'lib/agents.ts'),
    path.join(SRC, 'lib/projects.ts'),
    path.join(SRC, 'lib/i18n.ts'),
    path.join(SRC, 'lib/sessionModel.ts'),
    path.join(SRC, 'lib/sessionAgentFilter.ts'),
    path.join(SRC, 'lib/sessionGroups.ts'),
    path.join(SRC, 'lib/sessionPin.ts'),
  ],
  'nini-newsession-pure-',
);
const {
  agentManagedModelLabel,
  engineChoices,
  isCoreAgent,
  modelControlMode,
  newSessionEngine,
  selectedEngineChoice,
  sessionEngine,
} = await pure.load('lib/engine.js');
const { canCreateSession, hasPolicySnapshot, effectiveSourceNote } =
  await pure.load('lib/sessionCreate.js');
const { canSelectProject, sessionProjectLabel } = await pure.load('lib/projects.js');
const { parseAgents } = await pure.load('lib/agents.js');
const sessionAgentFilterLib = await pure.load('lib/sessionAgentFilter.js');
const { setLang } = await pure.load('lib/i18n.js');

/* -------------------------------------------------------------------------- */
/* harness B: the store + the real components                                 */
/* -------------------------------------------------------------------------- */

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-newsession-ui-'));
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
        path.join(SRC, 'store/useStore.ts'),
        path.join(SRC, 'store/events.ts'),
        path.join(SRC, 'components/ContextBar.tsx'),
        path.join(SRC, 'components/SessionFilters.tsx'),
        path.join(SRC, 'components/AgentPicker.tsx'),
        path.join(SRC, 'lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');
rewriteWorkspaceSpecifiers(path.join(buildDir, 'apps'), buildDir);

const require = createRequire(import.meta.url);
const React = require('react');
const { createElement } = React;
const { renderToStaticMarkup } = require('react-dom/server');
// `react-dom/server` gives zustand's `useSyncExternalStore` its **server**
// snapshot (the store's initial state), which would ignore every
// `useStore.setState(...)` below. In this Node test there is no hydration and
// no browser, so reading the live snapshot is the honest render of the state
// each test seeded — the same components, no test-only props.
React.useSyncExternalStore = (_subscribe, getSnapshot) => getSnapshot();
const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const { ContextBar } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/components/ContextBar.js')).href
);
const { SessionFilters } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/components/SessionFilters.js')).href
);
const { AgentSelect, AgentLaunch } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/components/AgentPicker.js')).href
);

test.after(() => {
  pure.cleanup();
  rmSync(outDir, { recursive: true, force: true });
});

/* ---------------------------------------------------------------- fixtures */

const NOW = '2026-12-13T00:00:00.000Z';

const agentRow = (id, overrides = {}) => ({
  id,
  name: id === 'nini' ? 'Nini' : id,
  transport: id === 'nini' ? 'core' : 'stdio',
  builtin: id === 'nini',
  default: id === 'nini',
  running: true,
  capabilities: {},
  caps: {},
  error: null,
  auth: null,
  ...overrides,
});

const CATALOGUE = {
  items: [
    agentRow('nini'),
    agentRow('opencode', { name: 'OpenCode', model: 'anthropic/claude' }),
    agentRow('workbuddy', { name: 'WorkBuddy' }),
  ],
  default: 'nini',
};

const PROJECT_ALPHA = {
  id: 'prj_alpha',
  name: 'ProjectAlpha',
  path: '/w/ProjectAlpha',
  remote: null,
  sessions: 2,
};

const CAPS_FULL = [
  'files',
  'info.read',
  'sessions.list',
  'sessions.create',
  'sessions.model',
  'agents.multi',
  'projects.list',
  'projects.select',
];

function sessionRow(overrides = {}) {
  return {
    id: 'ses_1',
    title: '会话',
    cwd: '/w/ProjectAlpha/apps',
    model: 'openai/gpt-4',
    status: 'idle',
    created_at: NOW,
    updated_at: NOW,
    agent: null,
    ...overrides,
  };
}

function seed({
  session,
  capabilities = CAPS_FULL,
  effective,
  connectionMode,
  selection = 'nini',
  agents = CATALOGUE,
  projects = [PROJECT_ALPHA],
  selectedProject = null,
} = {}) {
  useStore.setState({
    server: {
      server_id: 'srv',
      version: '0.6.1',
      protocol: 1,
      workspace: '/w/ProjectAlpha',
      capabilities,
      ...(effective !== undefined ? { effective } : {}),
      model: 'openai/gpt-4',
      model_source: 'file',
      provider_id: 'openai',
    },
    connectionMode: connectionMode ?? null,
    agents,
    agentSelection: selection,
    projects,
    selectedProject,
    activeSessionId: session ? session.id : null,
    sessions: session ? { [session.id]: session } : {},
    status: 'connected',
  });
}

const render = (element) => renderToStaticMarkup(element);

/* -------------------------------------------------------------------------- */
/* 1. Agent 选择器：第一项固定 Nini 主引擎，echo 不出现                         */
/* -------------------------------------------------------------------------- */

test('1. agent 选择器第一项是「Nini 主引擎」，其余按目录顺序，echo 不可选', () => {
  setLang('zh');
  const choices = engineChoices(CATALOGUE, { model: 'openai/gpt-4' });
  assert.deepEqual(
    choices.map((choice) => [choice.id, choice.label, choice.core]),
    [
      ['nini', 'Nini 主引擎', true],
      ['opencode', 'OpenCode', false],
      ['workbuddy', 'WorkBuddy', false],
    ],
  );
  assert.equal(isCoreAgent(choices[0].agent), true);
  // A hand-built catalogue carrying echo cannot leak into the picker.
  const leaky = parseAgents({ items: [agentRow('nini'), agentRow('echo')] });
  assert.deepEqual(
    engineChoices(leaky, null).map((choice) => choice.id),
    ['nini'],
    'echo 解析阶段就被丢掉',
  );
});

test('1b. 无 /api/agents 时合成 Nini 项；老 daemon 的新会话选择器仍可渲染', () => {
  setLang('zh');
  const choices = engineChoices(null, { model: 'openai/gpt-4' });
  assert.equal(choices.length, 1);
  assert.equal(choices[0].id, 'nini');
  assert.equal(choices[0].label, 'Nini 主引擎');
  assert.equal(choices[0].synthesized, true);
  assert.equal(newSessionEngine(null, { model: 'openai/gpt-4' }, null), 'nini');
  assert.equal(selectedEngineChoice(choices, 'stale-id').id, 'nini');
});

/* -------------------------------------------------------------------------- */
/* 2. 老 daemon 兼容：无 engine 字段时 agent==null && model!=null = 主引擎     */
/* -------------------------------------------------------------------------- */

test('2. 老 daemon 的 sessionEngine 推断与契约 §43.4.1 一致', () => {
  assert.equal(sessionEngine({ agent: null, model: 'openai/gpt-4' }), 'nini');
  assert.equal(sessionEngine({ agent: undefined, model: 'openai/gpt-4' }), 'nini');
  assert.equal(sessionEngine({ agent: 'opencode', model: 'openai/gpt-4' }), 'opencode');
  assert.equal(sessionEngine({ agent: null, model: null }), null);
  // 显式 engine 永远优先（新 daemon 的 echo 行 agent/model 都被 mask 成 null）。
  assert.equal(sessionEngine({ engine: 'echo', agent: null, model: null }), 'echo');
  assert.equal(sessionEngine({ engine: 'nini', agent: null, model: 'x/y' }), 'nini');
});

test('2b. 模型控件的三态由 engine 决定', () => {
  const caps = ['sessions.model'];
  assert.equal(
    modelControlMode({ engine: 'nini', hasSession: false, capabilities: caps }),
    'picker',
  );
  assert.equal(
    modelControlMode({ engine: 'nini', hasSession: true, capabilities: caps }),
    'picker',
  );
  assert.equal(
    modelControlMode({ engine: 'nini', hasSession: true, capabilities: [] }),
    'readonly',
  );
  assert.equal(
    modelControlMode({ engine: 'opencode', hasSession: true, capabilities: caps }),
    'readonly',
  );
  assert.equal(
    modelControlMode({ engine: 'echo', hasSession: true, capabilities: caps }),
    'picker',
    'T1113: echo keeps the picker — it is the only ProviderDialog entry',
  );
  assert.equal(
    modelControlMode({ engine: 'echo', hasSession: false, capabilities: caps }),
    'picker',
  );
  assert.equal(modelControlMode({ engine: null, hasSession: true, capabilities: caps }), 'hidden');
  assert.equal(agentManagedModelLabel('openai/gpt-4'), 'gpt-4 · 模型由该 agent 自己管理');
  assert.equal(agentManagedModelLabel(null), '模型由该 agent 自己管理');
});

/* -------------------------------------------------------------------------- */
/* 3. DOM：Nini 有下拉；其它 agent 只有只读文案                               */
/* -------------------------------------------------------------------------- */

test('3. 选 Nini → 模型下拉；选其它 agent → DOM 里没有 select/combobox', () => {
  setLang('zh');
  seed({ selection: 'nini' });
  assert.equal(useStore.getState().agentSelection, 'nini');
  const nini = render(createElement(ContextBar));
  assert.match(nini, /model-trigger/, 'Nini 新会话保留模型下拉');
  assert.doesNotMatch(nini, /context-model-readonly/);

  seed({ selection: 'opencode' });
  assert.equal(useStore.getState().agentSelection, 'opencode');
  assert.equal(newSessionEngine(CATALOGUE, { model: 'openai/gpt-4' }, 'opencode'), 'opencode');
  const other = render(createElement(ContextBar));
  assert.doesNotMatch(other, /model-trigger/, '其它 agent 不挂模型下拉');
  assert.doesNotMatch(other, /<select\b/i);
  assert.doesNotMatch(other, /role="combobox"/i);
  assert.match(other, /context-model-readonly/);
  assert.match(other, /模型由该 agent 自己管理/);
  assert.match(other, /claude/, '跟随该 agent 自己报告的模型');
});

test('3b. 会话详情：Nini 用 picker，其它 agent 只读；echo 保留模型入口', () => {
  setLang('zh');
  seed({ session: sessionRow({ engine: 'nini', agent: null }) });
  const nini = render(createElement(ContextBar));
  assert.match(nini, /model-trigger/);
  assert.match(nini, /context-agent/);
  assert.match(nini, /Nini 主引擎/);
  assert.match(nini, /context-project/);

  seed({
    session: sessionRow({ engine: 'opencode', agent: 'opencode', model: 'opencode/its-own' }),
  });
  const other = render(createElement(ContextBar));
  assert.doesNotMatch(other, /model-trigger/);
  assert.match(other, /context-model-readonly/);
  assert.match(other, /模型由该 agent 自己管理/);

  seed({
    session: sessionRow({
      engine: 'echo',
      agent: null,
      model: null,
      cwd: '/w/ProjectAlpha/secret',
    }),
  });
  const echo = render(createElement(ContextBar));
  assert.doesNotMatch(echo, /context-project/);
  assert.doesNotMatch(echo, /context-agent/);
  // T1113: the model chip stays — ModelPicker is the only ProviderDialog entry,
  // so the demo has one. Its visible copy never says "echo".
  assert.match(echo, /context-model/);
  assert.match(echo, /model-trigger/);
  assert.doesNotMatch(echo, /ProjectAlpha/);
  assert.doesNotMatch(echo, /echo/i, 'UI 文案里不出现 echo');
});

/* -------------------------------------------------------------------------- */
/* 4. 老 daemon 的 DOM：合成 Nini + 模型可选                                   */
/* -------------------------------------------------------------------------- */

test('4. 老 daemon（无 engine、无 /api/agents）→ 合成 Nini 且模型可选', () => {
  setLang('zh');
  seed({ agents: null, selection: null, capabilities: ['files'] });
  const bar = render(createElement(ContextBar));
  assert.match(bar, /model-trigger/, '主引擎新会话仍有模型下拉');
  assert.doesNotMatch(bar, /context-model-readonly/);

  const picker = render(createElement(AgentSelect, { id: 'probe-agent' }));
  assert.match(picker, /Nini 主引擎/);
  assert.doesNotMatch(picker, /echo/i);
});

/* -------------------------------------------------------------------------- */
/* 5. projects.select：项目选择器与所有项目名一起消失                          */
/* -------------------------------------------------------------------------- */

test('5. 无 projects.select → 项目过滤器不渲染、项目名不出现', () => {
  setLang('zh');
  const noSelect = ['files', 'sessions.list', 'projects.list', 'agents.multi'];
  seed({ capabilities: noSelect });
  const filters = render(createElement(SessionFilters));
  assert.doesNotMatch(filters, /project-filter-trigger/);
  assert.doesNotMatch(filters, /ProjectAlpha/);
  assert.match(filters, /agent-filter-trigger/, 'agent 过滤器仍在');

  seed({ capabilities: CAPS_FULL });
  const withSelect = render(createElement(SessionFilters));
  assert.match(withSelect, /project-filter-trigger/);
});

test('5b. 列表行/详情头共用的项目名判定：无 select 或无权限时为空', () => {
  const noSelect = ['files', 'projects.list'];
  const row = sessionRow({ engine: 'nini', cwd: '/w/ProjectAlpha' });
  assert.equal(sessionProjectLabel(row, noSelect), '');
  assert.equal(canSelectProject(noSelect), false);
  assert.equal(sessionProjectLabel(row, CAPS_FULL), 'ProjectAlpha');
  // Echo 会话即使有 select 也没有项目。
  assert.equal(sessionProjectLabel({ ...row, engine: 'echo' }, CAPS_FULL), '');
  // 详情头同一条规则（ContextBar 的 projectChip 也要求 projects.select）。
  seed({ session: row, capabilities: noSelect });
  const detail = render(createElement(ContextBar));
  assert.doesNotMatch(detail, /context-project/);
  assert.doesNotMatch(detail, /ProjectAlpha/);
});

/* -------------------------------------------------------------------------- */
/* 6. sessions.create：入口不渲染，store 也不发 POST                          */
/* -------------------------------------------------------------------------- */

test('6. sessions.create deny（策略快照无该位）→ 判定为不可建会话', () => {
  assert.equal(hasPolicySnapshot(['info.read', 'sessions.list']), true);
  assert.equal(canCreateSession(['info.read', 'sessions.list']), false);
  assert.equal(canCreateSession(['info.read', 'sessions.create']), true);
  // 老 daemon 的功能位列表没有策略哨兵 → 维持旧行为（入口在，服务端兜底）。
  assert.equal(canCreateSession(['files', 'pty', 'projects.list']), true);
  assert.equal(canCreateSession(undefined), true);
});

test('6b. deny 时 newSession() 在 store 层也不发 POST', async () => {
  let requests = 0;
  useStore.setState({
    transport: {
      request: async () => {
        requests += 1;
        throw new Error('must not be called');
      },
    },
    server: {
      server_id: 'srv',
      version: '0',
      protocol: 1,
      capabilities: ['info.read', 'sessions.list'],
    },
    status: 'connected',
  });
  await useStore.getState().newSession('不该发出去');
  assert.equal(requests, 0, 'deny 时不发 POST');
});

/* -------------------------------------------------------------------------- */
/* 7. wiring: 入口/项目标记读的是上面这些判定，不再各写一份                   */
/* -------------------------------------------------------------------------- */

test('7. 侧栏入口与项目行标记都接到唯一判定上', () => {
  const list = readFileSync(path.join(SRC, 'components/SessionList.tsx'), 'utf8');
  assert.match(
    list,
    /canCreateSession\(server\?\.capabilities, server\?\.effective, connectionMode\)/,
  );
  assert.match(list, /\{canCreate && \(/, '「+」入口随 sessions.create 渲染');
  assert.match(
    list,
    /sessionProjectLabel\(\s*session,\s*server\?\.capabilities,\s*server\?\.effective,\s*connectionMode,?\s*\)/,
    '列表行项目名走同一个 projects.select 判定',
  );
  assert.match(list, /<span className="session-project">\{sessionProject\}<\/span>/);

  const picker = readFileSync(path.join(SRC, 'components/AgentPicker.tsx'), 'utf8');
  assert.match(
    picker,
    /canCreateSession\(info\?\.capabilities, info\?\.effective, connectionMode\)/,
    '空态启动行同样按 create 收口',
  );
  assert.match(picker, /engineChoices\(catalogue, info\)/);
});

/* -------------------------------------------------------------------------- */
/* 8. T842 — /api/info.effective 优先，旧 daemon 回落链不变                     */
/* -------------------------------------------------------------------------- */

const EFF_GRANT = {
  capabilities: [
    'sessions.list',
    'info.read',
    'projects.list',
    'projects.select',
    'sessions.create',
  ],
  source: 'code',
};
const EFF_DENY = {
  capabilities: ['sessions.list', 'projects.list'],
  source: 'default',
};

test('8. effective 优先：有 create/select → 放行（即使 capabilities 不含该位）', () => {
  // §48.1: capabilities never carries sessions.create; effective is the caller's
  // own allow-only bit list.
  assert.equal(canCreateSession(['files'], EFF_GRANT), true);
  assert.equal(canCreateSession(['files'], EFF_GRANT, 'relay'), true);
  assert.equal(canCreateSession(['files'], EFF_GRANT, 'direct'), true);
  assert.equal(canSelectProject(['projects.list'], EFF_GRANT, 'relay'), true);
  assert.equal(
    sessionProjectLabel(
      { ...sessionRow(), cwd: '/w/ProjectAlpha' },
      ['projects.list'],
      EFF_GRANT,
      'relay',
    ),
    'ProjectAlpha',
  );
});

test('9. effective 优先：无该位 → deny（即使老逻辑会放行）', () => {
  assert.equal(canCreateSession(['files', 'pty', 'projects.list'], EFF_DENY), false);
  assert.equal(canCreateSession(['info.read', 'sessions.list'], EFF_DENY, 'relay'), false);
  assert.equal(canSelectProject(CAPS_FULL, EFF_DENY, 'direct'), false);
  assert.equal(
    sessionProjectLabel({ ...sessionRow(), cwd: '/w/ProjectAlpha' }, CAPS_FULL, EFF_DENY, 'direct'),
    '',
  );
});

test('10. 无 effective 的旧 daemon：现有行为保持不变', () => {
  // Every pre-T842 assertion, plus the direct/relay split that used to be
  // web-only (web does not assume direct = host).
  assert.equal(hasPolicySnapshot(['info.read', 'sessions.list']), true);
  assert.equal(canCreateSession(['info.read', 'sessions.list']), false);
  assert.equal(canCreateSession(['info.read', 'sessions.create']), true);
  assert.equal(canCreateSession(['files', 'pty', 'projects.list']), true);
  assert.equal(canCreateSession(undefined), true);
  assert.equal(canCreateSession(['sessions.list'], undefined, 'direct'), true);
  assert.equal(canCreateSession(['sessions.list'], undefined, 'relay'), true);
  assert.equal(canCreateSession(['files'], null), true, 'null effective = absent');
  assert.equal(canSelectProject(['projects.list']), false);
  assert.equal(canSelectProject(CAPS_FULL), true);
  assert.equal(
    sessionProjectLabel({ ...sessionRow(), cwd: '/w/ProjectAlpha' }, CAPS_FULL),
    'ProjectAlpha',
  );
  // The one convergence: a pre-T834 relay guest (`guest.policy`, no `effective`)
  // now gets §43.3 defaults — the same answer the phone has always given.
  const guestCaps = ['guest.policy', 'sessions.list', 'projects.list'];
  assert.equal(canCreateSession(guestCaps, undefined, 'relay'), false);
  assert.equal(canCreateSession(guestCaps, null, 'relay'), false);
  assert.equal(canCreateSession([...guestCaps, 'sessions.create'], undefined, 'relay'), true);
  assert.equal(canSelectProject(guestCaps, undefined, 'relay'), false);
});

test('10b. effective.source（host / code / user / default）文案中英文都可读', () => {
  const words = {
    zh: { host: /主机/, code: /配对码/, user: /用户模板/, default: /默认/ },
    en: { host: /host/i, code: /pairing code/i, user: /user template/i, default: /default/i },
  };
  for (const source of ['host', 'code', 'user', 'default']) {
    const effective = { capabilities: [], source };
    setLang('zh');
    const zh = effectiveSourceNote(effective);
    assert.ok(zh && zh.trim().length > 4, `${source} zh copy`);
    assert.match(zh, words.zh[source]);
    setLang('en');
    const en = effectiveSourceNote(effective);
    assert.ok(en && en.trim().length > 4, `${source} en copy`);
    assert.match(en, words.en[source]);
    assert.notEqual(en, zh);
    setLang('zh');
    assert.equal(effectiveSourceNote(effective), zh);
  }
  assert.equal(effectiveSourceNote(undefined), null);
  assert.equal(effectiveSourceNote({ capabilities: [] }), null);
});

test('11. effective 驱动真实组件：入口出现/消失、项目标记跟随 effective', () => {
  setLang('zh');
  // Effective grants create/select although the daemon feature list lacks them.
  seed({
    capabilities: ['files', 'projects.list'],
    effective: {
      capabilities: ['sessions.list', 'projects.list', 'projects.select', 'sessions.create'],
      source: 'code',
    },
    connectionMode: 'relay',
  });
  const launchGranted = render(createElement(AgentLaunch));
  assert.match(launchGranted, /action\.newSession|新建会话|agent-launch/, '入口按 effective 出现');
  assert.match(render(createElement(AgentLaunch)), /agent-launch/);
  assert.match(render(createElement(SessionFilters)), /project-filter-trigger/);

  // Effective denies although capabilities would have allowed (info.read + create).
  seed({
    capabilities: CAPS_FULL,
    effective: { capabilities: ['sessions.list'], source: 'default' },
    connectionMode: 'relay',
  });
  assert.doesNotMatch(
    render(createElement(AgentLaunch)),
    /agent-launch/,
    'effective 无 create → 入口不渲染',
  );
  assert.doesNotMatch(render(createElement(SessionFilters)), /project-filter-trigger/);
  const detail = render(createElement(ContextBar));
  assert.doesNotMatch(detail, /context-project/);

  // Old daemon (no effective) keeps the exact old DOM.
  seed({ capabilities: ['files', 'sessions.list'] });
  assert.match(render(createElement(AgentLaunch)), /agent-launch/);
  const legacyDetail = render(createElement(ContextBar));
  assert.doesNotMatch(legacyDetail, /context-project/);
});

/* -------------------------------------------------------------------------- */
/* 12. T1300 / T1302 — agent filter needs agents.select, not agents.use        */
/* -------------------------------------------------------------------------- */

const EFF_ECHO_ONLY = {
  capabilities: ['sessions.list', 'info.read', 'projects.list', 'projects.select'],
  source: 'default',
};
/** Shipped default guest matrix (§43.3): agents.use allow, agents.select deny. */
const EFF_GUEST_DEFAULT = {
  capabilities: [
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
  source: 'default',
};
const EFF_AGENTS_USE = { capabilities: ['sessions.list', 'agents.use'], source: 'default' };
const EFF_AGENTS_SELECT = { capabilities: ['sessions.list', 'agents.select'], source: 'host' };

test('12. T1300/T1302: 只有 agents.select 才渲染 agent 过滤器；默认访客/agents.use 隐藏；legacy 保持', () => {
  setLang('zh');
  // Behaviour first (fails on the old DOM even before the shared helper exists).
  seed({ capabilities: CAPS_FULL, effective: EFF_ECHO_ONLY });
  const hidden = render(createElement(SessionFilters));
  assert.doesNotMatch(hidden, /agent-filter-trigger/, 'echo-only：agent 过滤器不渲染');
  assert.match(hidden, /project-filter-trigger/, '项目过滤器仍在');

  // T1302: the shipped default guest has agents.use allow but agents.select deny;
  // the agent dropdown must stay hidden (only the built-in engine is usable).
  seed({ capabilities: CAPS_FULL, effective: EFF_GUEST_DEFAULT });
  assert.doesNotMatch(
    render(createElement(SessionFilters)),
    /agent-filter-trigger/,
    '默认访客（仅 agents.use）不显示 agent 过滤器',
  );
  seed({ capabilities: CAPS_FULL, effective: EFF_AGENTS_USE });
  assert.doesNotMatch(
    render(createElement(SessionFilters)),
    /agent-filter-trigger/,
    'agents.use 单独不足以显示 agent 过滤器',
  );
  seed({ capabilities: CAPS_FULL, effective: EFF_AGENTS_SELECT });
  assert.match(render(createElement(SessionFilters)), /agent-filter-trigger/, 'agents.select 可见');
  seed({ capabilities: CAPS_FULL });
  assert.match(render(createElement(SessionFilters)), /agent-filter-trigger/, 'legacy 可见');

  assert.equal(
    typeof sessionAgentFilterLib.canUseAgentFilter,
    'function',
    'canUseAgentFilter 必须存在于共享判定',
  );
  assert.equal(sessionAgentFilterLib.canUseAgentFilter(EFF_ECHO_ONLY), false);
  assert.equal(sessionAgentFilterLib.canUseAgentFilter(EFF_GUEST_DEFAULT), false);
  assert.equal(sessionAgentFilterLib.canUseAgentFilter(EFF_AGENTS_USE), false);
  assert.equal(sessionAgentFilterLib.canUseAgentFilter(EFF_AGENTS_SELECT), true);
  assert.equal(
    sessionAgentFilterLib.canUseAgentFilter(undefined),
    true,
    'legacy 无 effective 不变',
  );
  assert.equal(sessionAgentFilterLib.canUseAgentFilter(null), true);
  assert.equal(sessionAgentFilterLib.canUseAgentFilter({}), true, 'malformed ⇒ 当 absent');
});

/* -------------------------------------------------------------------------- */
/* 13. T1300 — sessions.create deny: every visible new-session entry hidden    */
/* -------------------------------------------------------------------------- */

test('13. T1300: 无 sessions.create 时侧栏/空态/启动行都没有新建入口', () => {
  setLang('zh');
  const list = readFileSync(path.join(SRC, 'components/SessionList.tsx'), 'utf8');
  assert.match(
    list,
    /const canCreate = canCreateSession\(server\?\.capabilities, server\?\.effective, connectionMode\);/,
  );
  assert.match(list, /\{canCreate && \(\s*<button[\s\S]{0,500}data-testid="session-new"/);
  assert.match(list, /\{creating && canCreate && \(/);
  assert.match(list, /\{canCreate && <AgentSelect id="session-empty-agent" \/>\}/);
  assert.match(list, /\{canCreate && \(\s*<button[\s\S]{0,300}\{t\('action\.newSession'\)\}/);
  assert.equal(
    (list.match(/data-testid="session-new"/g) ?? []).length,
    1,
    '只有一个 `+` 入口，且在 canCreate 内',
  );

  const picker = readFileSync(path.join(SRC, 'components/AgentPicker.tsx'), 'utf8');
  assert.match(picker, /if \(!canCreate\) return null;/);

  seed({
    capabilities: CAPS_FULL,
    effective: { capabilities: ['sessions.list'], source: 'default' },
  });
  const denied = render(createElement(AgentLaunch));
  assert.equal(denied, '', 'sessions.create deny → AgentLaunch 不渲染');
});

/* -------------------------------------------------------------------------- */
/* 14. T1362 — 桌面端新建会话可以选择项目                                      */
/* -------------------------------------------------------------------------- */

test('14. T1362: AgentLaunch 渲染项目选择器；无 projects.select / effective deny 隐藏', () => {
  setLang('zh');
  seed();
  const launch = render(createElement(AgentLaunch));
  assert.match(launch, /data-testid="new-session-project-trigger"/);
  assert.match(launch, /全部项目/, '默认显示全部项目');
  assert.match(launch, /agent-launch/);

  seed({ selectedProject: 'prj_alpha' });
  const picked = render(createElement(AgentLaunch));
  assert.match(picked, /data-testid="new-session-project-trigger"/);
  assert.match(picked, /ProjectAlpha/, '触发器显示当前选中的项目名');

  // Guest: may list projects but not select one → the selector is not rendered.
  seed({
    capabilities: ['files', 'info.read', 'sessions.list', 'sessions.create', 'projects.list'],
  });
  const guest = render(createElement(AgentLaunch));
  assert.doesNotMatch(guest, /new-session-project-trigger/);
  assert.doesNotMatch(guest, /全部项目/);

  // Effective policy denies projects.select although capabilities carried it.
  seed({
    capabilities: CAPS_FULL,
    effective: { capabilities: ['sessions.list', 'sessions.create'], source: 'default' },
  });
  assert.doesNotMatch(render(createElement(AgentLaunch)), /new-session-project-trigger/);

  // Legacy daemon without projects.list → still hidden.
  seed({ capabilities: ['files', 'sessions.list', 'sessions.create'] });
  assert.doesNotMatch(render(createElement(AgentLaunch)), /new-session-project-trigger/);
});

test('15. T1362: 新会话 ContextBar 显示项目 chip（全部项目 / 当前项目），规则与有会话时一致', () => {
  setLang('zh');
  seed();
  const bar = render(createElement(ContextBar));
  assert.match(bar, /data-testid="context-project"/);
  assert.match(bar, /全部项目/, '未选项目时显示全部项目');

  seed({ selectedProject: 'prj_alpha' });
  const picked = render(createElement(ContextBar));
  assert.match(picked, /data-testid="context-project"/);
  assert.match(picked, /ProjectAlpha/, '显示当前项目名');

  // No projects.select → the chip is gone (same gate as the session chip).
  seed({ capabilities: ['files', 'info.read', 'sessions.list', 'projects.list'] });
  assert.doesNotMatch(render(createElement(ContextBar)), /context-project/);

  // No projects capability at all → hidden.
  seed({ capabilities: ['files', 'sessions.list'] });
  assert.doesNotMatch(render(createElement(ContextBar)), /context-project/);

  // Echo has no project — an echo session still renders no project chip.
  seed({ session: sessionRow({ engine: 'echo', agent: null, model: null }) });
  assert.doesNotMatch(render(createElement(ContextBar)), /context-project/);
});

test('16. T1362: 侧栏新建行 .session-create 渲染项目选择器（在标题输入前）', () => {
  const list = readFileSync(path.join(SRC, 'components/SessionList.tsx'), 'utf8');
  assert.match(list, /from '\.\/ProjectSelect'/);
  const createAt = list.indexOf('className="session-create"');
  const selectAt = list.indexOf('<ProjectSelect', createAt);
  const inputAt = list.indexOf('<input', createAt);
  assert.ok(
    createAt > 0 && selectAt > createAt && selectAt < inputAt,
    '.session-create 内、标题输入之前渲染 ProjectSelect',
  );
  assert.match(
    list,
    /<ProjectSelect id="session-create-project" testId="session-create-project-trigger" \/>/,
  );
  // The reusable component owns the menu/dialog; SessionList stays import-free
  // of ProjectSwitcher / ProjectAddDialog (session-filters.test.mjs pins this).
  assert.equal(/from '\.\/ProjectSwitcher'/.test(list), false);
  assert.equal(/ProjectAddDialog/.test(list), false);
});
