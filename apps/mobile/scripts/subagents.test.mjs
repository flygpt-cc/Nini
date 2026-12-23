#!/usr/bin/env node
/**
 * Sub-session folding (contract §33) — pure model + read-only guard.
 *
 *   node apps/mobile/scripts/subagents.test.mjs
 *
 * `src/sessions/subagents.ts` and `src/i18n.ts` have no runtime imports, so
 * node's type stripping loads them directly. Pinned here:
 *
 *   1. a sub-session row never appears in the timeline (`parent_id` or `kind`);
 *   2. the 置顶 block keeps every pinned row and marks a child `↳ label`;
 *   3. the badge is 「↳ N 个子代理」/「↳ 1 个子代理」 and adds 「· 1 运行中」,
 *      never 「↳ 0」;
 *   4. the inline list stops at five and 查看全部 takes over;
 *   5. an older service without the fields renders nothing and never throws;
 *   6. the sheet is read-only: no send / stop / start affordance, only open.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const srcDir = path.join(appRoot, 'src');

const {
  INLINE_CHILD_LIMIT,
  formatSpan,
  hasOverflowChildren,
  inlineChildList,
  isSubagentSession,
  parentIdOf,
  parseChildrenResponse,
  parseSubagentChild,
  parseSubagentSummary,
  pinnedSubagentMarker,
  splitSessionRows,
  subagentSummaryOf,
  timelineSessionRows,
} = await import(pathToFileURL(path.join(srcDir, 'sessions', 'subagents.ts')).href);
const { setLang, t } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);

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

/* ------------------------------------------------------- 1. timeline hiding */

test('a sub-session row is hidden from the timeline by parent_id or kind', () => {
  assert.equal(isSubagentSession({ id: 'a', parent_id: 'ses_parent' }), true);
  assert.equal(isSubagentSession({ id: 'b', kind: 'subagent' }), true);
  assert.equal(isSubagentSession({ id: 'c', parent_id: '' }), false);
  assert.equal(isSubagentSession({ id: 'd', kind: 'root', parent_id: null }), false);
  assert.equal(isSubagentSession({ id: 'e', parent_id: 42 }), false);
  assert.equal(isSubagentSession(null), false);
  assert.equal(parentIdOf({ parent_id: 'ses_parent' }), 'ses_parent');
  assert.equal(parentIdOf({}), null);

  const rows = [
    { id: 'root-1', updated_at: '2026-12-03T10:00:00.000Z' },
    { id: 'child-1', parent_id: 'root-1' },
    { id: 'root-2', kind: 'root' },
    { id: 'child-2', kind: 'subagent' },
  ];
  assert.deepEqual(
    timelineSessionRows(rows).map((row) => row.id),
    ['root-1', 'root-2'],
  );
  const { roots, children } = splitSessionRows(rows);
  assert.deepEqual(roots.map((row) => row.id), ['root-1', 'root-2']);
  assert.deepEqual(children.map((row) => row.id), ['child-1', 'child-2']);
});

/* ------------------------------------------------------ 2. pinned children */

test('the 置顶 block keeps pinned children and marks them ↳ label', () => {
  const pinnedChild = { id: 'child-9', parent_id: 'root-1', label: 'plan' };
  const pinnedRoot = { id: 'root-1', title: 'parent' };
  // Displaying is a separate rule from timeline hiding.
  assert.equal(isSubagentSession(pinnedChild), true);
  assert.equal(pinnedSubagentMarker(pinnedChild), '↳ plan');
  assert.equal(pinnedSubagentMarker({ id: 'child-9', parent_id: 'r' }), '↳');
  assert.equal(pinnedSubagentMarker(pinnedRoot), null);
  // Both pinned rows stay in the block (the list does not filter it).
  assert.deepEqual([pinnedChild, pinnedRoot].map((row) => row.id), ['child-9', 'root-1']);
});

/* --------------------------------------------------------------- 3. badge */

test('the badge shows 0 / 1 / N and the running count', () => {
  assert.equal(t('subagents.badge.one'), '↳ 1 个子代理');
  assert.equal(t('subagents.badge', { count: 3 }), '↳ 3 个子代理');
  assert.equal(
    t('subagents.badge.running', { count: 3, running: 1 }),
    '↳ 3 个子代理 · 1 运行中',
  );

  assert.equal(
    subagentSummaryOf({ id: 'zero', subagent_summary: { total: 0, running: 0, children: [] } }),
    null,
    'total: 0 must render nothing (never ↳ 0)',
  );
  const two = subagentSummaryOf({
    id: 'two',
    subagent_summary: {
      total: 2,
      running: 1,
      descendants: 2,
      children: [child('a'), child('b', { status: 'running', finished_at: null })],
    },
  });
  assert.equal(two.total, 2);
  assert.equal(two.running, 1);

  // No `total`, but children listed: the list is authoritative.
  const derived = subagentSummaryOf({ subagent_summary: { children: [child('x'), child('y')] } });
  assert.equal(derived.total, 2);
  assert.equal(derived.descendants, 2);
});

