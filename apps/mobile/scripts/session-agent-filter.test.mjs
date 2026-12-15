#!/usr/bin/env node
/**
 * Session-list **agent filter** on the phone (ADR-0006) — the minimal parity
 * the desktop row got, inside the project sheet the phone already had.
 *
 *   node apps/mobile/scripts/session-agent-filter.test.mjs
 *
 * 桌面把「项目 / Agent」两个过滤器挪到了搜索框下面；手机上**不做布局重排**，
 * 所以 Agent 只是加进原有那个项目筛选 sheet。这一层钉住的是请求与默认值：
 *
 *   1. 默认 = 内置引擎（`transport === 'core'`，通常是 `nini`）；没有 core 行或
 *      没有 `/api/agents` ⇒ 所有 agent，绝不因此空列表；
 *   2. 只带 agent 的请求走 transport 的 `/api/sessions?limit=…&agent=…`；
 *      两个都没有时仍然是 SDK 原来那一次调用（逐字节不变）；
 *   3. `?project=` 与 `?agent=` 同时带，顺序是 limit → before → project → agent；
 *   4. 切 Agent 清空旧行、重置游标、只发一次首页；分页（before）带上同样的过滤。
 *
 * `src/sessions/projects.ts` 只有类型导入，node 的 type stripping 直接加载；
 * `src/agents/agents.ts` 同样无运行时依赖。
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const { coreAgentId, parseAgents } = await import(
  pathToFileURL(path.join(srcDir, 'agents', 'agents.ts')).href
);
const { createProjectScope, fetchSessionsPage, sessionsPath } = await import(
  pathToFileURL(path.join(srcDir, 'sessions', 'projects.ts')).href
);
const effectivePolicy = await import(
  pathToFileURL(path.join(srcDir, 'sessions', 'effective-policy.ts')).href
);

/** The stock daemon: built-in `nini` (transport core) + one ACP agent. */
const CATALOGUE = parseAgents({
  items: [
    { id: 'nini', name: 'Nini', transport: 'core', default: true, running: true },
    { id: 'opencode', name: 'OpenCode', transport: 'stdio', running: true },
  ],
  default: 'nini',
});

const NO_CORE = parseAgents({
  items: [{ id: 'opencode', name: 'OpenCode', transport: 'stdio', default: true }],
  default: 'opencode',
});

/* -------------------------------------------------------------------------- */
/* 1. 默认值                                                                   */
/* -------------------------------------------------------------------------- */

test('the default agent is the built-in engine, and 所有 agent without one', () => {
  assert.equal(coreAgentId(CATALOGUE), 'nini');
  assert.equal(coreAgentId(NO_CORE), null, 'no core row ⇒ no default');
  assert.equal(coreAgentId(null), null, 'no /api/agents ⇒ no default');
});

/* -------------------------------------------------------------------------- */
/* 2. URL 形状                                                                 */
/* -------------------------------------------------------------------------- */

test('the URL keeps the SDK shape and appends agent last', () => {
  assert.equal(sessionsPath(30, null, null), '/api/sessions?limit=30');
  assert.equal(sessionsPath(30, 'cur', null), '/api/sessions?limit=30&before=cur');
  assert.equal(sessionsPath(30, null, null, 'nini'), '/api/sessions?limit=30&agent=nini');
  assert.equal(
    sessionsPath(30, 'cur', 'prj_a', 'nini'),
    '/api/sessions?limit=30&before=cur&project=prj_a&agent=nini',
    'limit → before → project → agent',
  );
});

/* -------------------------------------------------------------------------- */
/* 3. 无过滤 == SDK 调用；有过滤 == transport                                  */
/* -------------------------------------------------------------------------- */

test('no filter is the SDK call; an agent-only filter goes through the transport', async () => {
  const calls = [];
  const http = {
    listSessions: async (limit, before, options) => {
      calls.push({ kind: 'sdk', limit, before, options });
      return [{ id: 'ses_sdk' }];
    },
    transport: {
      request: async (method, url) => {
        calls.push({ kind: 'transport', method, url });
        return { items: [{ id: 'ses_agent' }], has_more: false, next_before: null };
      },
    },
  };

  const plain = await fetchSessionsPage(http, { limit: 30, before: null, project: null });
  assert.equal(calls[0].kind, 'sdk', 'byte-identical SDK request when nothing filters');
  assert.equal(plain.items[0].id, 'ses_sdk');

  const filtered = await fetchSessionsPage(http, {
    limit: 30,
    before: null,
    project: null,
    agent: 'nini',
  });
  assert.equal(calls[1].kind, 'transport');
  assert.equal(calls[1].url, '/api/sessions?limit=30&agent=nini');
  assert.equal(filtered.items[0].id, 'ses_agent');
});

/* -------------------------------------------------------------------------- */
/* 4. 作用域：默认带 agent、切换重置、分页同参                                  */
/* -------------------------------------------------------------------------- */

