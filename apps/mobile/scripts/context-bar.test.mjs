#!/usr/bin/env node
/**
 * Session context strip under the composer (project · path | agent | model).
 *
 *   node apps/mobile/scripts/context-bar.test.mjs
 *
 * The user's rule (2026-12-07): the conversation's project mapping, agent and
 * model belong *under the input*, not in the header — too much前置信息 made the
 * top of the screen unreadable. What must hold (mirrors the web console):
 *
 *   1. the chat header no longer renders the project line / agent badge, and
 *      the top bar no longer renders a model button;
 *   2. three chips render; `sessions.path` empty ⇒ the project name alone;
 *   3. picking another project confirms, then sends exactly one
 *      `PATCH /api/sessions/{id}` `{"cwd": root}`; cancel / same project send 0;
 *   4. success replaces the whole row (`project_id` / `path` change together);
 *   5. 403 / 404 / 501 / 422 become readable sentences and the row is untouched;
 *   6. the agent chip only explains — no request;
 *   7. the model chip opens the existing sheet, whose pick PATCHes the session;
 *   8. capability degradation: no `projects.list` ⇒ no project chip;
 *      no `sessions.model` ⇒ model chip read-only; the agent chip is always on;
 *   9. the 390pt row scrolls horizontally and every caption stays one line;
 *  10. the move copy is present in both languages.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-context-bar-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
const CHAT_SRC = 'src/screens/ChatScreen.tsx';
const BAR_SRC = 'src/components/ContextBar.tsx';
const TOP_SRC = 'src/components/ConnectionBar.tsx';

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/sessions/context-bar.ts'),
    path.join(appRoot, 'src/sessions/session-agent.ts'),
    path.join(appRoot, 'src/sessions/projects.ts'),
    path.join(appRoot, 'src/sessions/model.ts'),
    path.join(appRoot, 'src/layout/details.ts'),
    path.join(appRoot, 'src/i18n.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src'),
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const {
  applyMovedSession,
  contextBarChips,
  contextProjectLabel,
  isWritableRoot,
  moveFailureMessage,
  moveSessionOnServer,
  movedSessionRow,
  parseWorkspaceRoots,
  planSessionMove,
  projectMoveTarget,
  runSessionMove,
} = await import(pathToFileURL(path.join(outDir, 'sessions', 'context-bar.js')).href);
const { MODEL_CAPABILITY, planModelSwitch } = await import(
  pathToFileURL(path.join(outDir, 'sessions', 'model.js')).href
);
const {
  AGENT_NOT_AVAILABLE,
  AGENT_SWITCH_UNSUPPORTED,
  switchAgentFailure,
  switchAgentOptions,
  switchSessionAgentOnServer,
} = await import(pathToFileURL(path.join(outDir, 'sessions', 'session-agent.js')).href);
const { parseAgents } = await import(
  pathToFileURL(path.join(outDir, 'agents', 'agents.js')).href
);
const { setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

/* --------------------------------------------------------------- fixtures */

const PROJECTS = [
  {
    id: 'p1',
    path: '/Users/me/alpha',
    name: 'alpha',
    remote: null,
    lastUsed: null,
    sessionCount: 3,
  },
  {
    id: 'p2',
    path: '/Users/me/beta',
    name: 'beta',
    remote: null,
    lastUsed: null,
    sessionCount: 1,
  },
];

const CAPS = ['projects.list', 'sessions.model'];

const CATALOGUE = parseAgents({
  items: [
    { id: 'nini', name: 'Nini', transport: 'core', builtin: true, default: true, running: true },
    { id: 'plan', name: 'Plan', transport: 'stdio', running: true },
    { id: 'claude', name: 'Claude', transport: 'stdio', running: true },
    { id: 'opencode', name: 'OpenCode', transport: 'stdio', running: true },
  ],
  default: 'nini',
});

function session(extra = {}) {
  return {
    id: 'ses_1',
    title: 'demo',
    cwd: '/Users/me/alpha',
    model: 'mainland/deepseek-flash',
    status: 'idle',
    project_id: 'p1',
    path: 'pkg/app.ts',
    ...extra,
  };
}

