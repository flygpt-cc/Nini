#!/usr/bin/env node
/**
 * Session pinning (contract §32) — pure logic, no browser.
 *
 *   node apps/web/scripts/session-pin.test.mjs
 *
 * Covers the three ways a pin can go wrong on the client:
 *
 *   1. grouping: the `pinned[]` block renders above `今天`, `pinned_at DESC`,
 *      and a pinned row never appears twice (same id in `pinned[]` and `items`,
 *      or a >50 overflow pin that the service leaves in `items`);
 *   2. optimistic move: pin/unpin update the block + `pinned_at` immediately and
 *      rolling back with the previous lists restores them byte-for-byte;
 *   3. unpin puts the row back on the timeline at its `updated_at` position
 *      (never at the top), and an event with `pinned_at: null` drops it from
 *      the block.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [
    path.join(webDir, 'src/lib/sessionPin.ts'),
    path.join(webDir, 'src/lib/sessionGroups.ts'),
    path.join(webDir, 'src/lib/i18n.ts'),
    path.join(webDir, 'src/store/events.ts'),
  ],
  'nini-session-pin-',
);
const { groupSessionList, groupSessions, isPinnedSession } =
  await build.load('lib/sessionGroups.js');
const {
  applyPinIntent,
  applyPinPage,
  insertByUpdatedAt,
  pinListAfterUpdate,
  pinIdsOf,
  reconcilePinList,
  sortPinned,
} = await build.load('lib/sessionPin.js');
const { applyEvent } = await build.load('store/events.js');

const NOW = new Date(2026, 11, 3, 12, 0, 0);
const at = (day, hours, minutes = 0) => new Date(2026, 11, day, hours, minutes, 0).toISOString();

const row = (id, updated_at, extra = {}) => ({
  id,
  title: `会话 ${id}`,
  updated_at,
  pinned_at: null,
  ...extra,
});

/** The drawer's view: [group key, ids]. */
const shape = (groups) => groups.map((group) => [group.key, group.items.map((item) => item.id)]);

test('the pin block renders above 今天 and follows pinned_at DESC', () => {
  const groups = groupSessionList({
    pinned: [
      row('p_new', at(2, 9, 0), { pinned_at: '2026-12-03T10:00:00.000Z' }),
      row('p_old', at(1, 9, 0), { pinned_at: '2026-12-01T10:00:00.000Z' }),
    ],
    items: [row('today', at(3, 9, 0)), row('yesterday', at(2, 8, 0))],
    now: NOW,
  });
  assert.deepEqual(shape(groups), [
    ['pinned', ['p_new', 'p_old']],
    ['2026-12-03', ['today']],
    ['2026-12-02', ['yesterday']],
  ]);
  assert.equal(groups[0].label, '置顶');
});

test('a pinned block row renders even when its pinned_at is missing', () => {
  // 用户反馈（2026-12-10）：切换会话后顶部会话忽然不见。根因是 snapshot 曾把
  // pinned_at 回成 null，块里的行被 sortPinned 过滤掉、时间线又按“已在块里”
  // 去重，于是整行消失。块成员资格本身是权威的，缺 pinned_at 也要渲染。
  const nullPin = row('null_pin', at(2, 9, 0));
  const groups = groupSessionList({
    pinned: [nullPin],
    items: [nullPin, row('today', at(3, 9, 0))],
    now: NOW,
  });
  assert.deepEqual(shape(groups), [
    ['pinned', ['null_pin']],
    ['2026-12-03', ['today']],
  ]);
});

test('an id in both pinned[] and items renders once, in the pin group', () => {
  // A pre-§32 service (or a cached page) can hand the row over twice.
  const both = row('dup', at(3, 9, 0), { pinned_at: '2026-12-03T10:00:00.000Z' });
  const groups = groupSessionList({
    pinned: [both],
    items: [both, row('plain', at(3, 8, 0))],
    now: NOW,
  });
  const ids = groups.flatMap((group) => group.items.map((item) => item.id));
  assert.deepEqual(ids, ['dup', 'plain']);
  assert.deepEqual(shape(groups)[0], ['pinned', ['dup']]);
  assert.deepEqual(shape(groups)[1], ['2026-12-03', ['plain']]);
});

test('a >50 overflow pin (only in items) joins the pin group, not the timeline', () => {
  const overflow = row('overflow', at(3, 7, 0), { pinned_at: '2026-12-03T11:00:00.000Z' });
  const groups = groupSessionList({
    pinned: [row('blocked', at(2, 9, 0), { pinned_at: '2026-12-03T10:00:00.000Z' })],
    items: [overflow, row('plain', at(3, 9, 0))],
    now: NOW,
  });
  assert.deepEqual(shape(groups), [
    ['pinned', ['overflow', 'blocked']],
    ['2026-12-03', ['plain']],
  ]);
});

