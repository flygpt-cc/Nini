#!/usr/bin/env node
/**
 * Session pinning (contract §32): optimistic move, rollback, grouping and the
 * capability gate.
 *
 *   node apps/mobile/scripts/session-pin.test.mjs
 *
 * The native action sheet cannot run off-device, so the parts that can regress
 * silently are compiled from the real sources and driven here:
 *
 *   1. `/api/info.capabilities` gates the entry (`sessions.pin`), and the
 *      sheet label flips 置顶 ⇄ 取消置顶 from `pinned_at`;
 *   2. the wire path is `POST/DELETE /api/sessions/{id}/pin`;
 *   3. the optimistic reducer step sets/clears `pinned_at` **without touching
 *      `updated_at`**, and the rollback is byte-exact;
 *   4. `session.updated` (another device pinning) is applied idempotently;
 *   5. 置顶 orders by `pinned_at DESC`, never repeats a row in a day group, and
 *      an unpinned row returns to the day its `updated_at` earns;
 *   6. the block is capped at 50; older overflow rows still show in their day.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-pin-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const tsconfigPath = path.join(outDir, 'tsconfig.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        outDir: path.join(outDir, 'build'),
        rootDir: repoRoot,
        module: 'commonjs',
        moduleResolution: 'node',
        target: 'es2022',
        lib: ['es2022', 'dom'],
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        ignoreDeprecations: '6.0',
        baseUrl: repoRoot,
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
      },
      files: [
        path.join(appRoot, 'src', 'sessions', 'pin.ts'),
        path.join(appRoot, 'src', 'sessions', 'grouping.ts'),
        path.join(appRoot, 'src', 'store', 'reducer.ts'),
        path.join(appRoot, 'src', 'store', 'selectors.ts'),
      ],
    },
    null,
    2,
  ),
);

console.log(`[build] tsc -> ${path.join(outDir, 'build')}`);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: 'inherit' });

const buildRoot = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
const sdkShim = path.join(buildRoot, 'node_modules', '@nini', 'sdk-ts');
mkdirSync(sdkShim, { recursive: true });
writeFileSync(
  path.join(sdkShim, 'package.json'),
  JSON.stringify({
    name: '@nini/sdk-ts',
    version: '0.0.0-test',
    main: '../../../packages/nini-sdk-ts/src/index.js',
  }),
);

const require = createRequire(import.meta.url);
const pin = require(path.join(buildRoot, 'apps/mobile/src/sessions/pin.js'));
const { filterSessionsByTitle, groupSessionsByDay } = require(
  path.join(buildRoot, 'apps/mobile/src/sessions/grouping.js'),
);
const { chatReducer, initialChatState } = require(
  path.join(buildRoot, 'apps/mobile/src/store/reducer.js'),
);
const { pinnedSessions } = require(path.join(buildRoot, 'apps/mobile/src/store/selectors.js'));

/* --------------------------------------------------------------- fixtures */

const at = (year, month, day, hour = 12, minute = 0) =>
  new Date(year, month - 1, day, hour, minute, 0, 0).toISOString();

function session(id, updatedAt, extra = {}) {
  return {
    id,
    title: extra.title ?? `title-${id}`,
    cwd: '~/demo',
    model: 'nini-echo',
    status: 'idle',
    created_at: updatedAt,
    updated_at: updatedAt,
    pinned_at: extra.pinned_at ?? null,
  };
}

const stateWith = (sessions) => ({
  ...initialChatState,
  sessions: Object.fromEntries(sessions.map((item) => [item.id, item])),
});

const now = new Date(2026, 11, 3, 10, 0);

/* --------------------------------------------------------- capability gate */

test('sessions.pin is the only capability that enables the entry', () => {
  assert.equal(pin.PIN_CAPABILITY, 'sessions.pin');
  assert.equal(pin.hasPinCapability(['files', 'sessions.pin']), true);
  assert.equal(pin.hasPinCapability(['files', 'pty']), false);
  assert.equal(pin.hasPinCapability([]), false);
  assert.equal(pin.hasPinCapability(null), false);
  assert.equal(pin.hasPinCapability(undefined), false);
  // A string is not a list of capabilities.
  assert.equal(pin.hasPinCapability('sessions.pin'), false);
});