test('the scope carries the agent on the first page, after a switch and while paging', async () => {
  const requests = [];
  let agent = 'nini';
  const pages = {
    '|nini': { items: [{ id: 'a' }, { id: 'b' }], hasMore: true, nextBefore: 'cur:nini' },
    '|opencode': { items: [{ id: 'c' }], hasMore: true, nextBefore: 'cur:opencode' },
  };
  const deps = {
    isCapable: () => false, // no projects.list: the agent filter still works
    limit: 30,
    loadPage: async (query) => {
      requests.push({ ...query });
      if (query.before) return { items: [], hasMore: false, nextBefore: null };
      return (
        pages[`${query.project ?? ''}|${query.agent ?? ''}`] ?? {
          items: [],
          hasMore: false,
          nextBefore: null,
        }
      );
    },
    agentId: () => agent,
    onAgentSelection: (next) => {
      agent = next;
    },
  };
  const scope = createProjectScope(deps);

  await scope.start();
  assert.equal(requests.at(-1).agent, 'nini', 'the first page is filtered by default');

  await scope.selectAgent('opencode');
  assert.equal(agent, 'opencode', 'the store owns the pick');
  assert.equal(requests.at(-1).agent, 'opencode');
  assert.equal(requests.at(-1).before, null, 'a switch asks for a first page');
  assert.equal(scope.agentId, 'opencode');

  await scope.more();
  assert.equal(requests.at(-1).before, 'cur:opencode', 'the cursor continues the filter');
  assert.equal(requests.at(-1).agent, 'opencode', 'and paging keeps it');

  await scope.selectAgent(null);
  assert.equal(requests.at(-1).agent ?? null, null, '所有 agent sends no agent parameter');
  assert.equal(scope.agentId, null);
});

/* ------------------------------------------- T749: 非 core agent 的切换语义 */

test('T749 切到非 core agent：仍然清空 + 只发一页，且游标不带着旧 project', async () => {
  // Same switch contract as any agent change (clear, reset the cursor, exactly
  // one first page) — plus the project that was picked must not leak into the
  // non-core agent's request, and the old cursor must not survive the switch.
  const requests = [];
  let agent = null;
  const deps = {
    isCapable: () => true,
    limit: 30,
    loadProjects: async () => ({ items: [{ id: 'p1', path: '/Users/jerry/nini' }] }),
    loadPage: async (query) => {
      requests.push({ ...query });
      if (query.before) return { items: [], hasMore: false, nextBefore: null };
      return { items: [{ id: 'r' }], hasMore: true, nextBefore: `cur:${query.project ?? ''}` };
    },
    agentId: () => agent,
    isProjectScopedAgent: (id) => id !== 'opencode',
    onAgentSelection: (next) => {
      agent = next;
    },
    resets: 0,
    onReset() {
      this.resets += 1;
    },
  };
  const scope = createProjectScope(deps);

  await scope.start();
  await scope.select('p1');
  assert.equal(requests.at(-1).project, 'p1', 'the project page was scoped');
  const resetsAfterPick = deps.resets;

  const before = requests.length;
  await scope.selectAgent('opencode');
  assert.equal(agent, 'opencode', 'the store owns the pick');
  assert.equal(requests.length, before + 1, 'exactly one new first page');
  assert.equal(deps.resets, resetsAfterPick + 1, 'the old rows are cleared once');
  assert.equal(requests.at(-1).before, null, 'cursor reset, not inherited');
  assert.equal(requests.at(-1).project, null, 'no project= for this agent');
  assert.equal(requests.at(-1).agent, 'opencode');

  // Paging continues from the *new* first page's cursor, never the project one.
  await scope.more();
  assert.equal(requests.at(-1).before, 'cur:', 'the cursor came from the unscoped page');
  assert.equal(requests.at(-1).project, null);
  assert.equal(requests.at(-1).agent, 'opencode');
});

/* -------------------------------------------------------------------------- */
/* 5. T1300 / T1302 — the agent filter needs agents.select                    */
/* -------------------------------------------------------------------------- */

test('T1300/T1302: 只有 agents.select 才显示过滤入口；默认访客/agents.use 隐藏；legacy 保持', async () => {
  assert.equal(
    typeof effectivePolicy.agentFilterAllowed,
    'function',
    'agentFilterAllowed 必须存在于共享判定模块',
  );
  const echoOnly = { capabilities: ['sessions.list', 'info.read'], source: 'default' };
  // Shipped default guest matrix (§43.3): agents.use allow, agents.select deny.
  const guestDefault = {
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
  const withUse = { capabilities: ['sessions.list', 'agents.use'], source: 'default' };
  const withSelect = { capabilities: ['sessions.list', 'agents.select'], source: 'host' };
  assert.equal(effectivePolicy.agentFilterAllowed(echoOnly), false);
  assert.equal(
    effectivePolicy.agentFilterAllowed(guestDefault),
    false,
    '默认访客隐藏 agent 过滤器',
  );
  assert.equal(effectivePolicy.agentFilterAllowed(withUse), false, 'agents.use 单独不足');
  assert.equal(effectivePolicy.agentFilterAllowed(withSelect), true);
  assert.equal(effectivePolicy.agentFilterAllowed(undefined), true);
  assert.equal(effectivePolicy.agentFilterAllowed(null), true);
  assert.equal(effectivePolicy.agentFilterAllowed({}), true);
});

test('T1300: echo-only 的列表作用域不带 agent 参数（即使有持久化 pick）', async () => {
  const requests = [];
  const echoOnly = { capabilities: ['sessions.list'], source: 'default' };
  const deps = {
    isCapable: () => false,
    limit: 30,
    loadPage: async (query) => {
      requests.push({ ...query });
      return { items: [], hasMore: false, nextBefore: null };
    },
    agentId: () => (effectivePolicy.agentFilterAllowed(echoOnly) ? 'nini' : null),
  };
  const scope = createProjectScope(deps);
  await scope.start();
  assert.equal(requests.at(-1).agent ?? null, null, '不发 ?agent=');
  assert.equal(scope.agentId, null);
});
