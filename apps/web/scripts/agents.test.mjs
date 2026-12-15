#!/usr/bin/env node
/**
 * ADR-0006 agent catalogue — pure parsing + selection + display regression.
 *
 *   node apps/web/scripts/agents.test.mjs
 *
 * `src/lib/agents.ts` imports nothing, and `parse.ts` only type-imports (erased
 * by tsc), so `compileForNode` emits both and node imports the real modules.
 * Pinned here:
 *
 *   1. `parseAgents` survives `{}`, a bare array, junk rows and duplicate ids;
 *   2. `isMultiAgent` is true **only** for a real `agents.multi` capability
 *      (a single-agent daemon omits it → no selector, no badge);
 *   3. the selection defaults to the declared id, then the flagged row, then
 *      the first row — never to a stale id or an empty string;
 *   4. an agent with an `error` reads as `error` even if `running` is stale,
 *      a missing `running` is treated as usable, and the tooltip carries
 *      transport + state + the daemon's reason;
 *   5. `parseSession` keeps `session.agent` (old rows stay `undefined`);
 *   6. every `agents.*` copy key exists in both languages.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [
    path.join(webDir, 'src/lib/agents.ts'),
    path.join(webDir, 'src/lib/parse.ts'),
    path.join(webDir, 'src/lib/i18n.ts'),
  ],
  'nini-agents-',
);
const {
  AGENTS_MULTI,
  agentById,
  agentLabel,
  agentState,
  agentTooltip,
  authUrlFromError,
  defaultAgentId,
  isMultiAgent,
  parseAgent,
  parseAgentAuth,
  parseAgents,
  sessionAgentId,
} = await build.load('agents.js');
const { parseSession } = await build.load('parse.js');
const { MESSAGES } = await build.load('i18n.js');

const row = (id, extra = {}) => ({ id, name: id.toUpperCase(), transport: 'stdio', ...extra });

test('parseAgents tolerates an absent catalogue and a bare array', () => {
  assert.deepEqual(parseAgents(null), { items: [], default: '' });
  assert.deepEqual(parseAgents({}), { items: [], default: '' });
  assert.deepEqual(parseAgents({ items: 'nope' }), { items: [], default: '' });

  const bare = parseAgents([row('a'), row('b')]);
  assert.deepEqual(
    bare.items.map((item) => item.id),
    ['a', 'b'],
  );
  // No declared/flagged default → the first row is the selection.
  assert.equal(bare.default, 'a');
});

test('parseAgent drops an id-less row and keeps duplicate ids once', () => {
  assert.equal(parseAgent({ name: 'no id' }), null);
  assert.equal(parseAgent('nope'), null);
  const catalogue = parseAgents({
    items: [row('a'), row('a', { name: 'dupe' }), row('b')],
    default: 'a',
  });
  assert.deepEqual(
    catalogue.items.map((item) => item.name),
    ['A', 'B'],
  );
});

test('a missing running flag is usable, an error string wins over running', () => {
  const unknown = parseAgent(row('a'));
  assert.equal(unknown.running, true);
  assert.equal(agentState(unknown), 'running');

  const stopped = parseAgent(row('b', { running: false }));
  assert.equal(agentState(stopped), 'stopped');
  // Not running is normal for an ACP agent (it starts on demand).
  assert.equal(
    MESSAGES['agents.state.stopped']?.zh ??
      MESSAGES.find?.((entry) => entry.key === 'agents.state.stopped')?.zh,
    '按需启动',
  );

  const broken = parseAgent(row('c', { running: true, error: 'ws refused' }));
  assert.equal(agentState(broken), 'error');
  assert.equal(agentTooltip(broken, 'Failed to start'), 'C · stdio · Failed to start · ws refused');
});

test('isMultiAgent needs the literal capability bit', () => {
  assert.equal(isMultiAgent(['files', AGENTS_MULTI]), true);
  assert.equal(isMultiAgent(['files']), false);
  assert.equal(isMultiAgent(undefined), false);
  assert.equal(isMultiAgent('agents.multi'), false);
  assert.equal(isMultiAgent(['agents.multi.single']), false);
});

test('the default id resolves declared → flagged → first, ignoring stale ids', () => {
  assert.equal(defaultAgentId(null), null);
  assert.equal(defaultAgentId({ items: [], default: '' }), null);

  const declared = parseAgents({ items: [row('a'), row('b')], default: 'b' });
  assert.equal(defaultAgentId(declared), 'b');

  const stale = parseAgents({ items: [row('a'), row('b', { default: true })], default: 'zz' });
  assert.equal(stale.default, 'b');
  assert.equal(defaultAgentId(stale), 'b');

  const blank = parseAgents({ items: [row('a'), row('b')] });
  assert.equal(defaultAgentId(blank), 'a');
});

test('lookup/label never throw on an unknown id', () => {
  const catalogue = parseAgents({ items: [row('a', { name: '' })] });
  assert.equal(agentLabel(agentById(catalogue, 'a')), 'a');
  assert.equal(agentById(catalogue, 'missing'), null);
  assert.equal(agentById(null, 'a'), null);
  assert.equal(agentLabel(null), '');
});

test('a parsed session keeps its agent binding; old rows stay undefined', () => {
  const fresh = parseSession({ id: 's1', title: 't', status: 'idle', agent: 'beta' });
  assert.equal(sessionAgentId(fresh), 'beta');
  const old = parseSession({ id: 's2', title: 't', status: 'idle' });
  assert.equal(sessionAgentId(old), null);
});

test('every agents.* key has both languages', () => {
  const keys = Object.keys(MESSAGES).filter((key) => key.startsWith('agents.'));
  assert.ok(keys.length > 0, 'no agents.* copy keys');
  for (const key of keys) {
    assert.ok(MESSAGES[key].zh?.trim(), `${key} missing zh`);
    assert.ok(MESSAGES[key].en?.trim(), `${key} missing en`);
  }
  // The dynamic `agents.state.${state}` lookup must have every branch.
  for (const state of ['running', 'stopped', 'error']) {
    assert.ok(MESSAGES[`agents.state.${state}`], `missing agents.state.${state}`);
  }
});

test('auth.required parses the login URL; anything else is null', () => {
  assert.deepEqual(
    parseAgentAuth({
      required: true,
      url: 'https://www.workbuddy.cn/login?state=abc',
      method: 'internal',
      provider: 'external',
    }),
    {
      required: true,
      url: 'https://www.workbuddy.cn/login?state=abc',
      method: 'internal',
      provider: 'external',
    },
  );
  // Missing / null / malformed auth must never paint a dead badge.
  assert.equal(parseAgentAuth(null), null);
  assert.equal(parseAgentAuth(undefined), null);
  assert.equal(parseAgentAuth({}), null);
  assert.equal(parseAgentAuth({ required: false, url: 'https://x' }), null);
  assert.equal(parseAgentAuth({ required: true }), null);
  assert.equal(parseAgentAuth({ required: true, url: '   ' }), null);
  assert.equal(parseAgentAuth('nope'), null);

  const row = parseAgent({ id: 'a', name: 'A', auth: { required: true, url: 'https://x' } });
  assert.equal(row.auth.url, 'https://x');
  assert.equal(row.auth.method, null);
  assert.equal(parseAgent({ id: 'b' }).auth, null);
});

test('a create failure exposes the auth_required login URL only', () => {
  assert.equal(
    authUrlFromError({
      code: 'auth_required',
      body: { code: 'auth_required', auth_url: 'https://www.workbuddy.cn/login?state=abc' },
    }),
    'https://www.workbuddy.cn/login?state=abc',
  );
  // The bare `url` spelling is accepted too.
  assert.equal(
    authUrlFromError({ code: 'auth_required', body: { url: 'https://x/login' } }),
    'https://x/login',
  );
  // Any other failure keeps the caller's generic copy: no invented link.
  assert.equal(authUrlFromError({ code: 'cwd_outside_project', body: {} }), '');
  assert.equal(authUrlFromError({ code: 'auth_required', body: {} }), '');
  assert.equal(authUrlFromError(null), '');
});

test('login badge/link markup uses a real noopener link and renders only when required', () => {
  // The component fact behind requirements 9 & 10 (no jsdom in this suite).
  const picker = readFileSync(path.join(webDir, 'src/components/AgentPicker.tsx'), 'utf8');
  assert.match(picker, /data-testid="agent-auth-hint"/);
  assert.match(picker, /if \(!auth \|\| !auth\.required \|\| !auth\.url\) return null;/);
  assert.match(picker, /href=\{auth\.url\}/);
  assert.match(picker, /target="_blank"/);
  assert.match(picker, /rel="noopener"/);
  assert.match(picker, /t\('agents\.auth\.required'\)/);
  assert.match(picker, /t\('agents\.auth\.open'\)/);

  // The toast action is a real link as well.
  const toasts = readFileSync(path.join(webDir, 'src/components/Toasts.tsx'), 'utf8');
  assert.match(toasts, /item\.href/);
  assert.match(toasts, /rel="noopener"/);
});