test('the sheet label flips 置顶 ⇄ 取消置顶 and hides on an old service', () => {
  assert.equal(pin.pinActionFor(session('a', at(2026, 12, 3)), true), 'pin');
  assert.equal(
    pin.pinActionFor(session('a', at(2026, 12, 3), { pinned_at: at(2026, 12, 3) }), true),
    'unpin',
  );
  // No capability → no entry at all, pinned or not.
  assert.equal(pin.pinActionFor(session('a', at(2026, 12, 3)), false), null);
  assert.equal(
    pin.pinActionFor(session('a', at(2026, 12, 3), { pinned_at: at(2026, 12, 3) }), false),
    null,
  );
});

/* --------------------------------------------------------------- wire path */

test('the pin path encodes the session id exactly once', () => {
  assert.equal(pin.sessionPinPath('ses_abc'), '/api/sessions/ses_abc/pin');
  assert.equal(pin.sessionPinPath('a/b c'), '/api/sessions/a%2Fb%20c/pin');
});

test('the acknowledgement row is read from {session} or a bare session', () => {
  assert.deepEqual(pin.sessionFromPinResponse({ ok: true, session: { id: 'a', pinned_at: 'x' } }), {
    id: 'a',
    pinned_at: 'x',
  });
  assert.deepEqual(pin.sessionFromPinResponse({ id: 'a', pinned_at: 'x' }), {
    id: 'a',
    pinned_at: 'x',
  });
  assert.equal(pin.sessionFromPinResponse({ ok: true }), null);
  assert.equal(pin.sessionFromPinResponse({ session: { pinned_at: 'x' } }), null);
  assert.equal(pin.sessionFromPinResponse(null), null);
  assert.equal(pin.sessionFromPinResponse('nope'), null);
});

test('pinSessionOnServer uses POST to pin and DELETE to unpin', async () => {
  const calls = [];
  const client = {
    transport: {
      async request(method, path, body) {
        calls.push({ method, path, body });
        return { ok: true, session: { id: 'a', pinned_at: '2026-12-03T09:30:00.000Z' } };
      },
    },
  };
  assert.deepEqual(await pin.pinSessionOnServer(client, 'a', true), {
    id: 'a',
    pinned_at: '2026-12-03T09:30:00.000Z',
  });
  assert.deepEqual(calls[0], { method: 'POST', path: '/api/sessions/a/pin', body: {} });
  calls.length = 0;
  await pin.pinSessionOnServer(client, 'a', false);
  assert.deepEqual(calls[0], { method: 'DELETE', path: '/api/sessions/a/pin', body: undefined });
  // An acknowledgement without a row keeps the optimistic value (null here).
  const empty = {
    transport: {
      async request() {
        return { ok: true };
      },
    },
  };
  assert.equal(await pin.pinSessionOnServer(empty, 'a', true), null);
});

test('optimistic pin sets pinned_at and leaves updated_at untouched', () => {
  const updatedAt = at(2026, 12, 3, 9, 0);
  const before = stateWith([session('a', updatedAt)]);
  const pinnedAt = at(2026, 12, 3, 9, 30);
  const after = chatReducer(before, { type: 'session-pinned', sessionId: 'a', pinnedAt });
  assert.equal(after.sessions.a.pinned_at, pinnedAt);
  assert.equal(after.sessions.a.updated_at, updatedAt, 'pinning is not a timeline edit');
  // The input state is not mutated.
  assert.equal(before.sessions.a.pinned_at, null);
});

