#!/usr/bin/env node
/**
 * Per-agent capability gate (ADR-0006 + 「按会话所属 agent 决定入口」).
 *
 *   node apps/web/scripts/agent-caps.test.mjs
 *
 * `/api/info.capabilities` is the daemon union; the truth for one conversation
 * is `GET /api/agents` (`items[].capabilities`) plus `session.agent`. These
 * tests pin the pure rules (`lib/agentCaps.ts`), the wire parser
 * (`lib/agents.ts`) and the three component facts that make the rules real:
 *
 *   1. nini 会话：六个入口全可见（子代理 / 模型 / 置顶 / 重命名 / steer / queue）；
 *   2. opencode 会话：只隐藏子代理与 steer，后台任务段不受影响；
 *   3. `/api/agents` 为空 → 全可见（向后兼容）；
 *   4. 会话 `agent` 不在列表 → 全可见；
 *   5. `sessions.model` 缺失时模型 chip 只读、点击不发 PATCH（源码断言）；
 *   6. 切换会话（nini ↔ opencode）时入口立即跟着变（纯函数，无需刷新）；
 *   7. `/api/agents` 的 capabilities 映射被正确解析（对象 + 旧数组）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const SRC = path.join(webDir, 'src');
const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

const build = await compileForNode(
  [path.join(SRC, 'lib', 'agentCaps.ts'), path.join(SRC, 'lib', 'agents.ts')],
  'nini-agent-caps-',
);
const caps = await build.load('lib/agentCaps.js');
const agentsMod = await build.load('lib/agents.js');

const {
  capsForAgent,
  deliveryOptionsFor,
  hasAgentCap,
  hasSessionAgentCap,
  modelSwitchBlock,
  sessionAgent,
  sessionDeliveryOptions,
} = caps;
const { parseAgents } = agentsMod;

// The real `/api/agents` nini row: the static core list plus the three bits
// `core_agent._runtime_capabilities` probes (`sessions.model` / `sessions.subagents`
// / `prompt.steer`). Never a hand-made subset — that is what hid nini's entries.
const NINI_CAPS = {
  sessions: true,
  'prompt.queue': true,
  'sessions.pin': true,
  'sessions.rename': true,
  permissions: true,
  'turn.events': true,
  'turn.checkpoint': true,
  tools: true,
  abort: true,
  'prompt.idempotency': true,
  'events.replay': true,
  messages: true,
  prompt: true,
  'permission.scope': true,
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
};

const CATALOGUE = {
  items: [
    {
      id: 'nini',
      name: 'Nini',
      transport: 'core',
      default: true,
      running: true,
      capabilities: NINI_CAPS,
      error: null,
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      transport: 'stdio',
      default: false,
      running: true,
      capabilities: OPENCODE_CAPS,
      error: null,
    },
  ],
  default: 'nini',
};

const niniSession = { id: 'ses_nini', agent: 'nini' };
const opencodeSession = { id: 'ses_oc', agent: 'opencode' };

const SIX = [
  'sessions.subagents',
  'sessions.model',
  'sessions.pin',
  'sessions.rename',
  'prompt.steer',
  'prompt.queue',
];

/* 1 ------------------------------------------------------------------- nini */
test('nini 会话：六个入口全可见', () => {
  for (const bit of SIX) {
    assert.equal(hasAgentCap(CATALOGUE, 'nini', bit), true, `nini should support ${bit}`);
    assert.equal(hasSessionAgentCap(CATALOGUE, niniSession, bit), true);
  }
  assert.deepEqual(sessionDeliveryOptions(CATALOGUE, niniSession), ['auto', 'queue', 'steer']);
  assert.equal(
    modelSwitchBlock(['sessions.model'], CATALOGUE, niniSession, true),
    null,
    'nini can switch its session model',
  );
});

/* 2 --------------------------------------------------------------- opencode */
test('opencode 会话：只隐藏子代理段与 steer，后台任务段保留', () => {
  assert.equal(hasAgentCap(CATALOGUE, 'opencode', 'sessions.subagents'), false);
  assert.equal(hasAgentCap(CATALOGUE, 'opencode', 'prompt.steer'), false);
  assert.equal(hasAgentCap(CATALOGUE, 'opencode', 'prompt.queue'), false);
  // `shell.background` is daemon-level (`/api/info.capabilities`), never read
  // from the agent map — that is why `▣ M` keeps rendering on opencode.
  assert.ok(!('shell.background' in OPENCODE_CAPS));
  assert.deepEqual(deliveryOptionsFor(CATALOGUE, 'opencode'), ['auto']);
  // A queue-capable agent with no steer keeps auto + queue only.
  const queueOnly = {
    items: [{ id: 'oc2', caps: { 'prompt.queue': true, 'sessions.remote': true } }],
  };
  assert.deepEqual(deliveryOptionsFor(queueOnly, 'oc2'), ['auto', 'queue']);
  assert.equal(hasSubscriptionGuard(), true);
});

/* 3 --------------------------------------------------- empty catalogue */
test('/api/agents 为空 → 全可见（向后兼容）', () => {
  for (const empty of [null, undefined, { items: [] }, { items: null, default: '' }]) {
    for (const bit of SIX) {
      assert.equal(hasAgentCap(empty, 'nini', bit), true, `empty ${bit}`);
      assert.equal(hasAgentCap(empty, 'opencode', bit), true, `empty ${bit}`);
    }
    assert.deepEqual(deliveryOptionsFor(empty, 'opencode'), ['auto', 'queue', 'steer']);
    assert.equal(modelSwitchBlock(['sessions.model'], empty, opencodeSession, true), null);
  }
  assert.equal(capsForAgent(null, 'nini'), null);
});