function apiError(status, code) {
  const error = new Error(`${status} ${code}`);
  error.status = status;
  error.code = code;
  return error;
}

function fakeClient(rows = {}) {
  const calls = [];
  return {
    calls,
    transport: {
      async request(method, requestPath, body) {
        calls.push({ method, path: requestPath, body });
        const key = `${method} ${requestPath}`;
        if (rows[key] instanceof Error) throw rows[key];
        return rows[key] ?? { session: session() };
      },
    },
  };
}

/* ------------------------------------- 1. the three items left the header */

test('header: no project row / agent badge; top bar: no model button', () => {
  const chat = source(CHAT_SRC);
  assert.doesNotMatch(chat, /testID="session-project-label"/);
  assert.doesNotMatch(chat, /testID="agent-badge"/);
  assert.doesNotMatch(source(TOP_SRC), /testID="model-chip"/);
  // The strip is part of the composer band, below the input (after the
  // composer's measured view), never inside the transcript list.
  assert.match(chat, /<ContextBar/);
  assert.ok(chat.indexOf('<ContextBar') > chat.indexOf('onComposerLayout'));
});

/* -------------------------------------- 2. three chips, project · path rules */

test('three chips render; empty path shows the project name alone', () => {
  const chips = contextBarChips({
    capabilities: CAPS,
    session: session(),
    projects: PROJECTS,
    agentLabel: 'plan',
  });
  assert.deepEqual(
    chips.map((chip) => chip.kind),
    ['project', 'agent', 'model'],
  );
  assert.equal(chips[0].label, 'alpha · pkg/app.ts');
  assert.equal(chips[1].label, 'plan');
  assert.equal(chips[2].label, 'deepseek-flash');

  const root = session({ path: '' });
  assert.equal(contextProjectLabel({ session: root, projects: PROJECTS }), 'alpha');
  assert.equal(
    contextBarChips({
      capabilities: CAPS,
      session: root,
      projects: PROJECTS,
      agentLabel: 'plan',
    })[0].label,
    'alpha',
  );
});

/* --------------------------- 3. one PATCH after confirmation, zero on cancel */

test('picking another project sends exactly one PATCH {cwd}; same/cancel send none', async () => {
  const target = projectMoveTarget({
    projects: PROJECTS,
    pickedId: 'p2',
    currentProjectId: 'p1',
  });
  assert.equal(target?.id, 'p2');
  assert.deepEqual(planSessionMove('ses_1', target), {
    method: 'PATCH',
    path: '/api/sessions/ses_1',
    body: { cwd: '/Users/me/beta' },
  });
  // Cancel / 全部项目 / the current project are no-ops: no confirm, no request.
  assert.equal(
    projectMoveTarget({ projects: PROJECTS, pickedId: null, currentProjectId: 'p1' }),
    null,
  );
  assert.equal(
    projectMoveTarget({ projects: PROJECTS, pickedId: 'p1', currentProjectId: 'p1' }),
    null,
  );

  const client = fakeClient({
    'PATCH /api/sessions/ses_1': {
      session: session({ project_id: 'p2', path: '', cwd: '/Users/me/beta' }),
    },
  });
  const outcome = await moveSessionOnServer(client, 'ses_1', target);
  assert.equal(outcome.ok, true);
  assert.equal(client.calls.length, 1);
  assert.deepEqual(client.calls[0], {
    method: 'PATCH',
    path: '/api/sessions/ses_1',
    body: { cwd: '/Users/me/beta' },
  });

  // The native Alert has a cancel button with no handler; only 移动 dispatches.
  const chat = source(CHAT_SRC);
  assert.match(chat, /style: 'cancel'/);
  assert.match(chat, /t\('mobile\.context\.move\.confirm'\)/);
});

/* ------------------------------------- 4. success replaces the whole row */