test('unpinning puts the row back at its updated_at position on the timeline', () => {
  const items = [row('a', at(3, 10, 0)), row('b', at(3, 9, 0)), row('c', at(3, 8, 0))];
  // b is pinned, so the service leaves it out of `items` and lists it in `pinned`.
  const pinnedView = groupSessionList({
    pinned: [row('b', at(3, 9, 0), { pinned_at: '2026-12-03T11:00:00.000Z' })],
    items: [items[0], items[2]],
    now: NOW,
  });
  assert.deepEqual(shape(pinnedView), [
    ['pinned', ['b']],
    ['2026-12-03', ['a', 'c']],
  ]);

  // Unpinned: the service answers `pinned: []` and b is back in items, so the
  // timeline — not the pin group — must own the order a · b · c.
  const timelineView = groupSessionList({
    pinned: [],
    items: [items[0], row('b', at(3, 9, 0)), items[2]],
    now: NOW,
  });
  assert.deepEqual(shape(timelineView), [['2026-12-03', ['a', 'b', 'c']]]);
});

test('optimistic pin: id first in the block and pinned_at stamped', () => {
  const sessions = {
    a: row('a', at(3, 10, 0)),
    b: row('b', at(3, 9, 0)),
  };
  const next = applyPinIntent({ sessions, pinnedIds: [] }, 'b', '2026-12-03T12:00:01.000Z');
  assert.deepEqual(next.pinnedIds, ['b']);
  assert.equal(next.sessions.b.pinned_at, '2026-12-03T12:00:01.000Z');
  assert.equal(next.sessions.a.pinned_at, null);

  const second = applyPinIntent(next, 'a', '2026-12-03T12:00:02.000Z');
  assert.deepEqual(second.pinnedIds, ['a', 'b']);
});

test('optimistic rollback restores the previous session row and block', () => {
  const before = {
    sessions: {
      a: row('a', at(3, 10, 0)),
      b: row('b', at(3, 9, 0), { pinned_at: '2026-12-02T08:00:00.000Z' }),
    },
    pinnedIds: ['b'],
  };
  // A *failed* unpin: optimistically clear `b`, then put the previous lists back.
  const optimistic = applyPinIntent(before, 'b', null);
  assert.deepEqual(optimistic.pinnedIds, []);
  assert.equal(optimistic.sessions.b.pinned_at, null);

  const rolledBack = {
    sessions: { ...optimistic.sessions, b: before.sessions.b },
    pinnedIds: before.pinnedIds,
  };
  assert.deepEqual(rolledBack, before);

  // Same for a failed pin of `a`.
  const pinAttempt = applyPinIntent(before, 'a', '2026-12-03T12:00:03.000Z');
  assert.deepEqual(pinAttempt.pinnedIds, ['a', 'b']);
  const undo = { ...pinAttempt.sessions, a: before.sessions.a };
  assert.deepEqual(pinListAfterUpdate(before.pinnedIds, undo), ['b']);
});

test('a session.updated with pinned_at:null drops the row from the block', () => {
  const sessions = {
    a: row('a', at(3, 10, 0), { pinned_at: '2026-12-03T09:00:00.000Z' }),
    b: row('b', at(3, 9, 0), { pinned_at: '2026-12-03T10:00:00.000Z' }),
  };
  assert.deepEqual(pinListAfterUpdate(['a', 'b'], sessions), ['b', 'a']);
  const unpinned = { ...sessions, a: { ...sessions.a, pinned_at: null } };
  assert.deepEqual(pinListAfterUpdate(['a', 'b'], unpinned), ['b']);
});

test('pinned_at is authoritative over the legacy `pinned` flag', () => {
  assert.equal(isPinnedSession({ updated_at: at(3, 9, 0), pinned_at: null, pinned: true }), false);
  assert.equal(
    isPinnedSession({ updated_at: at(3, 9, 0), pinned_at: '2026-12-03T09:00:00.000Z' }),
    true,
  );
  // Rows that only carry the legacy flag (pre-§32 wire) are still honoured.
  assert.equal(isPinnedSession({ updated_at: at(3, 9, 0), pinned: true }), true);
  assert.equal(isPinnedSession({ updated_at: at(3, 9, 0) }), false);
  // `groupSessions` keeps its own lifting behaviour for plain callers.
  const groups = groupSessions(
    [row('today', at(3, 9, 0)), { ...row('pin', at(2, 9, 0)), pinned: true, pinned_at: undefined }],
    { now: NOW },
  );
  assert.deepEqual(shape(groups), [
    ['pinned', ['pin']],
    ['2026-12-03', ['today']],
  ]);
});

test('pinIdsOf keeps service order and drops duplicates', () => {
  assert.deepEqual(pinIdsOf([{ id: 'b' }, { id: 'a' }, { id: 'b' }]), ['b', 'a']);
});