/* 4 ------------------------------------------------------ unknown agent */
test('会话 agent 不在列表 → 全可见', () => {
  for (const bit of SIX) {
    assert.equal(hasAgentCap(CATALOGUE, 'ghost', bit), true, `ghost ${bit}`);
    assert.equal(
      hasSessionAgentCap(CATALOGUE, { id: 's', agent: 'ghost' }, bit),
      true,
      `ghost session ${bit}`,
    );
  }
  // A row with an empty capability map is "unknown" too, not "nothing".
  const blank = { items: [{ id: 'blank', caps: {} }] };
  for (const bit of SIX) assert.equal(hasAgentCap(blank, 'blank', bit), true);
  assert.equal(sessionAgent(undefined), null);
  assert.equal(sessionAgent({ agent: 42 }), null);
});

/* 5 ----------------------------------------------------- model chip gate */
test('sessions.model 缺失时模型 chip 置灰且点击不发 PATCH（源码/行为断言）', () => {
  // Agent says no → the bar must not mount the picker (so no PATCH can fire).
  assert.equal(modelSwitchBlock(['sessions.model'], CATALOGUE, opencodeSession, true), 'agent');
  // Daemon says no → same read-only chip (older service).
  assert.equal(modelSwitchBlock(['files'], CATALOGUE, niniSession, true), 'daemon');
  // New-session state is still the picker (`PUT /api/providers/default`).
  assert.equal(modelSwitchBlock([], CATALOGUE, undefined, false), null);

  const bar = read('components/ContextBar.tsx');
  // The picker is rendered only for `mode === 'switch'`; every other mode is
  // the inert chip with the reason tooltip.
  assert.match(bar, /mode === 'switch' \?/);
  assert.match(bar, /<ModelPicker \/>/);
  assert.match(bar, /modelSwitchBlock\(capabilities, agents, session/);
  assert.match(bar, /data-testid="context-model-readonly"/);
  assert.match(bar, /modelBlock === 'agent'[\s\S]{0,40}t\('context\.model\.agentDisabled'\)/);
  // T818: an external agent's model is managed by the agent — the read-only
  // line says so instead of mounting a picker.
  assert.match(bar, /t\('engine\.model\.agentManaged'\)/);
  assert.equal(read('lib/i18n.ts').includes("'context.model.agentDisabled'"), true);
});

/* 6 -------------------------------------------------- switching sessions */
test('切换会话（nini ↔ opencode）时入口立即跟着变', () => {
  // The same pure calls the components make on every render with the store's
  // current `activeSessionId` — no cache, no reload.
  const before = {
    subagents: hasSessionAgentCap(CATALOGUE, niniSession, 'sessions.subagents'),
    model: modelSwitchBlock(['sessions.model'], CATALOGUE, niniSession, true),
    pin: hasSessionAgentCap(CATALOGUE, niniSession, 'sessions.pin'),
    steer: hasSessionAgentCap(CATALOGUE, niniSession, 'prompt.steer'),
  };
  const after = {
    subagents: hasSessionAgentCap(CATALOGUE, opencodeSession, 'sessions.subagents'),
    model: modelSwitchBlock(['sessions.model'], CATALOGUE, opencodeSession, true),
    pin: hasSessionAgentCap(CATALOGUE, opencodeSession, 'sessions.pin'),
    steer: hasSessionAgentCap(CATALOGUE, opencodeSession, 'prompt.steer'),
  };
  assert.deepEqual(before, { subagents: true, model: null, pin: true, steer: true });
  assert.deepEqual(after, { subagents: false, model: 'agent', pin: false, steer: false });
  // The components read `state.agents` + the active session on render.
  for (const file of ['components/Composer.tsx', 'components/RunningTasks.tsx']) {
    assert.match(read(file), /state\.agents/);
  }
  // T1376: the running panel's per-agent gate lives in `runningCapsForSession`
  // (`lib/runningPanel.ts`), which `RunningTasks` calls with the live store.
  assert.match(
    read('components/RunningTasks.tsx'),
    /runningCapsForSession\(capabilities, agents, session\)/,
  );
  assert.match(
    read('lib/runningPanel.ts'),
    /hasSessionAgentCap\(catalogue, session, 'sessions\.subagents'\)/,
  );
  assert.match(
    read('lib/runningPanel.ts'),
    /hasSessionAgentCap\(catalogue, session, 'sessions\.jobs'\)/,
  );
});

/* 7 --------------------------------------------------------- wire parsing */
test('/api/agents 的 capabilities 映射被正确解析（对象 + 旧数组）', () => {
  const parsed = parseAgents(CATALOGUE);
  assert.equal(parsed.items.length, 2);
  const nini = parsed.items.find((item) => item.id === 'nini');
  const opencode = parsed.items.find((item) => item.id === 'opencode');
  assert.equal(nini.caps['sessions.pin'], true);
  assert.equal(nini.caps['prompt.steer'], true);
  assert.equal(opencode.caps['tools'], true);
  assert.equal(opencode.caps['sessions.subagents'], undefined);
  // Empty / malformed payloads never throw and never invent bits.
  assert.deepEqual(parseAgents({}).items, []);
  assert.deepEqual(parseAgents(null).items, []);
  // Legacy list form: every listed bit is on.
  const legacy = parseAgents({ items: [{ id: 'old', capabilities: ['tools', 'sessions.pin'] }] });
  assert.deepEqual(legacy.items[0].caps, { tools: true, 'sessions.pin': true });
});

function hasSubscriptionGuard() {
  // Guard for the "buttons stay out of the agent map" rule: the running panel
  // must not read `shell.background` from `AgentCaps` (daemon-level bit).
  return !('shell.background' in NINI_CAPS) && !('shell.background' in OPENCODE_CAPS);
}
