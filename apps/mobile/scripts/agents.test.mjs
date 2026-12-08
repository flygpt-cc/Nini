#!/usr/bin/env node
/**
 * ADR-0006 agent catalogue (mobile) — parsing, gating, selection, badge state.
 *
 *   node apps/mobile/scripts/agents.test.mjs
 *
 * `src/agents/agents.ts` and `src/i18n.ts` import nothing, so node's type
 * stripping loads them directly (no tsc temp build). Pinned:
 *
 *   1. `{}`, a bare array and junk rows all degrade to a safe catalogue;
 *   2. duplicate ids collapse and an id-less row is dropped;
 *   3. `isMultiAgent` is literal (`agents.multi`), so the old single-agent app
 *      renders no chip and no badge;
 *   4. default = declared → flagged → first, never a stale id;
 *   5. `error` wins over a stale `running:true`; a missing `running` is usable;
 *      the tooltip carries transport + state + the daemon's reason;
 *   6. every `agents.*` copy key exists in both languages.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const {
  AGENTS_MULTI,
  agentById,
  agentLabel,
  agentState,
  agentTooltip,
  defaultAgentId,
  isMultiAgent,
  parseAgent,
  parseAgents,
  sessionAgentId,
} = await import(pathToFileURL(path.join(srcDir, 'agents', 'agents.ts')).href);
const { MESSAGES } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);

const row = (id, extra = {}) => ({ id, name: id.toUpperCase(), transport: 'stdio', ...extra });

test('an absent/odd catalogue degrades to empty without throwing', () => {
  assert.deepEqual(parseAgents(null), { items: [], default: '' });
  assert.deepEqual(parseAgents({}), { items: [], default: '' });
  assert.deepEqual(parseAgents({ items: 'nope' }), { items: [], default: '' });
  assert.deepEqual(
    parseAgents([row('a'), row('b')]).items.map((item) => item.id),
    ['a', 'b'],
  );
});

test('duplicate ids collapse and an id-less row is dropped', () => {
  assert.equal(parseAgent({ name: 'no id' }), null);
  const catalogue = parseAgents({ items: [row('a'), row('a', { name: 'dupe' }), row('b')] });
  assert.deepEqual(
    catalogue.items.map((item) => item.name),
    ['A', 'B'],
  );
});

test('gating: only the literal agents.multi bit shows the selector', () => {
  assert.equal(isMultiAgent(['files', AGENTS_MULTI]), true);
  assert.equal(isMultiAgent(['files']), false);
  assert.equal(isMultiAgent(undefined), false);
  assert.equal(isMultiAgent('agents.multi'), false);
});

test('the default is declared → flagged → first, ignoring a stale id', () => {
  assert.equal(defaultAgentId(null), null);
  assert.equal(defaultAgentId({ items: [], default: '' }), null);
  assert.equal(defaultAgentId(parseAgents({ items: [row('a'), row('b')], default: 'b' })), 'b');
  const stale = parseAgents({ items: [row('a'), row('b', { default: true })], default: 'zz' });
  assert.equal(defaultAgentId(stale), 'b');
  assert.equal(defaultAgentId(parseAgents({ items: [row('a'), row('b')] })), 'a');
});

test('badge state: error beats running, missing running is usable', () => {
  assert.equal(agentState(parseAgent(row('a'))), 'running');
  assert.equal(agentState(parseAgent(row('b', { running: false }))), 'stopped');
  // Not running is normal for an ACP agent (it starts on demand): the copy must
  // say so instead of reading like a failure.
  assert.equal(MESSAGES['agents.state.stopped']?.zh, '按需启动');
  const broken = parseAgent(row('c', { running: true, error: 'ws refused' }));
  assert.equal(agentState(broken), 'error');
  assert.equal(agentTooltip(broken, 'Failed to start'), 'C · stdio · Failed to start · ws refused');
  assert.equal(agentById(null, 'c'), null);
  assert.equal(agentLabel(null), '');
});

test('session binding reads only a non-empty string', () => {
  assert.equal(sessionAgentId({ agent: 'beta' }), 'beta');
  assert.equal(sessionAgentId({ agent: '' }), null);
  assert.equal(sessionAgentId({}), null);
  assert.equal(sessionAgentId(null), null);
});

test('every agents.* key has both languages', () => {
  const keys = Object.keys(MESSAGES).filter((key) => key.startsWith('agents.'));
  assert.ok(keys.length > 0, 'no agents.* copy keys');
  for (const key of keys) {
    assert.ok(MESSAGES[key].zh?.trim(), `${key} missing zh`);
    assert.ok(MESSAGES[key].en?.trim(), `${key} missing en`);
  }
  for (const state of ['running', 'stopped', 'error']) {
    assert.ok(MESSAGES[`agents.state.${state}`], `missing agents.state.${state}`);
  }
});