test('sortPinned ignores unpinned rows and orders by pinned_at DESC', () => {
  assert.deepEqual(
    sortPinned([
      row('x', at(3, 9, 0)),
      row('old', at(1, 9, 0), { pinned_at: '2026-12-01T09:00:00.000Z' }),
      row('new', at(2, 9, 0), { pinned_at: '2026-12-03T09:00:00.000Z' }),
    ]).map((item) => item.id),
    ['new', 'old'],
  );
});

test('insertByUpdatedAt puts a revived row mid-list and is idempotent', () => {
  const sessions = {
    a: row('a', at(3, 10, 0)),
    b: row('b', at(3, 9, 0)),
    c: row('c', at(3, 8, 0)),
  };
  assert.deepEqual(insertByUpdatedAt(['a', 'c'], sessions, 'b'), ['a', 'b', 'c']);
  assert.deepEqual(insertByUpdatedAt(['a', 'b', 'c'], sessions, 'b'), ['a', 'b', 'c']);
  assert.deepEqual(insertByUpdatedAt(['a', 'b'], sessions, 'c'), ['a', 'b', 'c']);
});

/* ------------------- stale list response vs local pin intent (R1/R2/R3) ---- */

const LOCAL_PIN = '2026-12-03T12:00:05.000Z';

/**
 * Local state after the user pinned `b`: `pinnedIds` has it and its row carries
 * the instant. A list request sent *before* that intent is `requestVersion` 4;
 * the pin bumped the store to 5, so the response that lands now is stale.
 */
const pinnedCurrent = () => ({
  sessions: {
    a: row('a', at(3, 9, 0)),
    b: row('b', at(3, 8, 0), { pinned_at: LOCAL_PIN }),
  },
  pinnedIds: ['b'],
});

test('a stale page keeps the pin block and the locally pinned row (R2/R3)', () => {
  const current = pinnedCurrent();
  // The response is exactly what the old bug was fed: built before the pin, so
  // `b` is still in `items` with `pinned_at: null` and `pinned[]` is empty.
  const page = {
    items: [row('a', at(3, 9, 0)), row('b', at(3, 8, 0))],
    pinned: [],
  };
  assert.equal(page.items[1].pinned_at, null, 'the response really would clear it');

  const result = applyPinPage(current, page, 4, 5);

  // R2: the block is untouched — asserted exactly, so a later refresh cannot be
  // what "restores" it.
  assert.deepEqual(result.pinnedIds, ['b']);
  assert.equal(result.appliedPins, false);
  // R3: the row's pin instant survives the stale response.
  assert.equal(result.sessions.b.pinned_at, LOCAL_PIN);
  // The stale block's rows are not smuggled back in either.
  assert.deepEqual(Object.keys(result.sessions).sort(), ['a', 'b']);
});

test('a stale page with other pinned rows cannot graft them onto the block', () => {
  const current = pinnedCurrent();
  const stray = row('stray', at(2, 9, 0), { pinned_at: '2026-12-02T10:00:00.000Z' });
  const result = applyPinPage(current, { items: [], pinned: [stray] }, 4, 5);
  assert.deepEqual(result.pinnedIds, ['b']);
  assert.equal(result.sessions.stray, undefined);
});

test('a missing pinned key keeps the block instead of inventing [] (R1)', () => {
  const current = pinnedCurrent();
  const page = { items: [row('a', at(3, 9, 0))] };
  assert.equal('pinned' in page, false);

  const result = applyPinPage(current, page, 5, 5);
  assert.deepEqual(result.pinnedIds, ['b'], 'absent is not empty');
  assert.equal(result.sessions.b.pinned_at, LOCAL_PIN);
  assert.equal(result.appliedPins, false);
});

test('a version-equal response applies a real unpin (cross-device)', () => {
  const current = pinnedCurrent();
  // This response was built *after* the unpin: `b` is back in `items` with
  // `pinned_at: null` and the block no longer lists it.
  const page = {
    items: [row('a', at(3, 9, 0)), row('b', at(3, 8, 0))],
    pinned: [],
  };
  const result = applyPinPage(current, page, 5, 5);
  assert.deepEqual(result.pinnedIds, []);
  assert.equal(result.appliedPins, true);
  assert.equal(result.sessions.b.pinned_at, null);
});

test('a session.updated event with pinned_at:null still drops the pin', () => {
  const current = pinnedCurrent();
  const state = {
    ...current,
    lastSeq: 8,
    sessionOrder: ['a', 'b'],
    pinVersion: 5,
  };
  const patch = applyEvent(state, {
    v: 1,
    seq: 9,
    ts: '2026-12-03T12:00:06.000Z',
    type: 'session.updated',
    // The authoritative event is not a list response: it always applies.
    data: { session: { ...row('b', at(3, 8, 0)), pinned_at: null } },
  });
  assert.deepEqual(patch.pinnedIds, []);
  assert.equal(patch.sessions.b.pinned_at, null);
});

