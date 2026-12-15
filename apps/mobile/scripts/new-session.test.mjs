#!/usr/bin/env node
/**
 * T818 — new-session UI: agent · model (three states) · project · create gate.
 *
 *   node apps/mobile/scripts/new-session.test.mjs
 *
 * The user's rules (2026-12-13), pinned without a renderer:
 *
 *   1. the agent selector's first row is always 「Nini 主引擎」; an old daemon
 *      (no `/api/agents`, no `engine` on the row) synthesizes that row;
 *   2. the built-in engine keeps the `ModelSheet`; any other agent's model is
 *      read-only copy and the sheet never renders; `echo` has no model at all;
 *   3. without `projects.select` the project selector is not rendered and no
 *      session row shows a project marker (not even its `cwd`);
 *   4. `engine="echo"` sessions show no agent / model / project, and the copy
 *      never prints the reserved name;
 *   5. the new-session entry is gated on `sessions.create` (never
 *      `sessions.list`): a deny shows the reason and sends **no** POST;
 *   6. every new key exists in both languages.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-new-session-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/sessions/new-session.ts'),
    path.join(appRoot, 'src/sessions/engine.ts'),
    path.join(appRoot, 'src/sessions/policy.ts'),
    path.join(appRoot, 'src/sessions/context-bar.ts'),
    path.join(appRoot, 'src/sessions/projects.ts'),
    path.join(appRoot, 'src/sessions/model.ts'),
    path.join(appRoot, 'src/sessions/add-project.ts'),
    path.join(appRoot, 'src/agents/agents.ts'),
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

const { newSessionAgentChoices, newSessionView } = await import(
  pathToFileURL(path.join(outDir, 'sessions', 'new-session.js')).href
);
const {
  isEchoSession,
  isPrimaryEngine,
  modelControl,
  sessionEngine,
  sessionModelControl,
  sessionRowMeta,
  sessionShowsProject,
} = await import(pathToFileURL(path.join(outDir, 'sessions', 'engine.js')).href);
const { canCreateSession, canSelectProject, effectiveSourceNote, canUseAgentFilter } = await import(
  pathToFileURL(path.join(outDir, 'sessions', 'policy.js')).href
);
const { contextBarChips } = await import(
  pathToFileURL(path.join(outDir, 'sessions', 'context-bar.js')).href
);
const { parseAgents } = await import(pathToFileURL(path.join(outDir, 'agents', 'agents.js')).href);
const { MESSAGES, setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

/* --------------------------------------------------------------- fixtures */

const PRIMARY = {
  id: 'nini',
  name: 'Nini',
  transport: 'core',
  builtin: true,
  default: true,
  running: true,
  capabilities: [],
  caps: {},
  error: null,
};

const OTHER = {
  id: 'opencode',
  name: 'OpenCode',
  transport: 'stdio',
  builtin: false,
  default: false,
  running: true,
  capabilities: [],
  caps: {},
  error: null,
};

const CATALOGUE = { items: [OTHER, PRIMARY], default: 'nini' };

const SESSION = {
  id: 'ses_1',
  title: 'demo',
  agent: null,
  engine: 'nini',
  model: 'mainland/deepseek-flash',
  cwd: '/Users/me/nini',
  project_id: 'p1',
  path: 'apps/mobile',
  status: 'idle',
};

function view(overrides = {}) {
  return newSessionView({
    catalogue: CATALOGUE,
    selectedAgent: null,
    capabilities: ['sessions.list', 'sessions.read', 'projects.list', 'sessions.model'],
    transport: 'direct',
    connected: true,
    projects: [
      {
        id: 'p1',
        path: '/Users/me/alpha',
        name: 'alpha',
        remote: null,
        lastUsed: null,
        sessionCount: 2,
      },
    ],
    selectedProjectId: null,
    model: 'mainland/deepseek-flash',
    ...overrides,
  });
}

/* --------------------------------------------- 1. agent list, Nini first */

test('1. agent selector: Nini 主引擎 first, echo never a row', () => {
  const rows = newSessionAgentChoices(CATALOGUE);
  assert.deepEqual(
    rows.map((row) => row.id),
    ['nini', 'opencode'],
  );
  assert.equal(rows[0].primary, true);
  assert.equal(rows[0].label, 'Nini 主引擎');
  assert.equal(rows[1].primary, false);

  // Even if a broken catalogue leaks the reserved id, it is dropped.
  const leaked = newSessionAgentChoices({
    items: [PRIMARY, { ...OTHER, id: 'echo', name: 'echo' }],
    default: 'nini',
  });
  assert.deepEqual(
    leaked.map((row) => row.id),
    ['nini'],
  );
});