test('rollback restores the exact previous pinned_at', () => {
  const updatedAt = at(2026, 12, 3, 9, 0);
  const before = stateWith([session('a', updatedAt)]);
  const first = at(2026, 12, 3, 9, 10);
  const pinned = chatReducer(before, { type: 'session-pinned', sessionId: 'a', pinnedAt: first });
  // A failed first pin rolls back to null…
  const rolledBack = chatReducer(pinned, {
    type: 'session-pinned',
    sessionId: 'a',
    pinnedAt: null,
  });
  assert.equal(rolledBack.sessions.a.pinned_at, null);
  assert.equal(rolledBack.sessions.a.updated_at, updatedAt);

  // …and a failed re-pin rolls back to the *first* instant, not null.
  const rePinned = chatReducer(pinned, {
    type: 'session-pinned',
    sessionId: 'a',
    pinnedAt: at(2026, 12, 3, 9, 20),
  });
  const restored = chatReducer(rePinned, {
    type: 'session-pinned',
    sessionId: 'a',
    pinnedAt: first,
  });
  assert.equal(restored.sessions.a.pinned_at, first);
});

test('a pin for an unknown session is a no-op', () => {
  const state = stateWith([session('a', at(2026, 12, 3))]);
  assert.equal(
    chatReducer(state, { type: 'session-pinned', sessionId: 'gone', pinnedAt: 'x' }),
    state,
  );
});

/* -------------------------------------------------------- event sync (§32) */

test('session.updated from another device moves the row into 置顶', () => {
  const state = stateWith([session('a', at(2026, 12, 3, 9, 0))]);
  const pinnedAt = at(2026, 12, 3, 9, 30);
  const next = chatReducer(state, {
    type: 'event',
    event: {
      v: 1,
      seq: 7,
      ts: at(2026, 12, 3, 9, 31),
      type: 'session.updated',
      data: { session: { ...session('a', at(2026, 12, 3, 9, 0)), pinned_at: pinnedAt } },
    },
  });
  assert.equal(next.sessions.a.pinned_at, pinnedAt);
  assert.deepEqual(
    pinnedSessions(next).map((item) => item.id),
    ['a'],
  );
  // A replayed seq is dropped (idempotent).
  assert.equal(
    chatReducer(next, {
      type: 'event',
      event: {
        v: 1,
        seq: 7,
        ts: at(2026, 12, 3, 9, 31),
        type: 'session.updated',
        data: { session: { ...session('a', at(2026, 12, 3, 9, 0)), pinned_at: null } },
      },
    }),
    next,
  );
});

/* --------------------------------------------------------------- grouping */

test('置顶 renders before 今天, ordered by pinned_at DESC, without repeating rows', () => {
  const updatedAt = at(2026, 12, 3, 9, 0);
  const oldPin = at(2026, 12, 1, 8, 0);
  const newPin = at(2026, 12, 3, 9, 30);
  const state = stateWith([
    session('plain', updatedAt),
    session('pin-old', updatedAt, { pinned_at: oldPin }),
    session('pin-new', updatedAt, { pinned_at: newPin }),
  ]);
  const pinned = pinnedSessions(state);
  assert.deepEqual(
    pinned.map((item) => item.id),
    ['pin-new', 'pin-old'],
  );

  const sections = groupSessionsByDay(Object.values(state.sessions), pinned, now);
  assert.equal(sections[0].kind, 'pinned');
  assert.deepEqual(
    sections[0].data.map((item) => item.id),
    ['pin-new', 'pin-old'],
  );
  const dayIds = sections
    .filter((section) => section.kind !== 'pinned')
    .flatMap((section) => section.data.map((item) => item.id));
  assert.deepEqual(dayIds, ['plain'], 'a pinned row never repeats in a day group');
});

test('an optimistic pin moves the row into 置顶 before any response', () => {
  const updatedAt = at(2026, 12, 3, 9, 0);
  const state = stateWith([session('a', updatedAt), session('b', updatedAt)]);
  const pinnedAt = at(2026, 12, 3, 9, 30);
  const next = chatReducer(state, { type: 'session-pinned', sessionId: 'a', pinnedAt });
  const sections = groupSessionsByDay(Object.values(next.sessions), pinnedSessions(next), now);
  assert.equal(sections[0].kind, 'pinned');
  assert.deepEqual(
    sections[0].data.map((item) => item.id),
    ['a'],
  );
  const dayIds = sections
    .filter((section) => section.kind !== 'pinned')
    .flatMap((section) => section.data.map((item) => item.id));
  assert.deepEqual(dayIds, ['b']);
});

