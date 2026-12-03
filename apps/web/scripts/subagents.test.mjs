#!/usr/bin/env node
/**
 * Sub-session folding (N140/N146) — pure model + mock fixture guard.
 *
 *   node apps/web/scripts/subagents.test.mjs
 *
 * `src/lib/sessions.ts` only imports `i18n.ts` (+ `sessionGroups.ts`), so
 * `compileForNode` emits it and node imports the result directly. Pinned:
 *
 *   1. a row is a sub-session when `parent_id` is non-empty **or** `kind` is
 *      `subagent` — both spellings a service may ship;
 *   2. a parent shows a badge only when `subagent_summary.total > 0`
 *      (`total: 0` = "no subagents", never 「↳ 0」);
 *   3. the inline list is capped at five and 「查看全部 N 个…」 takes over;
 *   4. an older service that omits every field renders nothing and never throws;
 *   5. the `?mock=1` fixture actually carries 3 parents (3 / 1 / 0 subagents,
 *      one still running) and the `/children` route the sheet calls.
 *
 * The mock fixture is a **source guard** (mock.ts pulls `@nini/sdk-ts`, which
 * node cannot resolve from the compiler's temp dir); the rendered behaviour is
 * asserted for real by `scripts/capture-subagents.mjs` in a browser.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(webDir, 'src/lib/sessions.ts'), path.join(webDir, 'src/lib/i18n.ts')],
  'nini-subagents-',
);
const {
  INLINE_CHILD_LIMIT,
  childElapsedMs,
  formatSpan,
  formatTokenCount,
  hasOverflowChildren,
  inlineChildList,
  isSubagentSession,
  parentIdOf,
  parseChildrenResponse,
  parseSubagentChild,
  parseSubagentSummary,
  splitSessionRows,
  statusDotClass,
  subagentCopy,
  subagentSummaryOf,
  summaryFromChildren,
} = await build.load('sessions.js');
const { setLang } = await build.load('i18n.js');

/** One `subagent_summary.children` entry, with overridable fields. */
const child = (id, extra = {}) => ({
  id,
  label: 'explore',
  status: 'done',
  started_at: '2026-12-03T10:00:00.000Z',
  finished_at: '2026-12-03T10:01:35.000Z',
  tool_calls: 3,
  tokens: 1200,
  ...extra,
});

const summaryOf = (children, extra = {}) =>
  parseSubagentSummary({
    total: children.length,
    running: children.filter((item) => item.status === 'running').length,
    descendants: children.length,
    children,
    ...extra,
  });

/* ------------------------------------------------------------ 1. hiding rows */

test('a sub-session row is hidden by parent_id or by kind', () => {
  assert.equal(isSubagentSession({ id: 'a', parent_id: 'ses_parent' }), true);
  assert.equal(isSubagentSession({ id: 'b', kind: 'subagent' }), true);
  assert.equal(isSubagentSession({ id: 'c', parent_id: '' }), false);
  assert.equal(isSubagentSession({ id: 'd', kind: 'root', parent_id: null }), false);
  // The old wire spellings must not smuggle a child back into the timeline.
  assert.equal(isSubagentSession({ id: 'e', parent_id: 42 }), false);
  assert.equal(isSubagentSession({ id: 'f', kind: 'root' }), false);
  // Totality: garbage in, `false` out (never a throw).
  assert.equal(isSubagentSession(null), false);
  assert.equal(isSubagentSession(undefined), false);
  assert.equal(parentIdOf({ parent_id: 'ses_parent' }), 'ses_parent');
  assert.equal(parentIdOf({}), null);

  const rows = [
    { id: 'root-1', updated_at: '2026-12-03T10:00:00.000Z' },
    { id: 'child-1', parent_id: 'root-1' },
    { id: 'root-2', kind: 'root' },
    { id: 'child-2', kind: 'subagent' },
  ];
  const { roots, children } = splitSessionRows(rows);
  assert.deepEqual(
    roots.map((row) => row.id),
    ['root-1', 'root-2'],
  );
  assert.deepEqual(
    children.map((row) => row.id),
    ['child-1', 'child-2'],
  );
});

/* ----------------------------------------------------------------- 2. badges */

test('the badge shows for 2 subagents and never for 0', () => {
  const none = subagentSummaryOf({
    id: 'ses_zero',
    subagent_summary: { total: 0, running: 0, descendants: 0, children: [] },
  });
  assert.equal(none, null, 'total: 0 must render nothing at all');

  const two = subagentSummaryOf({
    id: 'ses_two',
    subagent_summary: {
      total: 2,
      running: 1,
      descendants: 2,
      children: [child('a'), child('b', { status: 'running', finished_at: null })],
    },
  });
  assert.equal(two.total, 2);
  assert.equal(two.running, 1);
  assert.equal(subagentCopy().badge(two.total), '↳ 2 个子代理');
  assert.equal(subagentCopy().badge(1), '↳ 1 个子代理');
  // The aria label carries the running count so a screen reader hears it too.
  assert.match(subagentCopy().badgeAria(2, 1), /2 个子代理/);
  assert.match(subagentCopy().badgeAria(2, 1), /1 个运行中/);

  // Children listed but no `total`: the list is authoritative about the count.
  const derived = subagentSummaryOf({
    subagent_summary: { children: [child('x'), child('y')] },
  });
  assert.equal(derived.total, 2);
  assert.equal(derived.descendants, 2);
});

/* ---------------------------------------------------------- 3. inline list */