/* ------------------------- 2. model three states (Nini / other / echo) */

test('2. Nini keeps the picker; another agent is read-only; echo has none', () => {
  assert.equal(modelControl({ engine: 'nini', primary: true, canSwitch: true }).mode, 'picker');
  const other = modelControl({ engine: 'opencode', primary: false, canSwitch: true });
  assert.equal(other.mode, 'readonly');
  assert.equal(other.reasonKey, 'mobile.context.model.agentManaged');
  const echo = modelControl({ engine: 'echo', primary: false, canSwitch: true });
  assert.equal(echo.mode, 'hidden');
  assert.equal(echo.reasonKey, null);

  // The creation view reflects the pick: selecting OpenCode shows the
  // read-only sentence, and the sheet's source only offers the model button in
  // the `picker` branch (so the ModelSheet cannot be presented).
  const pickedOther = view({ selectedAgent: 'opencode' });
  assert.equal(pickedOther.primarySelected, false);
  assert.equal(pickedOther.model.mode, 'readonly');
  assert.match(pickedOther.model.note, /自己管理/);

  const sheet = source('src/components/NewSessionSheet.tsx');
  const pickerBlock = sheet.indexOf("view.model.mode === 'picker'");
  const openModel = sheet.indexOf('onPress={onOpenModel}');
  assert.ok(pickerBlock > -1, 'the picker branch exists');
  assert.ok(openModel > pickerBlock, 'onOpenModel is wired only inside the picker branch');
  assert.equal(
    sheet.match(/onOpenModel/g).length,
    3,
    'one prop type + destructure + one call site',
  );
  assert.match(sheet, /new-session-model-readonly/);
});

/* ------------------------- 3. old daemon: synthesized Nini + model usable */

test('3. old daemon (no engine / 404 catalogue) synthesizes Nini, model picker usable', () => {
  // Session side: agent null + a real model ⇒ the built-in engine.
  assert.equal(sessionEngine({ agent: null, model: 'x/y', engine: undefined }), 'nini');
  assert.equal(sessionEngine({ agent: null, model: null }), null);
  assert.equal(isPrimaryEngine(null), true);
  assert.equal(sessionModelControl({ agent: null, model: 'x/y' }).mode, 'picker');
  // An old row that names an agent follows the agent.
  assert.equal(sessionEngine({ agent: 'opencode', model: 'x/y' }), 'opencode');

  // Creation side: no catalogue at all → the synthesized row, still primary.
  const oldDaemon = view({ catalogue: null, selectedAgent: null });
  assert.deepEqual(
    oldDaemon.agents.map((row) => row.id),
    ['nini'],
  );
  assert.equal(oldDaemon.agents[0].synthesized, true);
  assert.equal(oldDaemon.model.mode, 'picker');
});

/* ------------------- 4. no projects.select: no picker, no project mark */