test('the title filter searches the pin block and the timeline alike', () => {
  const updatedAt = at(2026, 12, 3, 9, 0);
  const rows = [
    session('pin-web', updatedAt, { title: 'N117 Web pin', pinned_at: at(2026, 12, 3, 9, 30) }),
    session('plain-web', updatedAt, { title: 'N110 Web timeline' }),
    session('plain-tui', updatedAt, { title: 'N103 TUI' }),
  ];
  const filteredSessions = filterSessionsByTitle(rows, 'web');
  const filteredPinned = filterSessionsByTitle([rows[0]], 'web');
  assert.deepEqual(
    filteredSessions.map((item) => item.id),
    ['pin-web', 'plain-web'],
  );
  assert.deepEqual(
    filteredPinned.map((item) => item.id),
    ['pin-web'],
  );
  const sections = groupSessionsByDay(filteredSessions, filteredPinned, now);
  assert.equal(sections[0].kind, 'pinned');
  assert.deepEqual(
    sections[0].data.map((item) => item.id),
    ['pin-web'],
  );
  const dayIds = sections
    .filter((section) => section.kind !== 'pinned')
    .flatMap((section) => section.data.map((item) => item.id));
  assert.deepEqual(dayIds, ['plain-web']);
});

test('unpin returns the row to the day its updated_at earns', () => {
  const yesterday = at(2026, 12, 2, 18, 0);
  const state = stateWith([
    session('today', at(2026, 12, 3, 9, 0)),
    session('yesterday', yesterday, { pinned_at: at(2026, 12, 3, 8, 0) }),
  ]);
  const pinned = pinnedSessions(state);
  assert.deepEqual(
    pinned.map((item) => item.id),
    ['yesterday'],
  );

  const unpinnedState = chatReducer(state, {
    type: 'session-pinned',
    sessionId: 'yesterday',
    pinnedAt: null,
  });
  assert.deepEqual(pinnedSessions(unpinnedState), []);
  const sections = groupSessionsByDay(
    Object.values(unpinnedState.sessions),
    pinnedSessions(unpinnedState),
    now,
  );
  const byKind = Object.fromEntries(sections.map((section) => [section.kind, section]));
  assert.equal(byKind.pinned, undefined);
  assert.deepEqual(
    byKind.today.data.map((item) => item.id),
    ['today'],
  );
  assert.deepEqual(
    byKind.yesterday.data.map((item) => item.id),
    ['yesterday'],
  );
});

test('the pin block is capped at 50 and overflow pins still show in their day', () => {
  const updatedAt = at(2026, 12, 3, 9, 0);
  const rows = Array.from({ length: 55 }, (_, index) =>
    session(`s${String(index).padStart(2, '0')}`, updatedAt, {
      // Higher index = newer pin.
      pinned_at: new Date(Date.parse(updatedAt) + index * 1000).toISOString(),
    }),
  );
  const state = stateWith(rows);
  const pinned = pinnedSessions(state);
  assert.equal(pinned.length, pin.PINNED_LIMIT);
  // Newest 50 pins win; the 5 oldest overflow into their day groups.
  assert.deepEqual(
    pinned.map((item) => item.id),
    rows
      .slice()
      .sort((a, b) => b.pinned_at.localeCompare(a.pinned_at))
      .slice(0, 50)
      .map((item) => item.id),
  );

  const sections = groupSessionsByDay(rows, pinned, now);
  const pinnedSection = sections.find((section) => section.kind === 'pinned');
  assert.equal(pinnedSection.data.length, 50);
  const dayIds = sections
    .filter((section) => section.kind !== 'pinned')
    .flatMap((section) => section.data.map((item) => item.id));
  assert.equal(dayIds.length, 5, 'the overflow rows are not lost');
  // Every row exactly once, across the whole list.
  const allIds = [
    ...pinnedSection.data,
    ...sections.filter((s) => s.kind !== 'pinned').flatMap((s) => s.data),
  ].map((item) => item.id);
  assert.equal(new Set(allIds).size, 55);
});

