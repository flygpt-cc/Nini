#!/usr/bin/env node
/**
 * P0 local-DB startup perf — the on-demand read / aggregate contracts.
 *
 *   node packages/nini-client-data/scripts/localdb-startup-perf.test.mjs
 *
 * The desktop database is ~150 MB with messages/parts as the two big tables.
 * Hydrating them into a JS Map on every open (and serialising every row in JS
 * for `syncStats`) is the startup/memory cost this file pins down:
 *
 *   1. `QueryEngine.hydrate()` mirrors only the small stores; messages/parts
 *      stay on disk until a session page asks for them.
 *   2. `LocalWebLayer.readSession()` returns the newest `limit` (default 100,
 *      Web `INITIAL_PAGE`) messages and their parts, canonical order, with
 *      `has_more`; SQLite answers via bounded indexed statements
 *      (`ORDER BY … LIMIT` + `message_id IN`), never a whole-session JS scan.
 *   3. `syncStats()` uses the SQLite `bodyStats` aggregate (`GROUP BY` +
 *      `SUM(length(...))`), returns the same sessions/bytes shape, and the
 *      cache is not cleared by a frame that touches no body/session rows.
 *   4. The memory fallback (no `sessionPage` / `bodyStats`) stays correct.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { installWatchdog } from './_watchdog.mjs';
import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';
import { NOW, scope } from './contract.mjs';

installWatchdog();

const outDir = buildPackageWithSqlite();
const pkg = await loadSqlitePackage(outDir);
const {
  HOST0,
  MemoryStorage,
  NodeSqlExecutor,
  QueryEngine,
  SqliteStorage,
  createLocalWebLayer,
} = pkg;
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const SESSION = 'ses_perf_a';
const OTHER = 'ses_perf_b';
const TOTAL = 130;

/** A recording executor so we can assert which SQL the read path actually sent. */
function recordingExecutor() {
  const inner = new NodeSqlExecutor({ path: ':memory:' });
  const calls = { all: [], get: [], run: [], exec: [] };
  const executor = {
    all: (sql, params) => {
      calls.all.push({ sql, params: [...(params ?? [])] });
      return inner.all(sql, params);
    },
    get: (sql, params) => {
      calls.get.push({ sql, params: [...(params ?? [])] });
      return inner.get(sql, params);
    },
    run: (sql, params) => {
      calls.run.push({ sql, params: [...(params ?? [])] });
      return inner.run(sql, params);
    },
    exec: (sql) => {
      calls.exec.push(sql);
      return inner.exec(sql);
    },
    begin: () => inner.begin(),
    commit: () => inner.commit(),
    rollback: () => inner.rollback(),
  };
  return {
    executor,
    calls,
    reset: () => {
      calls.all.length = 0;
      calls.get.length = 0;
      calls.run.length = 0;
      calls.exec.length = 0;
    },
    close: () => inner.close(),
  };
}

const iso = (n) => {
  const base = Date.parse('2026-12-10T00:00:00.000Z');
  return new Date(base + n * 1000).toISOString();
};

function message(id, session, n, overrides = {}) {
  return {
    id,
    session_id: session,
    role: 'user',
    created_at: iso(n),
    updated_at: iso(n),
    account_id: 'acc_1',
    rev: n,
    server_seq: n,
    deleted: 0,
    ...overrides,
  };
}

function part(id, messageId, session, n, text = `text ${id}`, overrides = {}) {
  return {
    id,
    message_id: messageId,
    session_id: session,
    type: 'text',
    text,
    created_at: iso(n),
    updated_at: iso(n),
    account_id: 'acc_1',
    rev: n,
    server_seq: n,
    deleted: 0,
    ...overrides,
  };
}

function session(id, n = 1, overrides = {}) {
  return { id, title: id, status: 'idle', created_at: iso(n), updated_at: iso(n), ...overrides };
}

async function openSqlite() {
  const recorder = recordingExecutor();
  const storage = new SqliteStorage({ executor: recorder.executor, now: () => NOW });
  await storage.open(scope);
  return { storage, recorder };
}

/** The bundle shape `LocalWebLayer.writeSession` accepts for a seeded session. */
function bundleOf(sessionId, count, offset = 0) {
  const messages = [];
  const parts = [];
  for (let i = 1; i <= count; i += 1) {
    const n = offset + i;
    const id = `${sessionId}_m_${String(n).padStart(3, '0')}`;
    messages.push(message(id, sessionId, n));
    parts.push(part(`${id}:1`, id, sessionId, n));
  }
  return { session: session(sessionId, offset + 1), messages, parts };
}

