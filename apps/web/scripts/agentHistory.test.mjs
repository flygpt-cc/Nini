#!/usr/bin/env node
/**
 * 「Agent 历史」 — pure parsing / paging / formatting / direct-open rules.
 *
 *   node apps/web/scripts/agentHistory.test.mjs
 *
 * `src/lib/agentHistory.ts` imports nothing, so `compileForNode` emits it and
 * the node test imports the real module. Pinned here:
 *
 *   1. a missing / empty / junk page degrades to "no rows", never throws;
 *   2. `has_more` only pages when a usable `next_before` came with it;
 *   3. merging two pages drops duplicate ids (first occurrence wins);
 *   4. the entry is gated on the capability bit **and** a non-empty catalogue;
 *   5. 501 / `agent_history_unsupported` maps to the dedicated copy, anything
 *      else to the retryable error state;
 *   6. a tap opens the row directly and only reloads when the id is absent —
 *      no `/sessions/adopt` request exists any more (stage two);
 *   7. every `agentHistory.*` copy key exists in both languages.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(webDir, 'src/lib/agentHistory.ts'), path.join(webDir, 'src/lib/i18n.ts')],
  'nini-agent-history-',
);
const {
  AGENT_HISTORY_CAPABILITY,
  agentHistoryPath,
  agentHistoryVisible,
  formatHistoryTime,
  hasAgentHistoryCapability,
  historyCwdTail,
  historyFailure,
  mergeAgentHistory,
  openAgentHistoryItem,
  parseAgentHistoryItem,
  parseAgentHistoryPage,
} = await build.load('agentHistory.js');
const { MESSAGES } = await build.load('i18n.js');

const row = (id, extra = {}) => ({
  id,
  title: `Title ${id}`,
  cwd: '/Users/example/demo/nini-app',
  updated_at: '2026-12-06T10:32:00.000Z',
  messages: 12,
  ...extra,
});

test('a missing or malformed page parses to an empty last page', () => {
  for (const raw of [null, undefined, {}, { items: 'nope' }, { items: [null, 3, {}] }]) {
    assert.deepEqual(parseAgentHistoryPage(raw), { items: [], hasMore: false, nextBefore: null });
  }
});

test('rows tolerate absent fields; an id-less row is dropped', () => {
  assert.equal(parseAgentHistoryItem({ title: 'no id' }), null);
  assert.equal(parseAgentHistoryItem('nope'), null);

  const bare = parseAgentHistoryItem({ id: 'ses_1' });
  assert.deepEqual(bare, {
    id: 'ses_1',
    title: 'ses_1',
    cwd: '',
    updatedAt: '',
    messages: null,
  });

  // `0` is a real count (not "missing"); an odd value is simply not shown.
  assert.equal(parseAgentHistoryItem(row('a', { messages: 0 })).messages, 0);
  assert.equal(parseAgentHistoryItem(row('a', { messages: '12' })).messages, null);
  assert.equal(parseAgentHistoryItem(row('a', { messages: -1 })).messages, null);
});

test('has_more pages only with a cursor; duplicate ids inside a page keep the first', () => {
  const cursorless = parseAgentHistoryPage({ items: [row('a')], has_more: true });
  assert.equal(cursorless.hasMore, false);
  assert.equal(cursorless.nextBefore, null);

  const page = parseAgentHistoryPage({
    items: [row('a'), row('a', { title: 'dupe' }), row('b')],
    has_more: true,
    next_before: 'cursor-2',
  });
  assert.deepEqual(
    page.items.map((item) => item.title),
    ['Title a', 'Title b'],
  );
  assert.equal(page.hasMore, true);
  assert.equal(page.nextBefore, 'cursor-2');
});

test('merging pages appends new rows and drops duplicate ids', () => {
  const first = parseAgentHistoryPage({ items: [row('a'), row('b')] }).items;
  const second = parseAgentHistoryPage({
    items: [row('b', { title: 'older copy' }), row('c')],
  }).items;
  const merged = mergeAgentHistory(first, second);
  assert.deepEqual(
    merged.map((item) => item.id),
    ['a', 'b', 'c'],
  );
  // First occurrence wins so a row never flickers to a stale title.
  assert.equal(merged[1].title, 'Title b');
  assert.deepEqual(mergeAgentHistory([], []), []);
});

test('the entry needs agents.history and at least one agent', () => {
  assert.equal(AGENT_HISTORY_CAPABILITY, 'agents.history');
  assert.equal(hasAgentHistoryCapability(['agents.history', 'files']), true);
  assert.equal(hasAgentHistoryCapability(['agents.multi']), false);
  assert.equal(hasAgentHistoryCapability(undefined), false);
  assert.equal(agentHistoryVisible(['agents.history'], 2), true);
  assert.equal(agentHistoryVisible(['agents.history'], 0), false);
  assert.equal(agentHistoryVisible(['files'], 2), false);
});

test('501 maps to the unsupported copy, everything else stays retryable', () => {
  assert.equal(historyFailure({ status: 501, code: 'agent_history_unsupported' }), 'unsupported');
  assert.equal(historyFailure({ status: 500, code: 'internal' }), 'error');
  assert.equal(historyFailure(new Error('network down')), 'error');
  assert.equal(historyFailure(null), 'error');

  assert.match(MESSAGES['agentHistory.state.unsupported'].zh, /不支持浏览历史/);
  assert.ok(MESSAGES['agentHistory.state.unsupported'].en.trim());
  assert.ok(MESSAGES['agentHistory.state.error'].zh.trim());
  assert.ok(MESSAGES['agentHistory.state.error'].en.trim());
});

test('a tap opens a known row without a reload, or reports it missing', async () => {
  const calls = [];
  const plan = {
    agentId: 'alpha',
    isKnown: (id) => id === 'ses_known',
    reload: async (agent) => {
      calls.push(`reload:${agent}`);
      return true;
    },
    open: (id) => {
      calls.push(`open:${id}`);
    },
  };
  assert.deepEqual(await openAgentHistoryItem('ses_known', plan), {
    kind: 'opened',
    reloaded: false,
  });
  assert.deepEqual(calls, ['open:ses_known'], 'no reload, no adopt');

  calls.length = 0;
  assert.deepEqual(await openAgentHistoryItem('ses_gone', plan), { kind: 'missing' });
  assert.deepEqual(calls, ['reload:alpha'], 'one agent-scoped reload, then give up');
  assert.deepEqual(await openAgentHistoryItem('', plan), { kind: 'missing' });
});

test('cwd tail and time formatting are display-safe', () => {
  assert.equal(historyCwdTail('/Users/example/demo/nini-app'), 'demo/nini-app');
  assert.equal(historyCwdTail('/Users/example/demo/nini-app/'), 'demo/nini-app');
  assert.equal(historyCwdTail(''), '');
  assert.equal(historyCwdTail('/solo'), 'solo');
  assert.equal(historyCwdTail('/a/b/c/d', 1), 'd');

  const local = new Date(2026, 11, 6, 10, 32, 5);
  assert.equal(formatHistoryTime(local.toISOString(), new Date(2026, 11, 7)), '12-06 10:32');
  assert.equal(formatHistoryTime(local.toISOString(), new Date(2025, 0, 1)), '2026-12-06 10:32');
  assert.equal(formatHistoryTime('not a date'), '');
});

test('paths encode the agent id', () => {
  assert.equal(agentHistoryPath('a b/c'), '/api/agents/a%20b%2Fc/sessions');
});

test('the row action says 打开 / Open, never 继续对话 / Continue / 导入', () => {
  assert.equal(MESSAGES['agentHistory.open'].zh, '打开');
  assert.equal(MESSAGES['agentHistory.open'].en, 'Open');
  // Stage two: a row opens as-is; the copy must not promise a copy either.
  const zh = Object.entries(MESSAGES)
    .filter(([key]) => key.startsWith('agentHistory.'))
    .map(([, copy]) => copy.zh)
    .join('\n');
  const en = Object.entries(MESSAGES)
    .filter(([key]) => key.startsWith('agentHistory.'))
    .map(([, copy]) => copy.en)
    .join('\n');
  assert.doesNotMatch(zh, /导入/, 'agentHistory copy still says 导入');
  assert.doesNotMatch(zh, /继续对话/, 'agentHistory copy still says 继续对话');
  assert.doesNotMatch(en, /\bimport/i, 'agentHistory copy still says import');
  assert.doesNotMatch(en, /^Continue\$/m, 'agentHistory copy still says Continue');
});

test('the title / hint say the panel opens directly and copies nothing', () => {
  assert.match(MESSAGES['agentHistory.title'].zh, /直接打开/);
  assert.match(MESSAGES['agentHistory.title'].zh, /不复制/);
  assert.match(MESSAGES['agentHistory.hint'].zh, /不复制/);
  assert.match(MESSAGES['agentHistory.hint'].en, /nothing is copied/i);
});

test('every agentHistory.* key has both languages', () => {
  const keys = Object.keys(MESSAGES).filter((key) => key.startsWith('agentHistory.'));
  assert.ok(keys.length > 0, 'no agentHistory.* copy keys');
  for (const key of keys) {
    assert.ok(MESSAGES[key].zh?.trim(), `${key} missing zh`);
    assert.ok(MESSAGES[key].en?.trim(), `${key} missing en`);
  }
});