/* --------------------------------------------------------------- optimistic pure */

/* ------------------- stale list response vs local pin intent (R1/R3) -------- */

const LOCAL_PIN = at(2026, 12, 3, 9, 30);

/** Local state after the user pinned `b`; the store's intent counter is 2. */
const staleBase = () => ({
  ...stateWith([
    session('a', at(2026, 12, 3, 9, 0)),
    session('b', at(2026, 12, 3, 8, 0), { pinned_at: LOCAL_PIN }),
  ]),
  pinVersion: 2,
});

test('a stale page cannot clear a pin the user just made (R3)', () => {
  const state = staleBase();
  // Built before the pin: `b` is still in `items` with `pinned_at: null` and the
  // block is empty. This is exactly the payload that made 置顶 disappear.
  const page = {
    items: [session('a', at(2026, 12, 3, 9, 0)), session('b', at(2026, 12, 3, 8, 0))],
    pinned: [],
  };
  assert.equal(page.items[1].pinned_at, null, 'the response really would clear it');

  const rows = pin.applyPinPage(state.sessions, page, 1, state.pinVersion);
  assert.equal(rows.find((row) => row.id === 'b').pinned_at, LOCAL_PIN);

  // The reducer is the second belt (React may not have flushed the optimistic
  // dispatch yet): it compares the request version against its own state.
  const next = chatReducer(state, { type: 'sessions', sessions: rows, requestPinVersion: 1 });
  assert.deepEqual(
    pinnedSessions(next).map((item) => item.id),
    ['b'],
  );
  assert.equal(next.sessions.b.pinned_at, LOCAL_PIN);
  // A list response is not a pin intent: the counter does not move.
  assert.equal(next.pinVersion, 2);
});

test('a missing pinned key keeps the derived block (R1)', () => {
  const state = staleBase();
  const page = { items: [session('a', at(2026, 12, 3, 9, 0))] };
  assert.equal('pinned' in page, false);

  const rows = pin.applyPinPage(state.sessions, page, state.pinVersion, state.pinVersion);
  const next = chatReducer(state, {
    type: 'sessions',
    sessions: rows,
    requestPinVersion: state.pinVersion,
  });
  assert.deepEqual(
    pinnedSessions(next).map((item) => item.id),
    ['b'],
  );
  assert.equal(next.sessions.b.pinned_at, LOCAL_PIN);
});

test('a version-equal response applies a real unpin (cross-device)', () => {
  const state = staleBase();
  // Built after the unpin: `b` is back in `items` with `pinned_at: null`.
  const page = {
    items: [session('a', at(2026, 12, 3, 9, 0)), session('b', at(2026, 12, 3, 8, 0))],
    pinned: [],
  };
  const rows = pin.applyPinPage(state.sessions, page, state.pinVersion, state.pinVersion);
  assert.equal(rows.find((row) => row.id === 'b').pinned_at, null);

  const next = chatReducer(state, {
    type: 'sessions',
    sessions: rows,
    requestPinVersion: state.pinVersion,
  });
  assert.deepEqual(pinnedSessions(next), []);
});

test('a session.updated event with pinned_at:null still drops the pin', () => {
  const state = staleBase();
  const next = chatReducer(state, {
    type: 'event',
    event: {
      v: 1,
      seq: 7,
      ts: at(2026, 12, 3, 9, 31),
      type: 'session.updated',
      data: { session: { ...session('b', at(2026, 12, 3, 8, 0)), pinned_at: null } },
    },
  });
  assert.deepEqual(pinnedSessions(next), []);
  assert.equal(next.sessions.b.pinned_at, null);
});