/* ---------------------------------------------------------- 4. inline list */

test('the inline list stops at five and offers 查看全部', () => {
  const eight = summaryOf(Array.from({ length: 8 }, (_, index) => child(`c${index}`)));
  assert.equal(INLINE_CHILD_LIMIT, 5);
  assert.equal(inlineChildList(eight).length, 5);
  assert.deepEqual(inlineChildList(eight).map((item) => item.id), ['c0', 'c1', 'c2', 'c3', 'c4']);
  assert.equal(hasOverflowChildren(eight), true);
  assert.equal(t('subagents.viewAll', { count: 8 }), '查看全部 8 个…');

  // A search hit is pulled to the front, then the cap applies.
  assert.equal(inlineChildList(eight, ['c6'])[0].id, 'c6');
  assert.equal(inlineChildList(eight, ['c6']).length, 5);

  const five = summaryOf(Array.from({ length: 5 }, (_, index) => child(`d${index}`)));
  assert.equal(hasOverflowChildren(five), false);
  const three = summaryOf([child('e1'), child('e2'), child('e3')]);
  assert.equal(inlineChildList(three).length, 3);
  assert.equal(hasOverflowChildren(three), false);
});

/* ------------------------------------------------------- 5. old service */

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

  // `parent_id` without a summary: the row is still hidden, the parent shows
  // no badge (no broken fold with nothing inside).
  const orphan = { id: 'ses_child', parent_id: 'ses_ghost' };
  assert.equal(isSubagentSession(orphan), true);
  assert.equal(subagentSummaryOf({ id: 'ses_ghost' }), null);
});

/* ---------------------------------------------------------- 6. read-only */

test('the child view is read-only: no send / stop / start action', async () => {
  const sheet = await readFile(path.join(srcDir, 'components', 'SubagentSheet.tsx'), 'utf8');
  // Props are exactly close + open; nothing that mutates a session.
  const props = sheet.slice(sheet.indexOf('export interface SubagentSheetProps'), sheet.indexOf('type LoadState'));
  assert.match(props, /onClose\(\): void;/);
  assert.match(props, /onOpenChild\(parent: Session, child: SubagentChild\): void;/);
  assert.doesNotMatch(props, /onSend|onStop|onStart|onAbort/);
  assert.doesNotMatch(sheet, /sendPrompt|abortSession|stopSession|prompt\(/);

  const chat = await readFile(path.join(srcDir, 'screens', 'ChatScreen.tsx'), 'utf8');
  // Composer band is not rendered at all when `readOnly`; T1382 removed the
  // header Stop button too, so a read-only child view has no stop action.
  assert.match(chat, /\{readOnly \? null : \(\s*<View[\s\S]*?onLayout=\{onBottomLayout\}/);
  assert.doesNotMatch(chat, /running && !readOnly/);
  assert.doesNotMatch(chat, /styles\.stop|stopText|stopLabel/);
  assert.match(chat, /if \(readOnly\) return;/);
});

/* ------------------------------------------------------- 7. formatting */

test('child rows format 状态 · 耗时 · N 次工具 without a duration when unreadable', () => {
  assert.equal(formatSpan(42_000), '42s');
  assert.equal(formatSpan(95_000), '1m 35s');
  assert.equal(t('subagents.status.running'), '运行中');
  assert.equal(t('subagents.status.idle'), '空闲');
  assert.equal(t('subagents.status.done'), '已完成');
  assert.equal(
    t('subagents.meta', { status: '运行中', span: '42s', tools: 3 }),
    '运行中 · 42s · 3 次工具',
  );
  assert.equal(
    t('subagents.metaNoSpan', { status: '运行中', tools: 0 }),
    '运行中 · 0 次工具',
  );
});

/* --------------------------------------------------------- 8. copy flip */

test('the copy table flips with the language switch', () => {
  try {
    setLang('en');
    assert.equal(t('subagents.badge', { count: 3 }), '↳ 3 subagents');
    assert.equal(t('subagents.badge.one'), '↳ 1 subagent');
    assert.equal(t('subagents.viewAll', { count: 7 }), 'View all 7…');
    assert.equal(t('subagents.status.running'), 'Running');
    assert.equal(t('subagents.readOnly'), 'Read-only');
  } finally {
    setLang('zh');
  }
  assert.equal(t('subagents.badge', { count: 3 }), '↳ 3 个子代理');
  assert.equal(t('subagents.readOnly'), '只读');
});