test('the inline list stops at five rows and offers 查看全部', () => {
  const eight = summaryOf(Array.from({ length: 8 }, (_, index) => child(`c${index}`)));
  assert.equal(INLINE_CHILD_LIMIT, 5);
  assert.equal(inlineChildList(eight).length, 5);
  assert.deepEqual(
    inlineChildList(eight).map((item) => item.id),
    ['c0', 'c1', 'c2', 'c3', 'c4'],
  );
  assert.equal(hasOverflowChildren(eight), true);
  assert.equal(subagentCopy().viewAll(8), '查看全部 8 个…');

  // Search hits are pulled to the front of the sample, then the cap applies.
  const [first] = inlineChildList(eight, ['c6']);
  assert.equal(first.id, 'c6');
  assert.equal(inlineChildList(eight, ['c6']).length, 5);

  // Exactly five is not an overflow; three certainly is not.
  const five = summaryOf(Array.from({ length: 5 }, (_, index) => child(`d${index}`)));
  assert.equal(hasOverflowChildren(five), false);
  const three = summaryOf([child('e1'), child('e2'), child('e3')]);
  assert.equal(inlineChildList(three).length, 3);
  assert.equal(hasOverflowChildren(three), false);
});

/* ------------------------------------------------------- 4. old-service path */

test('a service without the new fields renders nothing and never throws', () => {
  const legacy = { id: 'ses_legacy', title: '老服务', status: 'idle' };
  assert.equal(subagentSummaryOf(legacy), null);
  assert.equal(isSubagentSession(legacy), false);

  assert.equal(parseSubagentSummary(undefined), null);
  assert.equal(parseSubagentSummary('nope'), null);
  assert.equal(parseSubagentSummary({ total: 0 }), null);
  assert.equal(parseSubagentSummary({ children: null }), null);
  assert.deepEqual(parseChildrenResponse(undefined), []);
  assert.deepEqual(parseChildrenResponse({ items: [] }), []);
  assert.equal(parseSubagentChild({}), null);

  // `parent_id` without a summary: the row is still hidden, the parent shows no
  // badge (no broken 「↳ 0」 and no clickable fold with nothing inside).
  const orphan = { id: 'ses_child', parent_id: 'ses_ghost' };
  assert.equal(isSubagentSession(orphan), true);
  assert.equal(subagentSummaryOf({ id: 'ses_ghost' }), null);
});

/* --------------------------------------------------------- 5. mock fixture */

test('the ?mock=1 fixture carries 3 parents with 3 / 1 / 0 subagents', async () => {
  const source = await readFile(path.join(webDir, 'src/lib/mock.ts'), 'utf8');

  assert.match(source, /private seedSubagents\(\): void/, 'the demo fixture must exist');
  assert.match(source, /this\.seedSubagents\(\);/, 'and it must be called from the constructor');

  const start = source.indexOf("seedParent('ses_demo_fanout'");
  const next = source.indexOf("seedParent('ses_demo_single'");
  assert.ok(start > 0 && next > start, 'the 3-subagent parent block must be locatable');
  const fanout = source.slice(start, next);
  const childIds = [...fanout.matchAll(/id: '(ses_demo_fanout_[a-z]+)'/g)].map((match) => match[1]);
  assert.equal(childIds.length, 3, `expected 3 children, got ${JSON.stringify(childIds)}`);
  assert.equal((fanout.match(/status: 'running'/g) ?? []).length, 1, 'exactly one is running');
  assert.match(fanout, /finished_at: null/, 'the running child has no end time');

  assert.match(source, /seedParent\('ses_demo_single'/);
  assert.match(source, /seedParent\('ses_demo_solo'/);

  // Child rows must be real sessions with `parent_id`, so the client-side hide
  // is exercised by `?mock=1` (the mock does not filter /api/sessions).
  assert.match(source, /parent_id: id,/);
  assert.match(source, /kind: 'subagent',/);

  // And the sheet's endpoint must answer, or 「查看全部」 is a dead end.
  assert.match(source, /action === 'children'/);
});

/* ----------------------------------------------------- 6. missing summary */

test('a child without a summary renders meta without a duration and loses nothing', () => {
  const bare = {
    id: 'ses_child',
    label: 'review',
    status: 'running',
    started_at: null,
    finished_at: null,
    tool_calls: 0,
    tokens: 0,
  };
  assert.equal(childElapsedMs(bare), null);
  assert.equal(subagentCopy().meta(bare), '0 次工具 · 0 tokens');
  assert.equal(subagentCopy().startedAt(bare), '');
  assert.equal(statusDotClass('running'), 'dot-running');
  assert.equal(statusDotClass('error'), 'dot-error');
  assert.equal(statusDotClass('done'), 'dot-idle');

  // The running row ticks: elapsed is `now - started_at`, formatted for the row.
  const running = child('ses_live', { status: 'running', finished_at: null });
  const now = Date.parse('2026-12-03T10:00:42.000Z');
  assert.equal(childElapsedMs(running, now), 42_000);
  assert.equal(formatSpan(42_000), '42s');
  assert.equal(formatSpan(95_000), '1m 35s');
  assert.equal(formatTokenCount(8120), '8.1k');
  assert.match(subagentCopy().meta(running, now), /42s · 3 次工具 · 1.2k tokens/);
});

/* ------------------------------------------------------------- 7. copy flip */

test('the copy table flips with the language switch', () => {
  try {
    setLang('en');
    assert.equal(subagentCopy().badge(3), '↳ 3 subagents');
    assert.equal(subagentCopy().badge(1), '↳ 1 subagent');
    assert.equal(subagentCopy().viewAll(7), 'View all 7…');
    assert.equal(subagentCopy().status('running'), 'Running');
  } finally {
    setLang('zh');
  }
  assert.equal(subagentCopy().badge(3), '↳ 3 个子代理');
  assert.equal(subagentCopy().status('running'), '运行中');
  // `summaryFromChildren` is the fixture helper the mock uses.
  assert.equal(summaryFromChildren([]), null);
  assert.equal(summaryFromChildren([child('z')]).total, 1);
});