test('success replaces the row: project_id and path both follow', () => {
  const before = session();
  const answer = {
    session: {
      ...before,
      project_id: 'p2',
      path: '',
      cwd: '/Users/me/beta',
      // A field the cached row did not have: the dump is authoritative.
      last_turn: { reason: 'completed' },
    },
  };
  assert.equal(movedSessionRow(answer)?.id, 'ses_1');
  const after = applyMovedSession(before, answer);
  assert.equal(after.id, 'ses_1');
  assert.equal(after.title, 'demo');
  assert.equal(after.project_id, 'p2');
  assert.equal(after.path, '');
  assert.equal(after.cwd, '/Users/me/beta');
  assert.deepEqual(after.last_turn, { reason: 'completed' });
});

/* ------------------------------------ 5. refusals: readable, row untouched */

test('403 / 404 / 501 / 422 are readable; a failed move returns no row', async () => {
  setLang('zh');
  assert.match(moveFailureMessage(apiError(403, 'root_not_allowed')), /允许/);
  assert.match(moveFailureMessage(apiError(404, 'not_found')), /不存在/);
  assert.match(moveFailureMessage(apiError(501, 'cwd_unsupported')), /升级/);
  assert.match(moveFailureMessage(apiError(422, 'unprocessable')), /不可用/);

  const client = fakeClient({
    'PATCH /api/sessions/ses_1': apiError(403, 'root_not_allowed'),
  });
  const outcome = await moveSessionOnServer(client, 'ses_1', PROJECTS[1]);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.row, undefined);
  assert.match(outcome.error, /允许/);
  // Nothing to replace ⇒ the cached row stays exactly as it was.
  assert.equal(applyMovedSession(session(), outcome.row), null);
});

/* ---------------------- 6. T1091: agent chip switches (501/422 separated) */