/* --------------- the block follows the rows (T680: reconcilePinList) ------- */

/**
 * The reported bug: another client unpins `b`, so the row's `pinned_at` is
 * `null` locally and on the wire — while a block the client already held still
 * lists `b`. The row renders under 置顶 (the block decides the group) but its
 * row menu reads the row and offers 「置顶」, so a click posts the pin again.
 */

test('T680: a row with pinned_at:null leaves the block, a real pin stays', () => {
  const sessions = {
    pinned: row('pinned', at(3, 9, 0), { pinned_at: '2026-12-03T10:00:00.000Z' }),
    unpinned: row('unpinned', at(3, 8, 0), { pinned_at: null }),
  };
  // Memory said both were pinned; the rows say only one is.
  assert.deepEqual(reconcilePinList(['unpinned', 'pinned'], sessions), ['pinned']);
  // A truthy row joins even when the block never learned it (an overflow pin).
  assert.deepEqual(reconcilePinList([], sessions), ['pinned']);
  // An id with no row cannot render ⇒ it is not in the block either.
  assert.deepEqual(reconcilePinList(['ghost', 'pinned'], sessions), ['pinned']);
});

test('T680: a missing pinned_at is unknown — membership is kept, never added', () => {
  const unknown = { id: 'x', updated_at: at(3, 9, 0) };
  assert.equal('pinned_at' in unknown, false, 'the row really carries no pin field');
  // A member stays a member: an absent field must not throw a real pin away.
  assert.deepEqual(reconcilePinList(['x'], { x: unknown }), ['x']);
  // …but it is not evidence *for* a pin either: a non-member is not added.
  assert.deepEqual(reconcilePinList([], { x: unknown }), []);
  // `null` is evidence of the opposite kind: not pinned, out.
  assert.deepEqual(reconcilePinList(['x'], { x: { ...unknown, pinned_at: null } }), []);
});

test('T680: rows the source never described keep membership via unknownPinnedIds', () => {
  // `parseSession` folds a missing key to `null` (contract §32 on the wire), so
  // the local read path has to hand the "no evidence" fact over explicitly.
  const parsed = row('x', at(3, 9, 0), { pinned_at: null });
  const unknown = new Set(['x']);
  assert.deepEqual(reconcilePinList(['x'], { x: parsed }, unknown), ['x']);
  assert.deepEqual(reconcilePinList([], { x: parsed }, unknown), []);
  // Without the evidence it is a plain "not pinned".
  assert.deepEqual(reconcilePinList(['x'], { x: parsed }), []);
});

test('T680: block order is pinned_at DESC, then updated_at DESC, then id', () => {
  const sessions = {
    older: row('older', at(3, 9, 0), { pinned_at: '2026-12-03T09:00:00.000Z' }),
    newest: row('newest', at(1, 9, 0), { pinned_at: '2026-12-03T11:00:00.000Z' }),
    // Same instant ⇒ the newer `updated_at` wins…
    tie_newer: row('tie_newer', at(3, 10, 0), { pinned_at: '2026-12-03T10:00:00.000Z' }),
    tie_older: row('tie_older', at(2, 10, 0), { pinned_at: '2026-12-03T10:00:00.000Z' }),
    // …then the id, ascending, so the order is total.
    same_b: row('same_b', at(3, 9, 0), { pinned_at: '2026-12-03T10:00:00.000Z' }),
    same_a: row('same_a', at(3, 9, 0), { pinned_at: '2026-12-03T10:00:00.000Z' }),
  };
  assert.deepEqual(reconcilePinList(Object.keys(sessions), sessions), [
    'newest',
    'tie_newer',
    // 10:00 tie: 12-03 09:00 rows outrank 12-02 10:00, and the identical pair
    // falls back to the id.
    'same_a',
    'same_b',
    'tie_older',
    'older',
  ]);
});

test('T680: the event path uses the same rule (pinListAfterUpdate)', () => {
  // Kept for the promise in the doc: a row whose `pinned_at` was cleared drops
  // out, and an unknown row (no field at all) keeps its membership.
  const pinned = row('p', at(3, 9, 0), { pinned_at: '2026-12-03T10:00:00.000Z' });
  const unknown = { id: 'u', updated_at: at(3, 8, 0) };
  assert.deepEqual(pinListAfterUpdate(['p', 'u'], { p: pinned, u: unknown }), ['p', 'u']);
  assert.deepEqual(pinListAfterUpdate(['u'], { u: unknown }), ['u']);
  assert.deepEqual(pinListAfterUpdate(['p'], { p: { ...pinned, pinned_at: null } }), []);
});
