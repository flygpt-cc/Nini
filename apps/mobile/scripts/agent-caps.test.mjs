#!/usr/bin/env node
/**
 * 按会话所属 agent 决定入口（手机）。
 *
 *   node apps/mobile/scripts/agent-caps.test.mjs
 *
 * `/api/info.capabilities` 是 daemon 并集；每个会话真正的能力位在
 * `GET /api/agents`（`items[].capabilities`）+ `session.agent`。这里钉住
 * `src/sessions/agentCaps.ts` 的纯规则、与 `sessions/running.ts` 的计数组合，
 * 以及组件确实按能力位隐藏的事实：
 *
 *   1. nini 会话：⇉ 计数 2、子代理段可见、六个入口全开；
 *   2. opencode 会话：⇉ 计数 0、子代理段不渲染、后台任务段照旧（▣ 1）；
 *   3. `/api/agents` 为空 → 全开（向后兼容）；
 *   4. steer 选项过滤：opencode 只剩 auto（声明了 queue 的 agent 是 auto/queue）；
 *   5. 切换会话（nini ↔ opencode）时重算。
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const srcDir = path.join(appRoot, 'src');

const {
  capsForAgent,
  deliveryOptionsFor,
  hasAgentCap,
  hasSessionAgentCap,
  modelSwitchBlock,
  sessionAgent,
  sessionDeliveryOptions,
} = await import(pathToFileURL(path.join(srcDir, 'sessions', 'agentCaps.ts')).href);

const {
  countsForSummary,
  hasSessionJobsCapability,
  hasShellJobsCapability,
  hasSubagentsCapability,
} = await import(pathToFileURL(path.join(srcDir, 'sessions', 'running.ts')).href);

const source = (rel) => readFile(path.join(srcDir, rel), 'utf8');

// Real `/api/agents` nini row (static list + `sessions.model` /
// `sessions.subagents` / `prompt.steer`, probed by `core_agent`).
const NINI_CAPS = {
  sessions: true,
  'prompt.queue': true,
  'sessions.pin': true,
  'sessions.rename': true,
  tools: true,
  'sessions.subagents': true,
  'sessions.model': true,
  'prompt.steer': true,
};

const OPENCODE_CAPS = {
  tools: true,
  pty: false,
  resume: true,
  'sessions.remote': true,
  'sessions.adopt': true,
  // T1376: opencode declares its own background jobs + subagents now.
  'sessions.jobs': true,
};

const CATALOGUE = {
  items: [
    { id: 'nini', running: true, capabilities: NINI_CAPS },
    { id: 'opencode', running: true, capabilities: OPENCODE_CAPS },
  ],
};

const nini = { id: 'ses_nini', agent: 'nini' };
const opencode = { id: 'ses_oc', agent: 'opencode' };

/** 与 `RunningPanel` 同一公式：daemon 位 ∧ agent 位。 */
const sectionVisible = (capabilities, catalogue, session) =>
  hasSubagentsCapability(capabilities) && hasSessionAgentCap(catalogue, session, 'sessions.subagents');

const summary = { total: 2, running: 1, descendants: 3, children: [{ id: 'c1', status: 'running' }] };
const jobs = [
  { id: 'j1', status: 'running', command: 'pnpm dev' },
  { id: 'j2', status: 'done', command: 'pnpm build' },
];
const DAEMON = ['sessions.subagents', 'shell.background'];

/* 1 ------------------------------------------------------------------- nini */
test('nini 会话：子代理段可见，计数 1 / 1，六个入口全开', () => {
  const counts = countsForSummary(summary, jobs);
  assert.deepEqual(counts, { subagents: 1, jobs: 1, total: 2 });
  assert.equal(sectionVisible(DAEMON, CATALOGUE, nini), true);
  for (const bit of [
    'sessions.subagents',
    'sessions.model',
    'sessions.pin',
    'sessions.rename',
    'prompt.steer',
    'prompt.queue',
  ]) {
    assert.equal(hasAgentCap(CATALOGUE, 'nini', bit), true, bit);
  }
  assert.deepEqual(sessionDeliveryOptions(CATALOGUE, nini), ['auto', 'queue', 'steer']);
  assert.equal(modelSwitchBlock(['sessions.model'], CATALOGUE, nini, true), null);
});

/* 2 --------------------------------------------------------------- opencode */
test('opencode 会话：子代理段不渲染，后台任务段照旧', () => {
  // same session row summary, but the agent has no subagents → the header
  // `⇉` count is zeroed by the screen, not by the daemon capability.
  const counts = countsForSummary(summary, jobs);
  assert.equal(counts.subagents, 1);
  assert.equal(sectionVisible(DAEMON, CATALOGUE, opencode), false);
  const shown = hasSessionAgentCap(CATALOGUE, opencode, 'sessions.subagents')
    ? counts
    : { ...counts, subagents: 0 };
  assert.deepEqual(shown, { subagents: 0, jobs: 1, total: 2 });
  // jobs stay daemon-level: `▣ 1` is still there.
  assert.equal(counts.jobs, 1);
  assert.equal(hasAgentCap(CATALOGUE, 'opencode', 'prompt.steer'), false);
  assert.equal(modelSwitchBlock(['sessions.model'], CATALOGUE, opencode, true), 'agent');
});

