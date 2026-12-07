#!/usr/bin/env node
/**
 * 「添加 Agent」 — presets / custom form / POST / reconnect / DELETE regression.
 *
 *   node apps/web/scripts/agent-add.test.mjs
 *
 * Everything wire-shaped lives in `src/lib/agentAdd.ts`, so the node test can
 * pin the real module (compiled with the workspace `tsc`) without a browser:
 * the parser, the entry gate (capability **and** a 200 preset probe), the
 * command-line splitter, both POST body shapes, the restart→reconnect handoff
 * and the two-step DELETE.
 *
 * The component facts that only matter when rendered (disabled card, how_to_fix,
 * `rel="noopener"`, dialog stays open on `agent_exists`) are asserted against
 * the component source right beside the pure model that drives them.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(webDir, 'src/lib/agentAdd.ts'), path.join(webDir, 'src/lib/i18n.ts')],
  'nini-agent-add-',
);
const add = await build.load('lib/agentAdd.js');
const { MESSAGES, setLang, t } = await build.load('lib/i18n.js');
test.after(() => build.cleanup());
setLang('zh');

const SRC = path.join(webDir, 'src');
const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');
const DIALOG_SRC = read('components/AgentAddDialog.tsx');
const PICKER_SRC = read('components/AgentPicker.tsx');

/** The daemon's documented answer (contract example verbatim). */
const PRESETS = {
  items: [
    {
      id: 'workbuddy',
      name: 'WorkBuddy',
      preset: true,
      available: true,
      detail: '检测到 WorkBuddy.app',
      how_to_fix: null,
      auth: {
        required: true,
        url: 'https://www.workbuddy.cn/login?state=1',
        method: 'internal',
      },
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      preset: true,
      available: true,
      detail: '在 PATH 上',
      how_to_fix: null,
      auth: null,
    },
  ],
};

const catalogue = add.parseAgentPresets(PRESETS);
const workbuddy = catalogue.items[0];

/* 1 ----------------------------------------------------------------------- */

test('GET /api/agents/presets → two cards with the documented field mapping', () => {
  assert.equal(catalogue.items.length, 2);
  assert.deepEqual(
    catalogue.items.map((item) => item.id),
    ['workbuddy', 'opencode'],
  );
  assert.equal(workbuddy.name, 'WorkBuddy');
  assert.equal(workbuddy.detail, '检测到 WorkBuddy.app');
  assert.equal(workbuddy.available, true);
  assert.equal(workbuddy.preset, true);
  assert.equal(workbuddy.howToFix, null);
  assert.equal(workbuddy.auth?.required, true);
  assert.equal(workbuddy.auth?.method, 'internal');
  assert.equal(catalogue.items[1].auth, null);
  // The card view is what the component renders.
  const view = add.agentPresetCardView(workbuddy);
  assert.deepEqual(
    { id: view.id, name: view.name, detail: view.detail, disabled: view.disabled },
    { id: 'workbuddy', name: 'WorkBuddy', detail: '检测到 WorkBuddy.app', disabled: false },
  );
});

/* 2 ----------------------------------------------------------------------- */

test('available:false greys the card out and renders how_to_fix', () => {
  const raw = {
    items: [
      {
        id: 'cursor',
        name: 'Cursor',
        preset: true,
        available: false,
        detail: '未检测到 Cursor.app',
        how_to_fix: 'https://cursor.com/download',
        auth: null,
      },
    ],
  };
  const view = add.agentPresetCardView(add.parseAgentPresets(raw).items[0]);
  assert.equal(view.disabled, true);
  assert.equal(view.howToFix, 'https://cursor.com/download');
  // The card disables its pick button and renders the fix line.
  assert.match(DIALOG_SRC, /disabled=\{view\.disabled\}/);
  assert.match(DIALOG_SRC, /data-testid="agent-preset-howtofix"/);
  assert.match(DIALOG_SRC, /agent-preset-fix/);
  assert.match(DIALOG_SRC, /target="_blank"[\s\S]*?rel="noopener"/);
});

/* 3 ----------------------------------------------------------------------- */

test('auth.required renders a login link with target=_blank rel=noopener', () => {
  const view = add.agentPresetCardView(workbuddy);
  assert.equal(view.authRequired, true);
  assert.equal(view.authUrl, 'https://www.workbuddy.cn/login?state=1');
  assert.match(DIALOG_SRC, /data-testid="agent-preset-auth"/);
  assert.match(DIALOG_SRC, /data-testid="agent-preset-login"/);
  assert.match(DIALOG_SRC, /href=\{view\.authUrl\}/);
  assert.match(DIALOG_SRC, /target="_blank"/);
  assert.match(DIALOG_SRC, /rel="noopener"/);
  // A preset without auth renders no badge.
  assert.equal(add.agentPresetCardView(catalogue.items[1]).authRequired, false);
});