/* ============================================== 1. storage capabilities */

test('sqlite sessionPage: newest N messages + their parts, tombstones/other sessions excluded, bounded SQL', async () => {
  const { storage, recorder } = await openSqlite();
  const view = storage.for(HOST0);
  await view.put('sessions', [session(SESSION), session(OTHER)]);
  const messages = [];
  const parts = [];
  for (let i = 1; i <= TOTAL; i += 1) {
    const id = `m_${String(i).padStart(3, '0')}`;
    messages.push(message(id, SESSION, i));
    parts.push(part(`${id}:1`, id, SESSION, i));
  }
  // Newest row is a tombstone: it must be skipped without losing a live row.
  messages.push(message('m_tomb', SESSION, TOTAL + 1, { deleted: 1 }));
  // Another session with newer timestamps must never leak into the page.
  for (let i = 1; i <= 5; i += 1) {
    const id = `other_${i}`;
    messages.push(message(id, OTHER, TOTAL + 10 + i));
    parts.push(part(`${id}:1`, id, OTHER, TOTAL + 10 + i));
  }
  await view.put('messages', messages);
  await view.put('parts', parts);

  recorder.reset();
  const page = await view.sessionPage(SESSION);
  assert.equal(page.messages.length, 100, 'default page = 100');
  assert.deepEqual(
    page.messages.map((row) => row.id),
    Array.from({ length: 100 }, (_, i) => `m_${String(i + 31).padStart(3, '0')}`),
    'newest 100 live rows in canonical (created_at, id) order — tombstone skipped',
  );
  assert.equal(page.has_more, true);
  assert.equal(page.parts.length, 100);
  assert.deepEqual(
    page.parts.map((row) => row.message_id).sort(),
    page.messages.map((row) => row.id).sort(),
    'parts belong to exactly the page messages',
  );

  const messageSql = recorder.calls.all.filter((call) => /\bFROM messages\b/.test(call.sql));
  assert.ok(messageSql.length <= 2, `bounded message statements, got ${messageSql.length}`);
  for (const call of messageSql) {
    assert.ok(/\bLIMIT \?/.test(call.sql), `message page must be SQL-bounded: ${call.sql}`);
    assert.ok(/session_id = \?/.test(call.sql), `message page must narrow by session: ${call.sql}`);
  }
  const partSql = recorder.calls.all.filter((call) => /\bFROM parts\b/.test(call.sql));
  assert.equal(partSql.length, 1, 'one parts statement for the whole page (no N IPC)');
  assert.ok(partSql[0].sql.includes('INDEXED BY parts_host_session'), partSql[0].sql);
  assert.ok(partSql[0].sql.includes('message_id IN ('), partSql[0].sql);

  const small = await view.sessionPage(SESSION, { limit: 10 });
  assert.deepEqual(
    small.messages.map((row) => row.id),
    Array.from({ length: 10 }, (_, i) => `m_${String(i + 121).padStart(3, '0')}`),
  );
  assert.equal(small.parts.length, 10);
  assert.equal(small.has_more, true);

  const all = await view.sessionPage(SESSION, { limit: 500 });
  assert.equal(all.messages.length, TOTAL);
  assert.equal(all.has_more, false);
  assert.equal(all.parts.length, TOTAL);

  await storage.close();
  recorder.close();
});