test('T1091: agent switch classifies 501/422 and the sheet offers one-click picks', async () => {
  const chips = contextBarChips({
    capabilities: [],
    session: session({ agent: 'plan' }),
    projects: PROJECTS,
    agentLabel: 'plan',
  });
  const agent = chips.find((chip) => chip.kind === 'agent');
  assert.ok(agent, 'the agent chip is always rendered');
  assert.equal(agent.label, 'plan');

  setLang('zh');
  // The selectable rows come from /api/agents (built-in first) without the
  // current agent, so the menu is a switch rather than a "re-pick the same".
  const choices = switchAgentOptions(CATALOGUE, 'plan');
  assert.deepEqual(
    choices.map((choice) => choice.id),
    ['nini', 'claude', 'opencode'],
  );
  assert.equal(choices[0].label, t('mobile.context.agent.primary'));
  assert.equal(choices[0].core, true);
  assert.equal(choices[1].label, 'Claude');
  assert.equal(switchAgentOptions(null, 'plan').length, 1, 'no catalogue still offers built-in');

  // One PATCH {agent}; a blank id never reaches the wire.
  const client = fakeClient({
    'PATCH /api/sessions/ses_1': { session: session({ agent: 'claude', engine: 'claude' }) },
  });
  const row = await switchSessionAgentOnServer(client, 'ses_1', 'claude');
  assert.equal(client.calls.length, 1);
  assert.deepEqual(client.calls[0], {
    method: 'PATCH',
    path: '/api/sessions/ses_1',
    body: { agent: 'claude' },
  });
  assert.equal(row.agent, 'claude');
  assert.equal(await switchSessionAgentOnServer(client, 'ses_1', '   '), null);
  assert.equal(client.calls.length, 1, 'blank id sends nothing');

  // 501: no rebind hook — one sentence, no options, no retry action.
  const unsupported = switchAgentFailure(apiError(501, AGENT_SWITCH_UNSUPPORTED), {
    catalogue: CATALOGUE,
    targetId: 'claude',
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.kind, 'unsupported');
  assert.match(unsupported.message, /不支持切换 agent/);
  assert.equal(unsupported.options, undefined);
  assert.equal(
    switchAgentFailure({ status: 501 }, { catalogue: CATALOGUE, targetId: 'claude' }).kind,
    'unsupported',
    'a bare 501 is the same unsupported state',
  );
  setLang('en');
  assert.match(
    switchAgentFailure(apiError(501, AGENT_SWITCH_UNSUPPORTED), {
      catalogue: CATALOGUE,
      targetId: 'claude',
    }).message,
    /cannot switch agents/,
  );
  setLang('zh');

  // 422 agent_not_available: the failed agent is excluded; the rest are one-click.
  const notAvailable = switchAgentFailure(apiError(422, AGENT_NOT_AVAILABLE), {
    catalogue: CATALOGUE,
    targetId: 'opencode',
  });
  assert.equal(notAvailable.kind, 'not_available');
  assert.match(notAvailable.message, /不可用/);
  assert.deepEqual(
    notAvailable.options.map((option) => option.id),
    ['nini', 'plan', 'claude'],
  );

  // Any other failure keeps the server's own sentence.
  const failed = switchAgentFailure(Object.assign(new Error('boom'), { status: 500 }), {
    catalogue: CATALOGUE,
    targetId: 'claude',
  });
  assert.equal(failed.kind, 'failed');
  assert.match(failed.message, /boom/);

  // The component has no client at all; the screen owns the request and the
  // sheet separates 501 (no controls) from 422 (options only).
  const bar = source(BAR_SRC);
  assert.match(bar, /onAgentPress/);
  assert.doesNotMatch(bar, /transport\.request/);
  assert.doesNotMatch(bar, /from '\.\.\/store/);
  const chat = source(CHAT_SRC);
  assert.match(chat, /<AgentSwitchSheet/);
  assert.match(chat, /onAgentPress=\{openAgentSwitch\}/);
  assert.match(chat, /switchSessionAgent\(session\.id/);
  const sheet = source('src/components/AgentSwitchSheet.tsx');
  assert.match(sheet, /testID="agent-switch-menu"/);
  assert.match(sheet, /testID="agent-switch-options"/);
  assert.match(sheet, /agent-switch-option-\$\{choice\.id\}/);
  assert.match(sheet, /agent-switch-\$\{outcome\.kind\}/);
  assert.match(sheet, /outcome\.kind === 'not_available'/);
  assert.match(sheet, /testID="agent-switch-available"/);
  assert.match(sheet, /agent-switch-pick-\$\{option\.id\}/);
  assert.match(sheet, /!outcome \|\| outcome\.kind === 'failed'/);
  assert.doesNotMatch(sheet, /重试|retry/i, '501 has no retry control');
  const storeSource = source('src/store/StoreProvider.tsx');
  assert.match(storeSource, /switchSessionAgentOnServer\(http, sessionId, clean\)/);
  assert.match(storeSource, /switchAgentFailure\(error, \{ catalogue/);
  assert.match(
    storeSource,
    /dispatch\(\{ type: 'session', session: \{ \.\.\.current, \.\.\.row \} as Session \}\)/,
  );

  // Copy exists in both languages (same sentences as the web console).
  setLang('zh');
  assert.equal(t('mobile.context.agent.switchTitle'), '切换 agent');
  assert.equal(t('mobile.context.agent.switched', { agent: 'Claude' }), '已切换到 Claude');
  assert.equal(t('mobile.context.agent.switching'), '正在切换…');
  assert.match(t('mobile.context.agent.unsupported.title'), /不支持切换 agent/);
  assert.match(t('mobile.context.agent.notAvailable.title'), /不可用/);
  assert.match(t('mobile.context.agent.failed', { message: 'boom' }), /切换 agent 失败：boom/);
  setLang('en');
  assert.equal(t('mobile.context.agent.switchTitle'), 'Switch agent');
  assert.match(t('mobile.context.agent.switching'), /Switching/);
  assert.match(t('mobile.context.agent.failed', { message: 'boom' }), /Could not switch agent: boom/);
  setLang('zh');
});

/* ----------------------------------- 7. model chip → sheet → session PATCH */

test('model chip opens the sheet; its pick is PATCH sessions.model', () => {
  const plan = planModelSwitch({
    ref: 'mainland/deepseek-flash',
    sessionId: 'ses_1',
    capabilities: [MODEL_CAPABILITY],
  });
  assert.deepEqual(plan, {
    scope: 'session',
    method: 'PATCH',
    path: '/api/sessions/ses_1',
    body: { model: 'mainland/deepseek-flash' },
  });

  const chips = contextBarChips({
    capabilities: CAPS,
    session: session(),
    projects: PROJECTS,
    agentLabel: 'plan',
  });
  assert.equal(chips.find((chip) => chip.kind === 'model').interactive, true);

  const chat = source(CHAT_SRC);
  assert.match(chat, /onOpenModel=\{onOpenModel\}/);
  assert.match(source('App.tsx'), /onSelect=\{\(ref\) => selectModel\(ref, activeSessionId\)\}/);
});

/* --------------------------------------- 8. capability degradation matrix */

test('capability degradation: project hidden, model read-only, agent always (non-echo)', () => {
  const none = contextBarChips({
    capabilities: [],
    session: session(),
    projects: PROJECTS,
    agentLabel: '',
  });
  assert.deepEqual(
    none.map((chip) => chip.kind),
    ['agent', 'model'],
  );
  // T818: an unnamed built-in-engine session reads as 「Nini 主引擎」, not the
  // generic “agent” fallback (the picker's first row is the same label).
  assert.equal(none[0].label, t('mobile.context.agent.primary'));
  assert.equal(none.find((chip) => chip.kind === 'model').interactive, false);

  const projectsOnly = contextBarChips({
    capabilities: ['projects.list'],
    session: session(),
    projects: PROJECTS,
    agentLabel: 'plan',
  });
  assert.ok(projectsOnly.some((chip) => chip.kind === 'project'));
  assert.equal(projectsOnly.find((chip) => chip.kind === 'model').interactive, false);

  const modelOnly = contextBarChips({
    capabilities: ['sessions.model'],
    session: session(),
    projects: PROJECTS,
    agentLabel: 'plan',
  });
  assert.equal(
    modelOnly.some((chip) => chip.kind === 'project'),
    false,
  );
  assert.equal(modelOnly.find((chip) => chip.kind === 'model').interactive, true);
});

/* ------------------------------------- 9. 390pt: horizontal, one line each */

test('390pt row scrolls horizontally; every caption is one truncating line', () => {
  const bar = source(BAR_SRC);
  assert.match(bar, /<ScrollView[\s\S]*?horizontal/);
  assert.match(bar, /numberOfLines=\{1\}/);
  assert.match(bar, /maxWidth: 190/); // project
  assert.match(bar, /maxWidth: 120/); // agent
  assert.match(bar, /maxWidth: 150/); // model + default chip
  // No wrap / no multi-line width math on the strip.
  assert.doesNotMatch(bar, /flexWrap:\s*'wrap'/);
});

/* ------------------------------------------ 10. the move copy (both langs) */

test('move copy: exact question in zh and en', () => {
  setLang('zh');
  assert.equal(t('mobile.context.agent.title'), 'agent 已绑定');
  assert.equal(t('mobile.context.agent.body'), 'agent 在创建会话时确定，如需换 agent 请新建会话');
  assert.equal(
    t('mobile.context.move.message', { project: 'beta' }),
    '把这条会话移动到「beta」？后续回合将从该目录运行。',
  );
  assert.equal(t('mobile.context.move.confirm'), '移动');

  setLang('en');
  assert.equal(t('mobile.context.agent.title'), 'Agent is fixed');
  assert.equal(
    t('mobile.context.move.message', { project: 'beta' }),
    'Move this session to “beta”? Later turns will run from that directory.',
  );
  assert.equal(t('mobile.context.move.confirm'), 'Move');
  setLang('zh');
});

/* ------------------------------ 11. moving into a not-yet-registered root */

const WORKSPACE_CAPS = ['projects.list', 'workspaces', 'sessions.model'];

test('11. 已登记根直接 PATCH；未登记根先 POST /api/workspaces 再 PATCH', async () => {
  setLang('zh');
  // Parse + containment: workspace ∪ registered roots, not the project list.
  const parsed = parseWorkspaceRoots({
    workspace: '/w/ws',
    roots: [{ path: '/w/registered' }],
  });
  assert.deepEqual(parsed, { workspace: '/w/ws', roots: ['/w/registered'] });
  assert.equal(isWritableRoot(parsed, '/w/registered'), true);
  assert.equal(isWritableRoot(parsed, '/w/registered/pkg'), true);
  assert.equal(isWritableRoot(parsed, '/w/backfilled'), false);

  // (a) In a registered root: one PATCH, no registration, no roots read.
  const writes = [];
  let registered = false;
  const direct = await runSessionMove({
    sessionId: 'ses_1',
    session: session(),
    project: PROJECTS[1], // '/Users/me/beta'
    capabilities: WORKSPACE_CAPS,
    roots: { workspace: '/w/ws', roots: ['/Users/me'] },
    confirm: async () => true,
    move: async (id, cwd) => {
      writes.push(['PATCH', id, cwd]);
      return { ok: true, row: session({ project_id: 'p2', path: '', cwd }) };
    },
    register: async (p, name) => {
      registered = true;
      writes.push(['POST', p, name]);
      return { ok: true };
    },
  });
  assert.equal(direct.status, 'moved');
  assert.deepEqual(writes, [['PATCH', 'ses_1', '/Users/me/beta']]);
  assert.equal(registered, false, '已登记根不登记');

  // (b) Not in any root: confirm says so, then POST precedes the PATCH.
  writes.length = 0;
  registered = false;
  const asked = [];
  const moved = await runSessionMove({
    sessionId: 'ses_1',
    session: session(),
    project: PROJECTS[1],
    capabilities: WORKSPACE_CAPS,
    roots: { workspace: '/w/ws', roots: [] },
    confirm: async (message) => {
      asked.push(message);
      return true;
    },
    move: async (id, cwd) => {
      writes.push(['PATCH', id, cwd]);
      return { ok: true, row: session({ project_id: 'p2', path: '', cwd }) };
    },
    register: async (p, name) => {
      registered = true;
      writes.push(['POST', p, name]);
      return { ok: true };
    },
  });
  assert.equal(moved.status, 'moved');
  assert.match(asked[0], /还不是可写项目根/);
  assert.deepEqual(writes, [
    ['POST', '/Users/me/beta', 'beta'],
    ['PATCH', 'ses_1', '/Users/me/beta'],
  ]);
  assert.equal(registered, true);
});

test('12. relay 连接（通道已配对）→ 与直连一样先登记再重试', async () => {
  setLang('zh');
  let posted = false;
  const writes = [];
  const outcome = await runSessionMove({
    sessionId: 'ses_1',
    session: session(),
    project: PROJECTS[1],
    capabilities: WORKSPACE_CAPS,
    roots: { workspace: '/w/ws', roots: [] },
    confirm: async () => true,
    move: async (id, cwd) => {
      writes.push(['PATCH', id, cwd]);
      return { ok: true, row: session({ project_id: 'p2', path: '', cwd }) };
    },
    register: async (p, name) => {
      posted = true;
      writes.push(['POST', p, name]);
      return { ok: true };
    },
  });
  assert.equal(outcome.status, 'moved');
  assert.equal(posted, true, '配对的 relay 通道可以登记');
  assert.deepEqual(writes, [
    ['POST', '/Users/me/beta', 'beta'],
    ['PATCH', 'ses_1', '/Users/me/beta'],
  ]);
});

test('12b. 老 daemon（无 workspaces 位）→ 不登记，保持原 rootNotAllowed 文案', async () => {
  setLang('zh');
  let posted = false;
  const outcome = await runSessionMove({
    sessionId: 'ses_1',
    session: session(),
    project: PROJECTS[1],
    capabilities: ['projects.list'],
    roots: { workspace: '/w/ws', roots: [] },
    confirm: async () => true,
    move: async () => ({
      ok: false,
      code: 'root_not_allowed',
      error: moveFailureMessage(apiError(403, 'root_not_allowed')),
    }),
    register: async () => {
      posted = true;
      return { ok: true };
    },
  });
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.message, /允许/, '保留原 403 文案');
  assert.equal(posted, false, '无能力位不登记');
});