test('4. without projects.select the project block and every project mark vanish', () => {
  // Direct host: projects.select is implied (the host bypasses §43).
  assert.equal(canSelectProject(['projects.list'], 'direct'), true);
  // Relayed guest on a §43 daemon: default deny.
  const guestCaps = ['guest.policy', 'sessions.list', 'projects.list'];
  assert.equal(canSelectProject(guestCaps, 'relay'), false);
  assert.ok(view({ capabilities: guestCaps, transport: 'relay' }).projects.visible === false);
  assert.deepEqual(view({ capabilities: guestCaps, transport: 'relay' }).projects.rows, []);

  // The chat's context strip: no project chip.
  const chips = contextBarChips({
    capabilities: guestCaps,
    transport: 'relay',
    session: SESSION,
    projects: [],
  });
  assert.equal(
    chips.some((chip) => chip.kind === 'project'),
    false,
  );

  // The row's meta line: no `cwd` (a path *is* a project marker) — the model
  // stands in, or a dash when there is none.
  assert.equal(sessionRowMeta(SESSION, false), 'mainland/deepseek-flash');
  assert.equal(sessionRowMeta(SESSION, true), '/Users/me/nini');
  assert.equal(sessionRowMeta({ ...SESSION, model: null }, false), '');
  const row = source('src/components/SessionRow.tsx');
  assert.match(row, /sessionRowMeta\(session, projectVisible\)/);
  assert.doesNotMatch(row, /session\.cwd \|\| session\.model/);

  // And the sheet never sends a project: the store strips it.
  const store = source('src/store/StoreProvider.tsx');
  assert.match(store, /canSelectProjectNow\(capabilities, transport, effective\)/);
  // Both list layouts gate the picker/chip on the effective bit, the list
  // forwards the row flag, and the chat refuses to mount its project sheet.
  for (const screen of ['src/screens/SessionsScreen.tsx', 'src/components/SessionsSidebar.tsx']) {
    assert.match(source(screen), /projectFilterVisible \? \(/, `${screen} gates the project chip`);
  }
  assert.match(source('src/components/SessionList.tsx'), /projectVisible=\{projectVisible\}/);
  assert.match(
    source('src/screens/ChatScreen.tsx'),
    /sessionShowsProject\(session, capabilities, transport, effective\)/,
  );
});

/* ------------------------------- 5. echo session: nothing, and no name */

test('5. an echo session shows no agent / model / project and never the word', () => {
  const echo = {
    id: 'ses_e',
    title: 'shared',
    engine: 'echo',
    agent: null,
    model: null,
    project_id: null,
    cwd: null,
  };
  assert.equal(isEchoSession(echo), true);
  assert.equal(isEchoSession({ engine: 'nini', agent: null, model: 'x' }), false);
  assert.equal(sessionShowsProject(echo, ['projects.list', 'projects.select'], 'direct'), false);

  const chips = contextBarChips({
    capabilities: ['projects.list', 'projects.select', 'sessions.model'],
    transport: 'direct',
    session: echo,
    projects: [],
    agentLabel: 'echo',
  });
  assert.deepEqual(chips, []);
  // No copy anywhere may print the reserved engine name for this session.
  for (const chip of chips) {
    assert.doesNotMatch(chip.label, /echo/i);
    assert.doesNotMatch(chip.aria, /echo/i);
  }
  assert.equal(sessionRowMeta(echo, true), '');
});

/* -------------- 6. create gate: sessions.create, no POST on deny */

test('6. sessions.create gates the entry; deny explains and sends nothing', () => {
  // Host / old daemon: allowed. Guest on a §43 daemon: denied by default.
  assert.equal(canCreateSession(['sessions.list'], 'direct'), true);
  assert.equal(canCreateSession(['sessions.list'], 'relay'), true, 'old daemon has no §43');
  const guestCaps = ['guest.policy', 'sessions.list', 'projects.list'];
  assert.equal(canCreateSession(guestCaps, 'relay'), false);
  // A daemon that explicitly advertises the bit wins.
  assert.equal(canCreateSession([...guestCaps, 'sessions.create'], 'relay'), true);

  const blocked = view({ capabilities: guestCaps, transport: 'relay' });
  assert.equal(blocked.create.enabled, false);
  assert.match(blocked.create.note, /访客默认不能新建会话/);

  // The component cannot fire the create: the button is disabled, and the one
  // onCreate call sits on it. The store checks again before any request.
  const sheet = source('src/components/NewSessionSheet.tsx');
  assert.match(sheet, /disabled=\{!canCreate\}/);
  assert.match(sheet, /const canCreate = view\.create\.enabled && !creating/);
  const store = source('src/store/StoreProvider.tsx');
  const guard = store.indexOf('canCreateSessionNow(capabilities, transport, effective)');
  const request = store.indexOf('createSessionForProject({');
  assert.ok(guard > -1 && request > guard, 'the store checks sessions.create before POSTing');
  assert.doesNotMatch(sheet, /transport\.request|createSession\(/);

  // Offline is its own readable reason, not the guest sentence.
  assert.match(view({ connected: false }).create.note, /连接/);
});

/* --------------------------------------------- 7. copy: both languages */

test('7. every new T818 key exists in zh and en', () => {
  const keys = Object.keys(MESSAGES).filter(
    (key) => key.startsWith('mobile.newSession.') || key.startsWith('mobile.context.model.'),
  );
  assert.ok(keys.includes('mobile.newSession.createBlocked'));
  for (const key of keys) {
    assert.ok(MESSAGES[key].zh?.trim(), `${key} missing zh`);
    assert.ok(MESSAGES[key].en?.trim(), `${key} missing en`);
  }
  setLang('zh');
  assert.equal(t('mobile.newSession.primary'), 'Nini 主引擎');
  assert.equal(t('mobile.context.model.agentManaged'), '模型由该 agent 自己管理，不能在这里更改');
  setLang('en');
  assert.equal(t('mobile.newSession.primary'), 'Nini primary engine');
  assert.equal(
    t('mobile.context.model.agentManaged'),
    'This agent manages its own model; it cannot be changed here',
  );
  setLang('zh');
});

/* ----------------------------------- 8. catalogue parsing keeps builtin */

test('8. the built-in row is recognised by transport OR builtin', () => {
  const parsed = parseAgents({ items: [{ id: 'nini', name: 'Nini', transport: 'core' }] });
  assert.equal(parsed.items[0].builtin, false);
  const flagged = parseAgents({ items: [{ id: 'nini', name: 'Nini', builtin: true }] });
  assert.equal(flagged.items[0].builtin, true);
});


/* ---------------- 9. T842: /api/info.effective is the first answer */

const EFF_GRANT = {
  capabilities: ['sessions.list', 'info.read', 'projects.list', 'sessions.create', 'projects.select'],
  source: 'code',
};
const EFF_DENY = {
  capabilities: ['sessions.list', 'projects.list'],
  source: 'default',
};

test('9. effective with sessions.create / projects.select grants even when capabilities lacks the bit', () => {
  // T834 §48.1: the effective snapshot is the caller's own allow-only bit list.
  // `capabilities` is the daemon feature list and never carries sessions.create.
  assert.equal(canCreateSession(['sessions.list'], 'relay', EFF_GRANT), true);
  assert.equal(canCreateSession(['sessions.list'], 'direct', EFF_GRANT), true);
  assert.equal(canSelectProject(['projects.list'], 'relay', EFF_GRANT), true);
  assert.equal(sessionShowsProject(SESSION, ['projects.list'], 'relay', EFF_GRANT), true);

  const granted = view({
    capabilities: ['sessions.list', 'projects.list'],
    transport: 'relay',
    effective: EFF_GRANT,
  });
  assert.equal(granted.create.enabled, true);
  assert.equal(granted.create.note, null);
  assert.equal(granted.projects.visible, true);
});

test('10. effective without the bit denies even where the legacy chain allowed (direct is not host by default)', () => {
  // direct used to short-circuit to "host" — with effective present it must not.
  assert.equal(canCreateSession(['files', 'pty', 'projects.list'], 'direct', EFF_DENY), false);
  assert.equal(canCreateSession(['sessions.list', 'info.read'], 'relay', EFF_DENY), false);
  assert.equal(canSelectProject(['projects.list', 'projects.select'], 'direct', EFF_DENY), false);
  assert.equal(sessionShowsProject(SESSION, ['projects.list', 'projects.select'], 'direct', EFF_DENY), false);

  const denied = view({
    capabilities: ['files', 'pty', 'projects.list', 'projects.select'],
    transport: 'direct',
    effective: EFF_DENY,
  });
  assert.equal(denied.create.enabled, false);
  assert.match(denied.create.note, /访客默认不能新建会话/);
  assert.equal(denied.projects.visible, false);
});

test('11. old daemon (no effective) keeps today\'s behaviour byte for byte', () => {
  // The exact legacy table, now pinned so an effective refactor cannot move it.
  assert.equal(canCreateSession(['sessions.list'], 'direct'), true);
  assert.equal(canCreateSession(['sessions.list'], 'relay'), true, 'old daemon has no §43');
  const guestCaps = ['guest.policy', 'sessions.list', 'projects.list'];
  assert.equal(canCreateSession(guestCaps, 'relay'), false);
  assert.equal(canCreateSession([...guestCaps, 'sessions.create'], 'relay'), true);
  assert.equal(canSelectProject(['projects.list'], 'direct'), true);
  assert.equal(canSelectProject(guestCaps, 'relay'), false);
  assert.equal(canSelectProject([...guestCaps, 'projects.select'], 'relay'), true);

  // The view model shape is unchanged: no new keys when there is no effective.
  const legacyRelay = view({ capabilities: guestCaps, transport: 'relay' });
  assert.deepEqual(legacyRelay.create, {
    enabled: false,
    note: '访客默认不能新建会话，请主机在访客权限里开启',
  });
  assert.deepEqual(legacyRelay.projects, { visible: false, rows: [] });
  const legacyDirect = view({ capabilities: ['sessions.list', 'projects.list'], transport: 'direct' });
  assert.deepEqual(legacyDirect.create, { enabled: true, note: null });
  assert.equal(legacyDirect.projects.visible, true);

  // effective: undefined / null is the same as absent (an old daemon).
  assert.deepEqual(
    view({ capabilities: guestCaps, transport: 'relay', effective: undefined }).create,
    legacyRelay.create,
  );
  assert.deepEqual(
    view({ capabilities: guestCaps, transport: 'relay', effective: null }).create,
    legacyRelay.create,
  );
});

test('12. effective.source (host / code / user / default) has readable copy in both languages', () => {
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
    assert.notEqual(en, zh, `${source} copy is translated`);
    setLang('zh');
    assert.equal(effectiveSourceNote({ capabilities: [], source }), zh);
  }
  assert.equal(effectiveSourceNote(undefined), null);
  assert.equal(effectiveSourceNote({ capabilities: [] }), null, 'missing source -> no note');

  // The sheet view carries the note only when the daemon sent effective.
  const withSource = view({ effective: EFF_GRANT });
  assert.equal(withSource.policySource, effectiveSourceNote(EFF_GRANT));
  assert.equal(view({}).policySource, undefined);
  const sheet = source('src/components/NewSessionSheet.tsx');
  assert.match(sheet, /view\.policySource/);
});

/* ---------------- T998 (option B): new-session agent is deliberately not persisted */

test('T998 (B): 新建会话的 agent 是有意不持久化的——冷启动回目录默认，只有列表筛选按机器记忆', () => {
  // Behaviour pinned at the view layer: no remembered pick -> catalogue default;
  // an in-run pick applies; an id no longer in the catalogue falls back.
  assert.equal(view({ selectedAgent: null }).selectedAgent, 'nini');
  assert.equal(view({ selectedAgent: 'opencode' }).selectedAgent, 'opencode');
  assert.equal(view({ selectedAgent: 'removed-agent' }).selectedAgent, 'nini');
  assert.equal(view({ catalogue: null, selectedAgent: 'opencode' }).selectedAgent, 'nini');

  // The store states the decision in so many words next to the state it owns.
  const store = source('src/store/StoreProvider.tsx');
  const stateAt = store.indexOf('const [selectedAgent, setSelectedAgent]');
  assert.ok(stateAt > 0, 'missing selectedAgent state');
  const commentStart = store.lastIndexOf('/**', stateAt);
  const comment = store.slice(commentStart, stateAt);
  assert.match(comment, /T998/);
  assert.match(comment, /有意不持久化/);
  assert.match(comment, /deliberately NOT persisted/i);
  assert.match(comment, /defaultAgentId|目录默认|catalogue default/i);
  // It names the one persisted agent memory as the *list filter*, a different
  // concept (T756 `nini.agent.v1.<server_id>`), so nobody "fixes" this as a gap.
  assert.match(comment, /sessionAgentFilter/);
  assert.match(comment, /nini\.agent\.v1/);
  assert.match(comment, /列表筛选|list filter/i);

  // `selectAgent` is in-memory only: it must not read/write storage.
  const selectAt = store.indexOf('const selectAgent = useCallback(');
  const selectBlock = store.slice(selectAt, store.indexOf('/** Read the model', selectAt));
  assert.match(selectBlock, /if \(id\) setSelectedAgent\(id\);/);
  assert.doesNotMatch(selectBlock, /storage|writeAgentPick|readAgentPick|localStorage/i);
  // `tearDown` clears the in-memory pick on disconnect / machine switch, and
  // `loadAgents` falls back to the catalogue default when the id is gone.
  assert.match(store, /setAgentsError\(undefined\);\s*\n\s*setSelectedAgent\(null\);/);
  assert.match(
    store,
    /setSelectedAgent\(\(current\) =>\s*\n\s*current && catalogue\.items\.some\(\(item\) => item\.id === current\)\s*\n\s*\? current\s*\n\s*: defaultAgentId\(catalogue\),/,
  );
  // No separate new-session agent storage key exists anywhere.
  assert.doesNotMatch(store, /nini\.newSessionAgent|newSessionAgentKey/);
});

/* -------------------------------------------------------------------------- */
/* 13. T1300 — echo-only hides agent filter; no create permission hides `+`    */
/* -------------------------------------------------------------------------- */

test('13. T1300/T1302: 只有 agents.select 才显示 agent 过滤入口（默认访客/agents.use 隐藏）', () => {
  const screen = source('src/screens/SessionsScreen.tsx');
  assert.match(
    screen,
    /const showAgentFilter = canUseAgentFilter\(effective\);/,
    'agent-chip 判定读取 effective',
  );
  assert.match(
    screen,
    /const multi =\s*\n\s*showAgentFilter && isMultiAgent\(capabilities\)/,
    '多 agent 过滤器同时受权限与 daemon 能力门控',
  );
  assert.match(
    screen,
    /agents=\{showAgentFilter \? \(agents\?\.items \?\? \[\]\) : \[\]\}/,
    'ProjectFilterSheet 的 agent 段同样隐藏',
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
  assert.equal(typeof canUseAgentFilter, 'function', 'canUseAgentFilter 必须导出');
  assert.equal(canUseAgentFilter(echoOnly), false);
  assert.equal(canUseAgentFilter(guestDefault), false, '默认访客隐藏 agent 过滤器');
  assert.equal(canUseAgentFilter(withUse), false, 'agents.use 单独不足');
  assert.equal(canUseAgentFilter(withSelect), true);
  assert.equal(canUseAgentFilter(undefined), true, '老 daemon 无 effective 保持原行为');
  assert.equal(canUseAgentFilter(null), true);
  assert.equal(canUseAgentFilter({}), true);
  assert.equal(
    canCreateSession(['sessions.list'], 'relay', guestDefault),
    false,
    '默认访客 sessions.create deny：新建按钮不渲染',
  );
});

test('14. T1300: 无 sessions.create 时 Mobile 新建按钮不渲染（不是仅禁用）', () => {
  const screen = source('src/screens/SessionsScreen.tsx');
  assert.match(
    screen,
    /\{canCreateSession \? \(\s*<Pressable\s+onPress=\{onCreate\}/,
    'SessionsScreen `+ New` 在 !canCreateSession 时不渲染',
  );
  assert.doesNotMatch(screen, /disabled=\{!writable \|\| !canCreateSession\}/);
  // The string still lives in the conditional branch (chat-tools.test pins it).
  assert.ok(screen.includes("t('mobile.sessions.new')"));

  const sidebar = source('src/components/SessionsSidebar.tsx');
  assert.match(
    sidebar,
    /\{canCreateSession \? \(\s*<RailButton[\s\S]{0,160}mobile\.sessions\.new/,
    '折叠 rail 的 `+` 在 !canCreateSession 时不渲染',
  );
  assert.match(
    sidebar,
    /\{canCreateSession \? \(\s*<Pressable[\s\S]{0,500}testID="sidebar-new-session"/,
    '展开态的 sidebar-new-session 在 !canCreateSession 时不渲染',
  );
  assert.doesNotMatch(sidebar, /disabled=\{!writable \|\| !canCreateSession\}/);
  assert.match(
    sidebar,
    /agents=\{showAgentFilter \? \(agents\?\.items \?\? \[\]\) : \[\]\}/,
  );

  const app = source('App.tsx');
  assert.match(app, /canCreateSession,/, 'App 订阅 canCreateSession');
  assert.match(
    app,
    /\.\.\.\(canCreateSession\s*\n\s*\? \[/,
    'palette 的 new 动作仅在可建会话时存在',
  );
  assert.match(
    app,
    /if \(action === 'newSession'\) \{\s*\n(?:\s*\/\/[^\n]*\n)*\s*if \(!canCreateSession\) return;/,
  );

  const store = source('src/store/StoreProvider.tsx');
  assert.match(
    store,
    /agentFilterVisible: agents !== null && canUseAgentFilter\(effective\)/,
    'store 的 visible 标记同样跟随 effective',
  );
  assert.match(
    store,
    /agentId: \(\) =>\s*\n\s*canUseAgentFilter\(effectiveRef\.current\) \? sessionAgentFilterRef\.current : null/,
    'echo-only 请求不带 ?agent=',
  );
  assert.match(store, /const permitted = canUseAgentFilter\(effectiveRef\.current\);/);
  assert.match(store, /const current = permitted \? sessionAgentFilterRef\.current : null;/);
  assert.match(store, /: permitted\s*\n\s*\? coreAgentId\(catalogue\)\s*\n\s*: null;/);
});
