#!/usr/bin/env node
/**
 * Session timeline: day grouping + keyset paging.
 *
 *   node apps/mobile/scripts/session-groups.test.mjs
 *
 * `src/sessions/grouping.ts` and `src/sessions/paging.ts` have no imports, so
 * node's type stripping loads them directly — no tsc temp build.
 *
 * Pinned here:
 *  - 今天 / 昨天 / YYYY-MM-DD use the *local* calendar day of `updated_at`
 *    (including a cross-year "yesterday" and an unparseable timestamp);
 *  - empty days are omitted, rows are newest first;
 *  - 置顶 renders before 今天 and a pinned row never repeats in a day group;
 *  - a page never re-adds a known id and `has_more=false` (or a missing
 *    cursor) ends the list, so a 700-row history cannot loop.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const { dayKind, filterSessionsByTitle, groupSessionsByDay, localDayKey } = await import(
  pathToFileURL(path.join(srcDir, 'sessions', 'grouping.ts')).href
);
const { mergeSessionPage, resetFromPage } = await import(
  pathToFileURL(path.join(srcDir, 'sessions', 'paging.ts')).href
);

const at = (year, month, day, hour = 12, minute = 0) =>
  new Date(year, month - 1, day, hour, minute, 0, 0).toISOString();

const row = (id, updatedAt, extra = {}) => ({
  id,
  title: extra.title ?? id,
  updated_at: updatedAt,
  created_at: updatedAt,
  pinned_at: extra.pinned_at ?? null,
  status: 'idle',
});

const byKey = (sections) => Object.fromEntries(sections.map((section) => [section.key, section]));

test('today / yesterday / explicit day use the local calendar', () => {
  const now = new Date(2026, 11, 3, 10, 0);
  assert.equal(localDayKey(now), '2026-12-03');
  assert.deepEqual(dayKind(at(2026, 12, 3, 9, 58), now), { kind: 'today', day: '2026-12-03' });
  assert.deepEqual(dayKind(at(2026, 12, 2, 18, 40), now), { kind: 'yesterday', day: '2026-12-02' });
  assert.deepEqual(dayKind(at(2026, 12, 1, 16, 11), now), { kind: 'date', day: '2026-12-01' });
});

test('23:30 is that day, not "today", when the clock just crossed midnight', () => {
  const now = new Date(2026, 11, 3, 0, 10);
  assert.equal(dayKind(at(2026, 12, 2, 23, 30), now).kind, 'yesterday');
  const nextYear = new Date(2026, 0, 1, 0, 30);
  // Cross-year: 31 Dec 2025 is still "yesterday" on 1 Jan 2026.
  assert.deepEqual(dayKind(at(2025, 12, 31, 23, 30), nextYear), {
    kind: 'yesterday',
    day: '2025-12-31',
  });
});

test('bad timestamps land in the trailing unknown section instead of vanishing', () => {
  const now = new Date(2026, 11, 3, 10, 0);
  const sections = groupSessionsByDay(
    [
      row('ok', at(2026, 12, 3, 9, 0)),
      row('bad', 'not-a-date'),
      row('missing', null),
    ],
    [],
    now,
  );
  assert.deepEqual(sections.map((section) => section.key), ['day:2026-12-03', 'unknown']);
  assert.deepEqual(sections[1].data.map((item) => item.id), ['missing', 'bad']);
});

test('groups are newest first, empty days are omitted, ties break on id desc', () => {
  const now = new Date(2026, 11, 3, 10, 0);
  const sections = groupSessionsByDay(
    [
      row('old', at(2026, 11, 30, 8, 0)),
      row('today-b', at(2026, 12, 3, 9, 0)),
      row('today-a', at(2026, 12, 3, 9, 0)),
      row('yesterday', at(2026, 12, 2, 18, 0)),
    ],
    [],
    now,
  );
  assert.deepEqual(sections.map((section) => section.key), [
    'day:2026-12-03',
    'day:2026-12-02',
    'day:2026-11-30',
  ]);
  assert.deepEqual(sections[0].data.map((item) => item.id), ['today-b', 'today-a']);
  assert.equal(sections[1].kind, 'yesterday');
  assert.equal(sections[2].date, '2026-11-30');
});

test('pinned renders before today and never repeats inside a day group', () => {
  const now = new Date(2026, 11, 3, 10, 0);
  const pinned = [
    row('pin-new', at(2026, 12, 3, 9, 30), { pinned_at: at(2026, 12, 3, 9, 40) }),
    row('pin-old', at(2026, 12, 1, 9, 30), { pinned_at: at(2026, 12, 2, 8, 0) }),
  ];
  const sections = groupSessionsByDay(
    [
      row('today', at(2026, 12, 3, 9, 0)),
      ...pinned,
      row('pin-new', at(2026, 12, 3, 9, 30), { pinned_at: at(2026, 12, 3, 9, 40) }),
    ],
    pinned,
    now,
  );
  assert.equal(sections[0].key, 'pinned');
  assert.equal(sections[0].kind, 'pinned');
  assert.deepEqual(sections[0].data.map((item) => item.id), ['pin-new', 'pin-old']);
  const dayIds = sections
    .filter((section) => section.kind !== 'pinned')
    .flatMap((section) => section.data.map((item) => item.id));
  assert.deepEqual(dayIds, ['today']);
});

test('duplicate ids are rendered once (first copy wins)', () => {
  const now = new Date(2026, 11, 3, 10, 0);
  const sections = groupSessionsByDay(
    [
      row('a', at(2026, 12, 3, 9, 0), { title: 'first' }),
      row('a', at(2026, 12, 3, 9, 0), { title: 'second' }),
    ],
    [],
    now,
  );
  assert.equal(sections[0].data.length, 1);
  assert.equal(sections[0].data[0].title, 'first');
});

test('local title search is case-insensitive and falls back to the id', () => {
  const rows = [row('ses_1', at(2026, 12, 3), { title: 'N93 Web 队列' }), row('ses_2', at(2026, 12, 2))];
  assert.deepEqual(filterSessionsByTitle(rows, 'n93').map((item) => item.id), ['ses_1']);
  assert.deepEqual(filterSessionsByTitle(rows, 'SES_2').map((item) => item.id), ['ses_2']);
  assert.equal(filterSessionsByTitle(rows, '   ').length, 2);
  assert.equal(filterSessionsByTitle(rows, 'nothing').length, 0);
});

/* ------------------------------------------------------------------ paging */

