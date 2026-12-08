#!/usr/bin/env node
/**
 * Phase 4 — "Agent 历史" (mobile) — parsing, paging, tap decision, 501 copy.
 *
 *   node apps/mobile/scripts/agent-history.test.mjs
 *
 * `src/agents/history.ts` imports only `src/i18n.ts` (itself dependency-free),
 * so node's type stripping loads it directly. Pinned:
 *
 *   1. the entry is gated by the literal `agents.history` bit;
 *   2. `{}`, a bare array and junk rows all degrade to a safe page;
 *   3. duplicate ids collapse, in one page and across pages, order preserved;
 *   4. `has_more` without a cursor (or with an empty page) stops paging;
 *   5. a known id opens directly, an unknown one adopts, `already` still opens;
 *   6. a 501 gets its own copy — never the generic "load failed" wording;
 *   7. every `agents.history.*` key exists in both languages.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const {
  AGENT_HISTORY_CAPABILITY,
  AGENT_HISTORY_PAGE,
  hasAgentHistory,
  historyErrorCopy,
  historyAdoptPath,
  historyPath,
  isHistoryUnsupported,
  mergeHistoryItems,
  parseHistoryPage,
  parseHistorySession,
  parseAdoptResult,
  planHistoryOpen,
} = await import(pathToFileURL(path.join(srcDir, 'agents', 'history.ts')).href);
const { MESSAGES, getLang } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);

const row = (id, extra = {}) => ({
  id,
  title: `Session ${id}`,
  cwd: `/work/${id}`,
  updated_at: '2026-12-05T10:00:00Z',
  messages: 3,
  ...extra,
});

test('entry is gated by the literal agents.history capability', () => {
  assert.equal(AGENT_HISTORY_CAPABILITY, 'agents.history');
  assert.equal(hasAgentHistory(['files', 'agents.history']), true);
  assert.equal(hasAgentHistory(['agents.multi']), false);
  assert.equal(hasAgentHistory(undefined), false);
  assert.equal(hasAgentHistory('agents.history'), false);
});

test('a junk page degrades to empty without throwing', () => {
  const empty = { items: [], hasMore: false, nextBefore: null };
  assert.deepEqual(parseHistoryPage(null), empty);
  assert.deepEqual(parseHistoryPage({}), empty);
  assert.deepEqual(parseHistoryPage({ items: 'nope' }), empty);
  const fromArray = parseHistoryPage([row('a'), row('b')]);
  assert.deepEqual(
    fromArray.items.map((item) => item.id),
    ['a', 'b'],
  );
});

test('rows: id required, title falls back to id, missing fields are safe', () => {
  assert.equal(parseHistorySession({ title: 'no id' }), null);
  assert.equal(parseHistorySession(null), null);
  assert.deepEqual(parseHistorySession(row('a')), {
    id: 'a',
    title: 'Session a',
    cwd: '/work/a',
    updatedAt: '2026-12-05T10:00:00Z',
    messages: 3,
  });
  const bare = parseHistorySession({ id: ' b ', title: '   ' });
  assert.equal(bare.title, 'b');
  assert.equal(bare.cwd, null);
  assert.equal(bare.updatedAt, null);
  assert.equal(bare.messages, 0);
  // Duplicate ids inside one page collapse to the first row.
  const page = parseHistoryPage({ items: [row('a'), row('a', { title: 'dupe' }), row('b')] });
  assert.deepEqual(
    page.items.map((item) => item.title),
    ['Session a', 'Session b'],
  );
});

test('has_more without a cursor (or with an empty page) stops paging', () => {
  assert.equal(
    parseHistoryPage({ items: [row('a')], has_more: true, next_before: 'c1' }).hasMore,
    true,
  );
  assert.equal(parseHistoryPage({ items: [row('a')], has_more: true }).hasMore, false);
  assert.equal(
    parseHistoryPage({ items: [], has_more: true, next_before: 'c1' }).hasMore,
    false,
  );
  // Strict boolean, not a truthy string.
  assert.equal(
    parseHistoryPage({ items: [row('a')], has_more: 'true', next_before: 'c1' }).hasMore,
    false,
  );
  assert.equal(
    parseHistoryPage({ items: [row('a')], has_more: false, next_before: 'c1' }).hasMore,
    false,
  );
});

test('paging appends and de-duplicates across pages', () => {
  const first = parseHistoryPage({ items: [row('a'), row('b')], has_more: true, next_before: 'c' });
  const one = mergeHistoryItems([], first);
  assert.deepEqual(
    one.items.map((item) => item.id),
    ['a', 'b'],
  );
  assert.deepEqual(
    one.added.map((item) => item.id),
    ['a', 'b'],
  );
  assert.equal(one.hasMore, true);
  assert.equal(one.nextBefore, 'c');

  const second = parseHistoryPage({ items: [row('b'), row('c')] });
  const two = mergeHistoryItems(one.items, second);
  assert.deepEqual(
    two.items.map((item) => item.id),
    ['a', 'b', 'c'],
  );
  assert.deepEqual(
    two.added.map((item) => item.id),
    ['c'],
  );
  assert.equal(two.hasMore, false);
  assert.equal(two.nextBefore, null);

  // The loaded list itself is de-duplicated too (never rely on the caller).
  const dirty = mergeHistoryItems([row('a'), row('a'), row('b')], second);
  assert.deepEqual(
    dirty.items.map((item) => item.id),
    ['a', 'b', 'c'],
  );
  assert.deepEqual(
    dirty.added.map((item) => item.id),
    ['c'],
  );
});

test('tap decision: known opens, unknown adopts', () => {
  assert.equal(planHistoryOpen('a', ['a', 'b']), 'open');
  assert.equal(planHistoryOpen('a', new Set()), 'adopt');
  assert.equal(planHistoryOpen('a', []), 'adopt');
  assert.equal(planHistoryOpen('', ['a']), 'adopt');
});

test('adopt result: `already` still yields a session id to open', () => {
  assert.deepEqual(parseAdoptResult({ session: { id: 's1' }, already: true }), {
    sessionId: 's1',
    already: true,
  });
  assert.deepEqual(parseAdoptResult({ session: { id: 's2' } }), {
    sessionId: 's2',
    already: false,
  });
  // A bare session object (older double) still parses.
  assert.deepEqual(parseAdoptResult({ id: 's3' }), { sessionId: 's3', already: false });
  assert.deepEqual(parseAdoptResult({ session: { id: 's4', already: true } }), {
    sessionId: 's4',
    already: true,
  });
  assert.equal(parseAdoptResult({ session: {} }), null);
  assert.equal(parseAdoptResult(null), null);
});

test('paths match the frozen contract', () => {
  assert.equal(AGENT_HISTORY_PAGE, 50);
  assert.equal(historyPath('beta'), '/api/agents/beta/sessions?limit=50');
  assert.equal(
    historyPath('a b', 'cur/1'),
    '/api/agents/a%20b/sessions?limit=50&before=cur%2F1',
  );
  assert.equal(historyAdoptPath('x'), '/api/agents/x/sessions/adopt');
});

test('the panel reads 继续对话, not 导入', () => {
  const zh = Object.entries(MESSAGES)
    .filter(([key]) => key.startsWith('agents.history.'))
    .map(([, copy]) => copy.zh)
    .join('\n');
  const en = Object.entries(MESSAGES)
    .filter(([key]) => key.startsWith('agents.history.'))
    .map(([, copy]) => copy.en)
    .join('\n');
  assert.doesNotMatch(zh, /导入/);
  assert.doesNotMatch(en, /\bimport/i);
  assert.match(MESSAGES['agents.history.title'].zh, /继续/);
});

test('501 gets its own copy, not the generic load failure', () => {
  const lang = getLang();
  const unsupported = historyErrorCopy({
    status: 501,
    code: 'agent_history_unsupported',
    message: 'not implemented',
  });
  assert.equal(unsupported.unsupported, true);
  assert.equal(unsupported.titleKey, 'agents.history.unsupported.title');
  assert.equal(unsupported.bodyKey, 'agents.history.unsupported.body');
  // The 501 copy is its own wording and mentions the status code.
  assert.notEqual(unsupported.bodyKey, 'agents.history.error.body');
  assert.match(MESSAGES[unsupported.bodyKey][lang], /501/);
  assert.notEqual(
    MESSAGES[unsupported.bodyKey][lang],
    MESSAGES['agents.history.error.body'][lang],
  );
  assert.equal(isHistoryUnsupported({ code: 'agent_history_unsupported' }), true);
  assert.equal(isHistoryUnsupported({ status: 501 }), true);

  const failure = historyErrorCopy({ status: 500, message: 'db locked' });
  assert.equal(failure.unsupported, false);
  assert.equal(failure.bodyKey, 'agents.history.error.body');
  assert.equal(failure.detail, 'db locked');
  assert.equal(historyErrorCopy({ status: 500 }).detail, '');
  assert.equal(isHistoryUnsupported({ status: 500 }), false);
  assert.equal(isHistoryUnsupported(null), false);
});

test('every agents.history.* key has both languages', () => {
  const keys = Object.keys(MESSAGES).filter((key) => key.startsWith('agents.history.'));
  assert.ok(keys.length > 0, 'no agents.history.* copy keys');
  for (const key of keys) {
    assert.ok(MESSAGES[key].zh?.trim(), `${key} missing zh`);
    assert.ok(MESSAGES[key].en?.trim(), `${key} missing en`);
  }
});