test('withPinnedAt copies the row and never rewrites updated_at', () => {
  const row = session('a', at(2026, 12, 3, 9, 0));
  const pinned = pin.withPinnedAt(row, at(2026, 12, 3, 9, 30));
  assert.equal(row.pinned_at, null, 'input untouched');
  assert.equal(pinned.id, 'a');
  assert.equal(pinned.updated_at, row.updated_at);
  assert.equal(pinned.pinned_at, at(2026, 12, 3, 9, 30));
  const unpinned = pin.withPinnedAt(pinned, null);
  assert.equal(unpinned.pinned_at, null);
  assert.equal(unpinned.updated_at, row.updated_at);
});

/* ---------------------------------------------- subagent aggregate (§33) */

/**
 * `session.subagents` is the phone's only live feed for the fold badge: the
 * row's `subagent_summary` is what `subagentSummaryOf` reads, so it has to be
 * patched in place — otherwise 「↳ N 个子代理」 stays frozen at the value the
 * session list happened to carry when it was fetched.
 */
const PARENT = 'ses_parent';
const parentState = (summary = null) =>
  stateWith([{ ...session(PARENT, at(2026, 12, 3, 9, 0)), subagent_summary: summary }]);

const aggregate = (seq, data) => ({
  type: 'event',
  event: { v: 1, seq, ts: at(2026, 12, 3, 9, 31), type: 'session.subagents', data },
});

const kid = (id, status = 'running') => ({
  id,
  label: 'explore',
  status,
  started_at: at(2026, 12, 3, 9, 0),
  finished_at: status === 'running' ? null : at(2026, 12, 3, 9, 5),
  tool_calls: 2,
  tokens: 400,
});

test('session.subagents patches the parent row in place', () => {
  const first = chatReducer(
    parentState(),
    aggregate(4, {
      session_id: PARENT,
      total: 2,
      running: 1,
      descendants: 2,
      children: [kid('ses_a'), kid('ses_b', 'idle')],
    }),
  );
  assert.equal(first.sessions[PARENT].subagent_summary.total, 2);
  assert.equal(first.sessions[PARENT].subagent_summary.running, 1);
  // The parent id wrapper is not part of the stored aggregate.
  assert.ok(!('session_id' in first.sessions[PARENT].subagent_summary));
  // The rest of the row is untouched (a summary update is not a rename).
  assert.equal(first.sessions[PARENT].title, `title-${PARENT}`);
  assert.equal(first.sessions[PARENT].updated_at, at(2026, 12, 3, 9, 0));

  // A child finishing re-publishes the same parent: updated, still one row.
  const second = chatReducer(
    first,
    aggregate(5, {
      session_id: PARENT,
      total: 2,
      running: 0,
      descendants: 2,
      children: [kid('ses_a', 'idle'), kid('ses_b', 'idle')],
    }),
  );
  assert.equal(second.sessions[PARENT].subagent_summary.running, 0);
  assert.deepEqual(Object.keys(second.sessions), [PARENT]);

  // Replayed seq is dropped (idempotent, contract §4).
  assert.equal(
    chatReducer(
      second,
      aggregate(5, { session_id: PARENT, total: 9, running: 9, descendants: 9, children: [] }),
    ),
    second,
  );
});

test('total: 0 clears the badge instead of rendering 「↳ 0」', () => {
  const running = chatReducer(
    parentState(),
    aggregate(2, {
      session_id: PARENT,
      total: 1,
      running: 1,
      descendants: 1,
      children: [kid('ses_a')],
    }),
  );
  assert.ok(running.sessions[PARENT].subagent_summary);
  const done = chatReducer(
    running,
    aggregate(3, { session_id: PARENT, total: 0, running: 0, descendants: 0, children: [] }),
  );
  assert.equal(done.sessions[PARENT].subagent_summary, null);
});

test('an aggregate for an unloaded parent is ignored (never creates a stub)', () => {
  const state = parentState();
  const next = chatReducer(
    state,
    aggregate(3, { session_id: 'ses_missing', total: 1, running: 1, descendants: 1, children: [] }),
  );
  // No row is invented for a session the list never loaded...
  assert.deepEqual(next.sessions, state.sessions);
  // ...but the event is still consumed, so the `since=` cursor moves on.
  assert.equal(next.lastSeq, 3);
});