/* 4 ----------------------------------------------------------------------- */

test('presets 404 (null) hides the whole entry even with the capability', async () => {
  // `fetchAgentPresets` turns a 404 into `null` instead of throwing.
  const client404 = {
    transport: {
      request: async () => {
        throw Object.assign(new Error('not found'), { status: 404, code: 'not_found' });
      },
    },
  };
  assert.equal(await add.fetchAgentPresets(client404), null);

  const capabilities = ['agents.multi', 'agents.manage'];
  assert.equal(add.canManageAgents(capabilities), true);
  assert.equal(add.agentAddEntryVisible(capabilities, null), false);
  // The picker renders the footer through that gate (no orphan button).
  assert.match(
    PICKER_SRC,
    /agentAddEntryVisible\(state\.server\?\.capabilities, state\.agentPresets\)/,
  );
  assert.match(PICKER_SRC, /\{canManage && \(/);
});

/* 5 ----------------------------------------------------------------------- */

test('a missing agents.manage bit hides the entry even when presets exist', () => {
  assert.equal(add.agentAddEntryVisible(['agents.multi'], catalogue), false);
  assert.equal(add.agentAddEntryVisible(undefined, catalogue), false);
  assert.equal(add.agentAddEntryVisible('agents.manage', catalogue), false);
  assert.equal(add.agentAddEntryVisible(['agents.multi', 'agents.manage'], catalogue), true);
});

/* 6 ----------------------------------------------------------------------- */

test('custom command splits on spaces and honours quotes', () => {
  assert.deepEqual(add.parseCommandLine('codebuddy --acp'), ['codebuddy', '--acp']);
  assert.deepEqual(add.parseCommandLine('  codebuddy   --acp  '), ['codebuddy', '--acp']);
  assert.deepEqual(add.parseCommandLine('"code buddy" --acp --flag="a b"'), [
    'code buddy',
    '--acp',
    '--flag=a b',
  ]);
  assert.deepEqual(add.parseCommandLine('a\\ b c'), ['a b', 'c']);
  assert.deepEqual(add.parseCommandLine(''), []);
});

/* 7 ----------------------------------------------------------------------- */

test('POST body: preset and custom shapes both match the contract', () => {
  const presetBody = add.buildAgentCreateBody({
    preset: workbuddy,
    id: 'ignored',
    name: 'ignored',
    command: 'ignored',
    cwd: '/Users/me/project',
  });
  assert.deepEqual(presetBody, {
    preset: 'workbuddy',
    id: 'workbuddy',
    name: 'WorkBuddy',
    command: [],
    cwd: '/Users/me/project',
    restart: true,
  });

  const customBody = add.buildAgentCreateBody({
    preset: null,
    id: 'codebuddy',
    name: 'CodeBuddy',
    command: 'codebuddy --acp --flag="a b"',
    cwd: '/abs/path',
  });
  assert.deepEqual(customBody, {
    preset: null,
    id: 'codebuddy',
    name: 'CodeBuddy',
    command: ['codebuddy', '--acp', '--flag=a b'],
    cwd: '/abs/path',
    restart: true,
  });

  // A blank name falls back to the id; the form rejects missing fields first.
  assert.equal(
    add.buildAgentCreateBody({ preset: null, id: 'x', name: '  ', command: 'x', cwd: '/a' }).name,
    'x',
  );
  const errors = add.validateAgentCreate({
    preset: null,
    id: '',
    name: '',
    command: '',
    cwd: 'relative',
  });
  assert.equal(add.hasAgentCreateErrors(errors), true);
  assert.deepEqual(
    { id: errors.id, name: errors.name, command: errors.command, cwd: errors.cwd },
    {
      id: 'agentAdd.error.idRequired',
      name: 'agentAdd.error.nameRequired',
      command: 'agentAdd.error.commandRequired',
      cwd: 'agentAdd.error.cwdAbsolute',
    },
  );
});

/* 8 ----------------------------------------------------------------------- */

test('restarting:true awaits the existing reconnect path; false does not', async () => {
  const calls = [];
  let reconnected = 0;
  const deps = {
    request: async (method, url, body) => {
      calls.push({ method, url, body });
      return { agent: { id: 'workbuddy', name: 'WorkBuddy' }, restarting: true };
    },
    reconnect: () => {
      reconnected += 1;
    },
  };
  const outcome = await add.performAgentCreate(
    deps,
    add.buildAgentCreateBody({
      preset: workbuddy,
      id: '',
      name: '',
      command: '',
      cwd: '/w',
    }),
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.restarting, true);
  assert.equal(outcome.agentId, 'workbuddy');
  assert.equal(reconnected, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, '/api/agents');
  assert.equal(calls[0].body.preset, 'workbuddy');

  // No restart ⇒ no reconnect.
  let quiet = 0;
  await add.performAgentCreate(
    {
      request: async () => ({ agent: { id: 'x' }, restarting: false }),
      reconnect: () => {
        quiet += 1;
      },
    },
    { preset: null, id: 'x', name: 'X', command: ['x'], cwd: '/a', restart: true },
  );
  assert.equal(quiet, 0);
});

/* 9 ----------------------------------------------------------------------- */

test('agent_exists shows its own copy and leaves the dialog open', async () => {
  const outcome = await add.performAgentCreate(
    {
      request: async () => {
        throw Object.assign(new Error('duplicate'), { status: 409, code: 'agent_exists' });
      },
      reconnect: () => {},
    },
    {
      preset: 'workbuddy',
      id: 'workbuddy',
      name: 'WorkBuddy',
      command: [],
      cwd: '/w',
      restart: true,
    },
  );
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'agent_exists');
  const failure = add.agentAddFailure(outcome);
  assert.equal(failure.key, 'agentAdd.error.exists');
  assert.equal(t(failure.key), '该 agent 已存在');
  // Only a real (non-restart) success closes the dialog.
  assert.equal(add.agentAddClosesDialog(outcome), false);
  assert.match(DIALOG_SRC, /if \(agentAddClosesDialog\(outcome\)\) onClose\(\);/);
  assert.match(DIALOG_SRC, /setPhase\('idle'\);/);

  // bad_request prints the daemon's message; unsupported asks for an upgrade.
  const bad = await add.performAgentCreate(
    {
      request: async () => {
        throw Object.assign(new Error('bad'), {
          status: 422,
          code: 'bad_request',
          message: 'command 不能为空',
        });
      },
      reconnect: () => {},
    },
    { preset: null, id: 'x', name: 'X', command: ['x'], cwd: '/a', restart: true },
  );
  assert.deepEqual(add.agentAddFailure(bad), { key: null, message: 'command 不能为空' });
  assert.equal(
    add.agentAddFailure({ ok: false, code: 'agents_manage_unsupported' }).key,
    'agentAdd.error.unsupported',
  );
});

/* 10 ---------------------------------------------------------------------- */

test('DELETE asks first: cancel sends nothing, confirm sends exactly one', async () => {
  const sent = [];
  const deps = {
    request: async (method, url) => {
      sent.push(`${method} ${url}`);
      return { removed: true, restarting: true };
    },
  };

  const cancelled = await add.performAgentRemove(deps, 'custom-x', async () => false);
  assert.equal(cancelled.requested, false);
  assert.equal(sent.length, 0);

  // The user might cancel on the first ask and confirm on the second.
  let answer = true;
  const confirmed = await add.performAgentRemove(deps, 'custom-x', () => answer);
  answer = false;
  assert.equal(confirmed.requested, true);
  assert.deepEqual(confirmed.outcome, { ok: true });
  assert.deepEqual(sent, ['DELETE /api/agents/custom-x']);

  const failed = await add.performAgentRemove(
    {
      request: async () => {
        throw Object.assign(new Error('nope'), { status: 404, code: 'agent_not_found' });
      },
    },
    'gone',
    () => true,
  );
  assert.deepEqual(failed.outcome, { ok: false, code: 'agent_not_found', message: 'nope' });
});

/* copy --------------------------------------------------------------------- */

test('the dialog is keyboard reachable (Esc / Tab trap / Enter) and modal', () => {
  assert.match(DIALOG_SRC, /event\.key === 'Escape'/);
  assert.match(DIALOG_SRC, /event\.key === 'Enter'/);
  assert.match(DIALOG_SRC, /event\.key !== 'Tab'/);
  assert.match(DIALOG_SRC, /event\.shiftKey/);
  assert.match(DIALOG_SRC, /role="dialog"/);
  assert.match(DIALOG_SRC, /aria-modal="true"/);
  // The picker footer is the last row of the list (after the agent rows).
  assert.ok(
    PICKER_SRC.indexOf('data-testid="agent-menu-add"') >
      PICKER_SRC.indexOf('data-testid="agent-menu-remove"'),
  );
});

test('every agentAdd.* string exists in both languages', () => {
  const keys = Object.keys(MESSAGES).filter((key) => key.startsWith('agentAdd.'));
  assert.ok(keys.length >= 20, `only ${keys.length} agentAdd keys`);
  const broken = keys.filter((key) => !MESSAGES[key].zh?.trim() || !MESSAGES[key].en?.trim());
  assert.deepEqual(broken, []);
  setLang('en');
  assert.equal(t('agentAdd.entry'), 'Add agent');
  setLang('zh');
});