test('T1376: 只有 `sessions.jobs` 时，任务段只对声明了该位的 agent 显示', async () => {
  const jobsVisible = (capabilities, catalogue, session) =>
    hasShellJobsCapability(capabilities) ||
    (hasSessionJobsCapability(capabilities) &&
      hasSessionAgentCap(catalogue, session, 'sessions.jobs'));
  const daemon = ['sessions.subagents', 'sessions.jobs'];
  // opencode 声明了 `sessions.jobs` → 自己的会话显示任务段。
  assert.equal(jobsVisible(daemon, CATALOGUE, opencode), true);
  // nini 的映射明确不含 `sessions.jobs` → 不把 opencode 的位当成自己的。
  assert.equal(jobsVisible(daemon, CATALOGUE, nini), false);
  // daemon 有 `shell.background` 时对所有会话开放（历史行为）。
  assert.equal(jobsVisible(DAEMON, CATALOGUE, nini), true);
  // 没有目录（老服务）→ 未知即兼容。
  assert.equal(jobsVisible(daemon, null, nini), true);
  // 源码确实按这条公式门控（Counting + panel props）。
  const chat = await source('screens/ChatScreen.tsx');
  assert.match(chat, /jobsSupported=\{agentSupportsJobs\}/);
  assert.match(chat, /const liveJobs = agentSupportsJobs \? counts\.jobs : 0;/);
});

/* 3 --------------------------------------------------------- empty catalog */
test('/api/agents 为空 → 全开（向后兼容）', () => {
  for (const empty of [null, undefined, { items: [] }]) {
    assert.equal(capsForAgent(empty, 'opencode'), null);
    for (const bit of ['sessions.subagents', 'prompt.steer', 'sessions.pin']) {
      assert.equal(hasAgentCap(empty, 'opencode', bit), true, bit);
    }
    assert.deepEqual(deliveryOptionsFor(empty, 'opencode'), ['auto', 'queue', 'steer']);
    assert.equal(sectionVisible(DAEMON, empty, opencode), true);
  }
  // Unknown id and an empty map are "unknown", not "nothing".
  assert.equal(hasAgentCap(CATALOGUE, 'ghost', 'sessions.subagents'), true);
  assert.equal(hasAgentCap({ items: [{ id: 'blank', caps: {} }] }, 'blank', 'sessions.pin'), true);
  assert.equal(sessionAgent(undefined), null);
});

/* 4 -------------------------------------------------- delivery option list */
test('steer 选项过滤：opencode 只剩 auto；有 queue 的 agent 是 auto/queue', () => {
  assert.deepEqual(deliveryOptionsFor(CATALOGUE, 'opencode'), ['auto']);
  assert.deepEqual(deliveryOptionsFor(CATALOGUE, 'nini'), ['auto', 'queue', 'steer']);
  const queueOnly = { items: [{ id: 'q', caps: { 'prompt.queue': true } }] };
  assert.deepEqual(deliveryOptionsFor(queueOnly, 'q'), ['auto', 'queue']);
  const steerOnly = { items: [{ id: 's', caps: { 'prompt.steer': true } }] };
  assert.deepEqual(deliveryOptionsFor(steerOnly, 's'), ['auto', 'steer']);
});

/* 5 ------------------------------------------------ switching sessions */
test('切换会话后重算（nini ↔ opencode）', () => {
  const view = (session) => ({
    subagents: hasSessionAgentCap(CATALOGUE, session, 'sessions.subagents'),
    steer: hasSessionAgentCap(CATALOGUE, session, 'prompt.steer'),
    pin: hasSessionAgentCap(CATALOGUE, session, 'sessions.pin'),
    model: modelSwitchBlock(['sessions.model'], CATALOGUE, session, true),
  });
  assert.deepEqual(view(nini), { subagents: true, steer: true, pin: true, model: null });
  assert.deepEqual(view(opencode), { subagents: false, steer: false, pin: false, model: 'agent' });
});

/* wiring ---------------------------------------------------------------- */
test('组件真的按能力位隐藏（源码断言）', async () => {
  const panel = await source('components/RunningPanel.tsx');
  assert.match(panel, /subagentsSupported !== false && hasSubagentsCapability/);
  assert.match(panel, /\{canSubagents \? \(/);
  const chat = await source('screens/ChatScreen.tsx');
  assert.match(chat, /agentSupportsSubagents/);
  assert.match(chat, /subagentsSupported=\{agentSupportsSubagents\}/);
  assert.match(chat, /agentSupportsModel=\{agentSupportsModel\}/);
  const delivery = await source('composer/delivery.ts');
  assert.match(delivery, /longPress === true && input\.queueCapable !== false/);
  // T702: the per-row gate lives in `sessions/actions.ts` (the menu list both
  // platforms render); the hook only sequences the chosen action.
  const actions = await source('sessions/actions.ts');
  assert.match(actions, /hasAgentCap\(agents, agent, 'sessions\.pin'\)/);
  assert.match(actions, /hasAgentCap\(agents, agent, 'sessions\.rename'\)/);
});