test('sqlite bodyStats: one GROUP BY aggregate, counts/bytes/newest right, tombstones excluded', async () => {
  const { storage, recorder } = await openSqlite();
  const view = storage.for(HOST0);
  await view.put('sessions', [session(SESSION), session(OTHER)]);
  await view.put('messages', [
    ...Array.from({ length: TOTAL }, (_, i) => message(`m_${i + 1}`, SESSION, i + 1)),
    message('m_tomb', SESSION, TOTAL + 1, { deleted: 1 }),
    ...Array.from({ length: 5 }, (_, i) => message(`other_${i}`, OTHER, 200 + i)),
  ]);
  await view.put('parts', [
    ...Array.from({ length: TOTAL }, (_, i) => part(`m_${i + 1}:1`, `m_${i + 1}`, SESSION, i + 1)),
    part('m_tomb:1', 'm_tomb', SESSION, TOTAL + 1, 'x', { deleted: 1 }),
    ...Array.from({ length: 5 }, (_, i) => part(`other_${i}:1`, `other_${i}`, OTHER, 200 + i)),
  ]);

  recorder.reset();
  const stats = await view.bodyStats();
  assert.equal(
    recorder.calls.all.filter((call) => /\bFROM messages\b/.test(call.sql)).length,
    1,
    'messages aggregate is a single statement',
  );
  assert.equal(
    recorder.calls.all.filter((call) => /\bFROM parts\b/.test(call.sql)).length,
    1,
    'parts aggregate is a single statement',
  );
  for (const call of recorder.calls.all) {
    assert.ok(/GROUP BY session_id/.test(call.sql), `must aggregate in SQL: ${call.sql}`);
    assert.ok(/SUM\(/.test(call.sql), `must sum in SQL: ${call.sql}`);
  }
  const a = stats.find((row) => row.session_id === SESSION);
  const b = stats.find((row) => row.session_id === OTHER);
  assert.ok(a && b);
  assert.equal(a.messages, TOTAL, 'tombstone message excluded');
  assert.equal(a.parts, TOTAL, 'tombstone part excluded');
  assert.ok(a.bytes > 0);
  assert.equal(b.messages, 5);
  assert.equal(b.parts, 5);
  assert.equal(a.newest_at, iso(TOTAL), 'newest timestamp comes from the live rows only');

  await storage.close();
  recorder.close();
});

/* ============================================== 2. LocalWebLayer (SQLite) */

test('LocalWebLayer.readSession (SQLite): default 100 newest messages + parts, limit option, no mixing', async () => {
  const { storage, recorder } = await openSqlite();
  const factory = () => storage;
  const layer = createLocalWebLayer({ scope, storage: factory, nowIso: () => NOW });
  await layer.open();
  await layer.writeSession(bundleOf(SESSION, TOTAL));
  await layer.writeSession(bundleOf(OTHER, 5, 500));

  recorder.reset();
  const page = await layer.readSession(SESSION);
  assert.ok(page);
  assert.equal(page.limit, 100);
  assert.equal(page.has_more, true);
  assert.equal(page.messages.length, 100);
  assert.deepEqual(
    page.messages.map((row) => row.id),
    Array.from({ length: 100 }, (_, i) => `${SESSION}_m_${String(i + 31).padStart(3, '0')}`),
    'newest 100, oldest→newest',
  );
  assert.deepEqual(
    page.parts.map((row) => row.message_id).sort(),
    page.messages.map((row) => row.id).sort(),
    'exactly the page messages’ parts; older/other session excluded',
  );
  const pageParts = new Set(page.parts.map((row) => row.message_id));
  assert.equal(page.parts.every((row) => pageParts.has(row.message_id)), true);
  assert.equal(page.messages.some((row) => row.session_id !== SESSION), false);
  assert.equal(
    recorder.calls.all.some((call) => call.sql.includes('LIMIT ?') && /\bFROM messages\b/.test(call.sql)),
    true,
    'readSession went through the bounded SQL page, not a full scan',
  );
  assert.equal(
    recorder.calls.all.some((call) => call.sql.includes('INDEXED BY parts_host_session')),
    true,
    'parts read is session-indexed',
  );

  const ten = await layer.readSession(SESSION, { limit: 10 });
  assert.equal(ten.limit, 10);
  assert.equal(ten.has_more, true);
  assert.deepEqual(
    ten.messages.map((row) => row.id),
    Array.from({ length: 10 }, (_, i) => `${SESSION}_m_${String(i + 121).padStart(3, '0')}`),
  );

  const other = await layer.readSession(OTHER);
  assert.equal(other.messages.length, 5);
  assert.equal(other.has_more, false);
  assert.equal(other.messages.every((row) => row.session_id === OTHER), true);

  assert.equal(await layer.readSession('ses_missing'), undefined);
  await layer.close();
  recorder.close();
});

test('LocalWebLayer.syncStats (SQLite): SQL aggregate result, cache survives non-body frames, invalidates on body frame', async () => {
  const { storage, recorder } = await openSqlite();
  const layer = createLocalWebLayer({ scope, storage: () => storage, nowIso: () => NOW });
  await layer.open();
  await layer.writeSession(bundleOf(SESSION, 12));
  await layer.writeSession(bundleOf(OTHER, 3, 500));

  recorder.reset();
  const first = await layer.syncStats();
  assert.equal(first.sessions, 2);
  assert.ok(first.bytes > 0);
  const a = first.bodies.find((stat) => stat.sessionId === SESSION);
  const b = first.bodies.find((stat) => stat.sessionId === OTHER);
  assert.equal(a.messages, 12);
  assert.equal(a.parts, 12);
  assert.equal(b.messages, 3);
  assert.equal(b.parts, 3);
  assert.equal(
    recorder.calls.all.filter((call) => /GROUP BY session_id/.test(call.sql)).length,
    2,
    'stats read the two SQL aggregates, not rows',
  );
  assert.equal(
    recorder.calls.all.some((call) => /^SELECT doc,/.test(call.sql) && /\bFROM (messages|parts)\b/.test(call.sql)),
    false,
    'no row hydration / JSON.stringify path',
  );

  // A frame that mutates only runtime/turns must not clear the stats cache.
  recorder.reset();
  const outcome = await layer.feed({
    v: 1,
    seq: 1,
    ts: NOW,
    type: 'turn.started',
    session: SESSION,
    data: { message_id: `${SESSION}_m_012` },
  });
  assert.equal(outcome, 'applied');
  recorder.reset();
  const cached = await layer.syncStats();
  assert.equal(cached, first, 'same cached snapshot, no recomputation');
  assert.equal(recorder.calls.all.length, 0, 'no storage statement for a cached stats call');

  // A part frame changes the body: the cache must invalidate and the aggregate
  // must see the row (write-behind is flushed before aggregating).
  const beforeBytes = cached.bytes;
  const partOutcome = await layer.feed({
    v: 1,
    seq: 2,
    ts: NOW,
    type: 'part.updated',
    session: SESSION,
    data: {
      message_id: `${SESSION}_m_012`,
      part: {
        id: `${SESSION}_m_012:tool_extra`,
        type: 'tool',
        tool: { call_id: 'call_extra', name: 'bash' },
        text: 'an extra streamed tool part',
      },
    },
  });
  assert.equal(partOutcome, 'applied');
  const refreshed = await layer.syncStats();
  assert.notEqual(refreshed, cached);
  assert.ok(refreshed.bytes > beforeBytes, 'new part text is counted');
  assert.equal(
    refreshed.bodies.find((stat) => stat.sessionId === SESSION).parts,
    13,
    'the streamed part landed in the aggregate',
  );

  await layer.close();
  recorder.close();
});

/* ============================================== 3. fallback (no SQL caps) */

test('MemoryStorage fallback: readSession pages and syncStats keeps old JS bytes metric', async () => {
  const storage = new MemoryStorage();
  const layer = createLocalWebLayer({ scope, storage: () => storage, nowIso: () => NOW });
  await layer.open();
  await layer.writeSession(bundleOf(SESSION, TOTAL));
  await layer.writeSession(bundleOf(OTHER, 5, 500));

  const page = await layer.readSession(SESSION);
  assert.equal(page.limit, 100);
  assert.equal(page.messages.length, 100);
  assert.equal(page.has_more, true);
  assert.equal(page.parts.length, 100);
  assert.equal(page.messages[0].id, `${SESSION}_m_031`);

  const stats = await layer.syncStats();
  assert.equal(stats.sessions, 2);
  assert.ok(stats.bytes > 0);
  // Old metric: UTF-8 length of each serialised row, summed. The fallback (no
  // SQL aggregate) must still report exactly that.
  const view = storage.for(HOST0);
  const rows = [
    ...(await view.scan('messages')).filter((row) => row.session_id === SESSION),
    ...(await view.scan('parts')).filter((row) => row.session_id === SESSION),
  ];
  const encoder = new TextEncoder();
  const expectedBytes = rows.reduce(
    (sum, doc) => sum + encoder.encode(JSON.stringify(doc)).length,
    0,
  );
  const a = stats.bodies.find((stat) => stat.sessionId === SESSION);
  assert.equal(a.bytes, expectedBytes, 'fallback keeps the JS utf8Bytes metric');
  assert.equal(a.messages, TOTAL);
  assert.equal(a.parts, TOTAL);

  await layer.close();
});
