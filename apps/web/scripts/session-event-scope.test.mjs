#!/usr/bin/env node
/**
 * T767 — **an event cannot put a row into a list it does not belong to.**
 *
 *   node apps/web/scripts/session-event-scope.test.mjs
 *
 * T758 fixed the list *pages*: a filtered view prunes every row outside its
 * `(project, agent)` pair. What it did not cover is the time **between** two
 * refreshes: `session.created` / `session.updated` used to insert any session
 * row straight into `sessions` + `sessionOrder`. On a multi-agent daemon that
 * made another agent's conversation flash into a filtered list until the next
 * first page pruned it — the 「过滤时好时坏」 family the user reported.
 *
 * The rule must be the T758 one (`sessionInScope`), so this test drives the
 * real reducer (`applyEvents`) with an explicit scope and pins down:
 *
 *   ① an in-scope `session.created` joins `sessionOrder`, an out-of-scope one
 *      does not;
 *   ② exception (a): an open conversation (`activeSessionId`) outside the scope
 *      keeps its row (the chat must not go blank) but never joins `sessionOrder`
 *      — nor the pin block;
 *   ③ exception (b): an optimistic create, whose `project_id` / `agent` the
 *      daemon has not filled yet, is not dropped by an event;
 *   ④ an unfiltered scope (`null` + `null`, and the pre-T767 two-argument call)
 *      keeps the old behaviour byte-for-byte — the single-agent daemon path.
 *
 * `events.ts` has extensionless relative imports, so this emits it with the
 * workspace `tsc` first (same harness as `store-reducer.test.mjs`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-event-scope-'));

const TSC = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
execFileSync(
  TSC,
  [
    path.join(webDir, 'src/store/events.ts'),
    '--outDir',
    outDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
    '--rootDir',
    repoRoot,
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const { applyEvents } = await import(
  pathToFileURL(path.join(outDir, 'apps/web/src/store/events.js')).href
);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

let seq = 0;
const envelope = (type, data) => ({
  v: 1,
  seq: ++seq,
  ts: new Date(2026, 11, 12, 10, 0, seq % 60).toISOString(),
  type,
  session: data.session?.id,
  data,
});

const baseState = () => ({
  lastSeq: 0,
  sessions: {},
  sessionOrder: [],
  pinnedIds: [],
  pinVersion: 0,
  activeSessionId: undefined,
  messages: {},
  messageById: {},
  parts: {},
  partById: {},
  permissions: [],
  historyLoaded: {},
  sending: {},
  fileVersion: 0,
  toasts: [],
});

/** Apply a batch under `scope` (omit to exercise the two-argument call). */
const apply = (state, events, scope) => {
  const { patch } = applyEvents(state, events, scope);
  return patch ? { ...state, ...patch } : state;
};

const row = (id, overrides = {}) => ({
  id,
  title: id,
  status: 'idle',
  created_at: '2026-12-12T09:00:00Z',
  updated_at: '2026-12-12T09:00:00Z',
  ...overrides,
});

const SCOPE_A = { project: 'proj_a', agent: 'agent_a' };

test('① an out-of-scope session.created never joins sessionOrder; an in-scope one does', () => {
  const state = apply(
    baseState(),
    [
      envelope('session.created', {
        session: row('ses_in', {
          project_id: 'proj_a',
          agent: 'agent_a',
          updated_at: '2026-12-12T09:10:00Z',
        }),
      }),
      // Newer `updated_at` so the buggy insert lands it at the head of the list.
      envelope('session.created', {
        session: row('ses_out', {
          project_id: 'proj_b',
          agent: 'agent_b',
          updated_at: '2026-12-12T09:20:00Z',
        }),
      }),
    ],
    SCOPE_A,
  );
  assert.ok(state.sessionOrder.includes('ses_in'), 'the in-scope row must be listed');
  assert.ok(
    !state.sessionOrder.includes('ses_out'),
    `the out-of-scope row must not be listed, got ${JSON.stringify(state.sessionOrder)}`,
  );
});

test('② the open conversation outside the scope keeps its row and stays out of both lists', () => {
  const open = row('ses_open', {
    title: 'before',
    project_id: 'proj_b',
    agent: 'agent_b',
    updated_at: '2026-12-12T09:05:00Z',
  });
  const start = {
    ...baseState(),
    sessions: { ses_open: open },
    // Filter change cleared the list but retained the open row (T758).
    sessionOrder: [],
    pinnedIds: [],
    activeSessionId: 'ses_open',
  };
  // An unpinned update: the buggy reducer re-inserted the open row into the
  // timeline, so this is the red assertion for `sessionOrder`.
  const unpinned = apply(
    start,
    [
      envelope('session.updated', {
        session: row('ses_open', {
          title: 'renamed',
          project_id: 'proj_b',
          agent: 'agent_b',
          updated_at: '2026-12-12T09:30:00Z',
        }),
      }),
    ],
    SCOPE_A,
  );
  assert.equal(unpinned.sessions.ses_open?.title, 'renamed', 'the open row is kept and updated');
  assert.ok(
    !unpinned.sessionOrder.includes('ses_open'),
    `the open out-of-scope row must not join sessionOrder, got ${JSON.stringify(unpinned.sessionOrder)}`,
  );

  // A pinned update: `pinListAfterUpdate` re-derives the block from every row
  // in `sessions`, so the retained open row must not be drawn through the pin
  // list either.
  const pinned = apply(
    start,
    [
      envelope('session.updated', {
        session: row('ses_open', {
          title: 'renamed',
          project_id: 'proj_b',
          agent: 'agent_b',
          pinned_at: '2026-12-12T09:30:00Z',
          updated_at: '2026-12-12T09:30:00Z',
        }),
      }),
    ],
    SCOPE_A,
  );
  assert.ok(
    !pinned.pinnedIds.includes('ses_open'),
    `the open out-of-scope row must not join the pin block, got ${JSON.stringify(pinned.pinnedIds)}`,
  );
  assert.ok(pinned.sessions.ses_open, 'the pinned open row is still retained');
});

test('③ an optimistic create without project_id / agent is not dropped before the daemon fills them', () => {
  const optimistic = row('ses_new', {
    title: '新会话',
    updated_at: '2026-12-12T09:40:00Z',
  });
  delete optimistic.project_id;
  delete optimistic.agent;
  const state = apply(
    {
      ...baseState(),
      // `newSession` inserted the server row itself; the filter would exclude it
      // while the fields are still missing, but the event must not remove it.
      sessions: { ses_new: optimistic },
      sessionOrder: ['ses_new'],
      activeSessionId: 'ses_new',
    },
    [
      envelope('session.updated', {
        session: row('ses_new', {
          title: '新会话',
          updated_at: '2026-12-12T09:41:00Z',
        }),
      }),
    ],
    SCOPE_A,
  );
  assert.ok(state.sessions.ses_new, 'the optimistic row must still exist');
  assert.deepEqual(state.sessionOrder, ['ses_new'], 'and must stay visible where it was created');
});

test('④ an unfiltered scope keeps the old behaviour byte-for-byte (single-agent path)', () => {
  const created = envelope('session.created', { session: row('ses_plain') });
  const withAllScope = apply(baseState(), [created], { project: null, agent: null });
  assert.deepEqual(withAllScope.sessionOrder, ['ses_plain']);

  // The pre-T767 two-argument call: no scope argument at all.
  const legacy = apply(baseState(), [envelope('session.created', { session: row('ses_legacy') })]);
  assert.deepEqual(legacy.sessionOrder, ['ses_legacy']);
});