test('a page drops ids already loaded and duplicates inside the page', () => {
  const page = {
    items: [row('c', at(2026, 12, 1)), row('a', at(2026, 12, 3)), row('a', at(2026, 12, 3))],
    hasMore: true,
    nextBefore: 'cursor-2',
  };
  const merged = mergeSessionPage(page, ['a', 'b']);
  assert.deepEqual(merged.fresh.map((item) => item.id), ['c']);
  assert.equal(merged.cursor, 'cursor-2');
  assert.equal(merged.hasMore, true);
});

test('has_more=false or a missing cursor ends the list (no looping)', () => {
  assert.deepEqual(
    mergeSessionPage({ items: [row('a', at(2026, 12, 3))], hasMore: false, nextBefore: 'x' }, []),
    { fresh: [row('a', at(2026, 12, 3))], hasMore: false, cursor: 'x' },
  );
  assert.equal(
    mergeSessionPage({ items: [row('a', at(2026, 12, 3))], hasMore: true, nextBefore: null }, [])
      .hasMore,
    false,
  );
  assert.equal(
    mergeSessionPage({ items: [], hasMore: true, nextBefore: 'x' }, []).hasMore,
    false,
  );
  assert.equal(mergeSessionPage(undefined, []).hasMore, false);
});

test('walking a 700-row history reaches has_more=false with unique ids', () => {
  const total = 721;
  const rows = Array.from({ length: total }, (_, index) =>
    row(`s${String(index).padStart(4, '0')}`, new Date(2026, 11, 3, 10, 0, 0).toISOString()),
  );
  const all = [];
  let cursor = null;
  let guard = 0;
  for (;;) {
    guard += 1;
    assert.ok(guard <= 40, 'paging must terminate');
    const start = cursor === null ? 0 : Number(cursor);
    const items = rows.slice(start, start + 30);
    const next = start + items.length < total ? String(start + items.length) : null;
    const merged = mergeSessionPage(
      { items, hasMore: next !== null, nextBefore: next },
      all.map((item) => item.id),
    );
    all.push(...merged.fresh);
    cursor = merged.cursor;
    if (!merged.hasMore) break;
  }
  assert.equal(all.length, total);
  assert.equal(new Set(all.map((item) => item.id)).size, total);
  assert.equal(guard, Math.ceil(total / 30));
});

test('resetFromPage returns the whole first page plus its cursor', () => {
  const page = { items: [row('a', at(2026, 12, 3))], hasMore: true, nextBefore: 'n1' };
  const reset = resetFromPage(page);
  assert.equal(reset.fresh.length, 1);
  assert.equal(reset.cursor, 'n1');
  assert.equal(reset.hasMore, true);
});
