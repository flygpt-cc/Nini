#!/usr/bin/env node
/**
 * query-engine (§4.4 read model, §9.1 Query API) on the real `src/*.ts`:
 *
 *   node packages/nini-client-data/scripts/query-engine.test.mjs
 *
 * Covered, one test per rule:
 *   select              where / order / limit / total / has_more, synchronous
 *   transcript order    canonical `(created_at, id)`, updates never reorder
 *   pending tail        `pending_writes` sort by `local_key`, never canonical
 *   keyset paging       `before` returns the next slice with no overlap
 *   loadMore            cursor = `history.oldest_seq` / `before`, page merged
 *   subscribe           versions coalesce within one tick, unaffected specs quiet
 *   search              canonical only — pending is explicitly excluded
 *   hydrate             the mirror is rebuilt from a storage scan
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { hostFacade } from './_host.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { NOW, messageDoc, partDoc, scope } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const { HOST0, MemoryStorage, QueryEngine, QUERY_HYDRATE_STORES, defaultOrderBy } = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const SESSION = 'ses_1';

const pendingRow = (localKey, overrides = {}) => ({
  client_request_id: localKey,
  account_id: 'acc_1',
  session_id: SESSION,
  kind: 'prompt',
  payload: { text: 'needle in a pending prompt' },
  base: null,
  status: 'pending',
  attempts: 0,
  next_retry_at: null,
  last_error: null,
  confirmed_ref: null,
  server_message_id: null,
  intent_at: NOW,
  created_at: overrides.created_at ?? NOW,
  updated_at: NOW,
  rev: 1,
  server_seq: 0,
  deleted: 0,
  ...overrides,
});

const msg = (id, createdAt, overrides = {}) =>
  messageDoc(id, 1, createdAt, { session_id: SESSION, role: 'user', ...overrides });

const flushTick = () => new Promise((resolve) => setImmediate(resolve));

/** A `parts` row as the projection writes it: no `ordinal` (not a protocol field). */
const partRow = (id, messageId = 'oc_msg_x', overrides = {}) => ({
  id,
  account_id: 'acc_1',
  rev: 1,
  server_seq: 1,
  deleted: 0,
  updated_at: NOW,
  message_id: messageId,
  session_id: SESSION,
  type: 'text',
  text: id,
  ...overrides,
});

test('select filters by where, orders by (created_at, id) and reports total/has_more', () => {
  const engine = new QueryEngine();
  engine.applyDocs('messages', [
    msg('m2', '2026-01-01T00:00:02.000Z'),
    msg('m1', '2026-01-01T00:00:01.000Z'),
    msg('m1a', '2026-01-01T00:00:01.000Z'),
    msg('other', '2026-01-01T00:00:00.500Z', { session_id: 'ses_2' }),
  ]);

  const result = engine.select({ store: 'transcript', where: { session_id: SESSION }, limit: 2 });
  assert.deepEqual(result.items.map((doc) => doc.id), ['m1', 'm1a']);
  assert.equal(result.total, 3);
  assert.equal(result.has_more, true);
  assert.equal(result.canonical_count, 2);
  assert.equal(result.pending_count, 0);
  assert.equal(result.cursor.startsWith('["2026-01-01T00:00:01.000Z"'), true);
});

test('pending_writes ride at the tail by local_key and never enter canonical order', () => {
  const engine = new QueryEngine();
  engine.applyDocs('messages', [msg('m1', '2026-01-01T00:00:01.000Z')]);
  engine.applyDocs('outbox', [
    pendingRow('zzzz'),
    pendingRow('aaaa'),
  ]);

  const result = engine.select({ store: 'transcript', where: { session_id: SESSION } });
  assert.equal(result.canonical_count, 1);
  assert.equal(result.pending_count, 2);
  assert.deepEqual(
    result.items.map((doc) => doc.local_key ?? doc.id),
    ['m1', 'aaaa', 'zzzz'],
  );
  assert.equal(result.total, 1, 'pending rows are not counted in the canonical total');

  const pending = engine.select({ store: 'pending_writes', where: { session_id: SESSION } });
  assert.deepEqual(pending.items.map((row) => row.local_key), ['aaaa', 'zzzz']);
});

test('recent_sessions sort by opened_at desc — not the sessions `updated_at`, which no row has', () => {
  // `recent_sessions` materialises `(storage_key, host_id, session_id, opened_at, doc)`
  // (`src/infrastructure/sqlite/schema.sql`): there is no `updated_at`. Falling
  // through to the `sessions` case would compare `undefined` with `undefined`
  // on every row — an all-equal primary that silently collapses to the `id`
  // tiebreak (or, with no ids, to insertion order) and still looks sorted.
  // This test is written so exactly that regression goes red.
  const recent = (sessionId, openedAt) => ({
    id: sessionId,
    session_id: sessionId,
    account_id: 'acc_1',
    rev: 1,
    server_seq: 0,
    deleted: 0,
    opened_at: openedAt,
    // Deliberately **no `updated_at`**: the document shape of this store has
    // no such field, so a sort on it cannot be correct.
  });

  const engine = new QueryEngine();
  // Inserted in the wrong order on purpose: insertion order is 03, 01, 02.
  engine.applyDocs('recent_sessions', [
    recent('ses_03', '2026-01-03T00:00:00.000Z'),
    recent('ses_01', '2026-01-01T00:00:00.000Z'),
    recent('ses_02', '2026-01-02T00:00:00.000Z'),
  ]);

  const result = engine.select({ store: 'recent_sessions' });
  assert.deepEqual(
    result.items.map((doc) => doc.session_id),
    ['ses_03', 'ses_02', 'ses_01'],
    'newest `opened_at` first',
  );

  // The direct criteria for the bug: with no `updated_at` anywhere, an
  // `undefined`-vs-`undefined` primary is all-equal, so the order collapses to
  // the `(id)` tiebreak (or to insertion order) and still *looks* sorted.
  assert.equal(
    result.items.every((doc) => doc.updated_at === undefined),
    true,
    'fixture must stay faithful to the store: no row carries updated_at',
  );
  assert.notDeepEqual(
    result.items.map((doc) => doc.session_id),
    ['ses_03', 'ses_01', 'ses_02'],
    'insertion order survived — the default order sorted on fields no row has',
  );
  assert.notDeepEqual(
    result.items.map((doc) => doc.session_id),
    ['ses_01', 'ses_02', 'ses_03'],
    'the all-equal compare fell through to the `id` tiebreak',
  );

  // The paging path must walk the same axis (`opened_at`, not `updated_at`).
  const first = engine.select({ store: 'recent_sessions', limit: 2 });
  assert.deepEqual(first.items.map((doc) => doc.session_id), ['ses_03', 'ses_02']);
  assert.equal(first.cursor.startsWith('["2026-01-02'), true, 'cursor carries opened_at');
  const second = engine.select({ store: 'recent_sessions', limit: 2, before: first.cursor });
  assert.deepEqual(second.items.map((doc) => doc.session_id), ['ses_01']);
  assert.equal(second.has_more, false);

  // The rule itself, now that the read path has been shown to follow it.
  assert.deepEqual(defaultOrderBy('recent_sessions'), { field: 'opened_at', dir: 'desc' });
  // `sessions` keeps its own axis; the two cases must not be merged again.
  assert.deepEqual(defaultOrderBy('sessions'), { field: 'updated_at', dir: 'desc' });
});

test('a canonical update replaces in place and keeps (created_at, id) order', () => {
  const engine = new QueryEngine();
  engine.applyDocs('messages', [
    msg('m1', '2026-01-01T00:00:01.000Z', { role: 'user' }),
    msg('m2', '2026-01-01T00:00:02.000Z', { role: 'assistant' }),
  ]);
  engine.apply([
    { store: 'messages', key: 'm1', op: 'put', doc: msg('m1', '2026-01-01T00:00:01.000Z', { role: 'user', text: 'edited' }) },
  ]);
  const result = engine.select({ store: 'transcript', where: { session_id: SESSION } });
  assert.deepEqual(result.items.map((doc) => doc.id), ['m1', 'm2']);
  assert.equal(result.items[0].text, 'edited');
});

test('keyset paging: before returns the next slice with no overlap', () => {
  const engine = new QueryEngine();
  engine.applyDocs('messages', [
    msg('m1', '2026-01-01T00:00:01.000Z'),
    msg('m2', '2026-01-01T00:00:02.000Z'),
    msg('m3', '2026-01-01T00:00:03.000Z'),
  ]);
  const first = engine.select({ store: 'messages', where: { session_id: SESSION }, limit: 2 });
  assert.deepEqual(first.items.map((doc) => doc.id), ['m1', 'm2']);

  const second = engine.select({
    store: 'messages',
    where: { session_id: SESSION },
    limit: 2,
    before: first.cursor,
  });
  assert.deepEqual(second.items.map((doc) => doc.id), ['m3']);
  assert.equal(second.has_more, false);
});

test('select({store:"parts"}) orders by (message_id, seq in id, id) — `:2` before `:10`', () => {
  const engine = new QueryEngine();
  // Inserted in the worst order: a plain id string compare would render
  // `:10` before `:2` and reverse the two messages.
  engine.applyDocs('parts', [
    partRow('oc_msg_y:1', 'oc_msg_y'),
    partRow('oc_msg_x:10'),
    partRow('oc_msg_x:2'),
    partRow('oc_msg_y:10', 'oc_msg_y'),
    partRow('oc_msg_x:1'),
  ]);

  const result = engine.select({ store: 'parts' });
  assert.deepEqual(
    result.items.map((doc) => doc.id),
    ['oc_msg_x:1', 'oc_msg_x:2', 'oc_msg_x:10', 'oc_msg_y:1', 'oc_msg_y:10'],
    'numeric seq inside the id, messages grouped — never a plain string compare',
  );
  assert.equal(result.total, 5);

  // A `where` filter must not change the order.
  const filtered = engine.select({ store: 'parts', where: { message_id: 'oc_msg_x' } });
  assert.deepEqual(filtered.items.map((doc) => doc.id), ['oc_msg_x:1', 'oc_msg_x:2', 'oc_msg_x:10']);
});

test('parts paging: `before` walks that order with no gap and no repeat', () => {
  const engine = new QueryEngine();
  const ids = ['oc_msg_x:10', 'oc_msg_x:2', 'oc_msg_y:1', 'oc_msg_x:0', 'oc_msg_y:10'];
  engine.applyDocs('parts', ids.map((id) => partRow(id, id.slice(0, id.lastIndexOf(':')))));

  const seen = [];
  let before = null;
  for (let page = 0; page < 10; page += 1) {
    const result = engine.select({ store: 'parts', limit: 2, before });
    seen.push(...result.items.map((doc) => doc.id));
    if (!result.has_more) break;
    before = result.cursor;
    assert.equal(typeof before, 'string', 'a non-final page always yields a cursor');
  }

  assert.deepEqual(seen, ['oc_msg_x:0', 'oc_msg_x:2', 'oc_msg_x:10', 'oc_msg_y:1', 'oc_msg_y:10']);
  assert.equal(new Set(seen).size, seen.length, 'no row is repeated across pages');
  assert.equal(seen.length, ids.length, 'no row is skipped across pages');
});

test('loadMore uses history.oldest_seq / before and merges the page', async () => {
  const calls = [];
  const loader = async (sessionId, cursor) => {
    calls.push({ sessionId, cursor });
    return {
      session_id: sessionId,
      messages: [msg(cursor === '100' ? 'm3' : 'm2', cursor === '100' ? '2026-01-01T00:00:03.000Z' : '2026-01-01T00:00:02.000Z', { seq: Number(cursor) })],
      parts: [],
      has_more: cursor === '100',
      oldest_seq: cursor === '100' ? 50 : 10,
    };
  };
  const withLoader = new QueryEngine({ loadOlder: loader });
  withLoader.applyDocs('messages', [msg('m5', '2026-01-01T00:00:05.000Z')]);
  withLoader.applyDocs('history', [{ id: SESSION, session_id: SESSION, oldest_seq: 100, has_more: 1 }]);

  const first = await withLoader.loadMore(SESSION, { limit: 10 });
  assert.deepEqual(calls[0], { sessionId: SESSION, cursor: '100' });
  assert.equal(first.request_cursor, '100');
  assert.deepEqual(first.items.map((doc) => doc.id), ['m3', 'm5']);

  const second = await withLoader.loadMore(SESSION, { limit: 10 });
  assert.deepEqual(calls[1], { sessionId: SESSION, cursor: '50' });
  assert.deepEqual(second.items.map((doc) => doc.id), ['m2', 'm3', 'm5']);
  assert.equal(withLoader.get('history', SESSION).oldest_seq, 10);
});

test('subscribe coalesces bumps in one tick and only fires for its slice', async () => {
  const engine = new QueryEngine();
  let calls = 0;
  const unsubscribe = engine.subscribe({ store: 'transcript', where: { session_id: SESSION } }, () => {
    calls += 1;
  });

  engine.applyDocs('messages', [msg('m1', '2026-01-01T00:00:01.000Z')]);
  engine.applyDocs('messages', [msg('m2', '2026-01-01T00:00:02.000Z')]);
  await flushTick();
  assert.equal(calls, 1, 'two writes in one frame produce one notification');

  engine.applyDocs('sessions', [{ id: 'ses_1', account_id: 'acc_1', rev: 1, server_seq: 1, deleted: 0, updated_at: NOW, title: 'x' }]);
  await flushTick();
  assert.equal(calls, 1, 'an unrelated store does not notify a transcript subscriber');

  engine.applyDocs('outbox', [pendingRow('aaaa')]);
  await flushTick();
  assert.equal(calls, 2, 'a new pending row changes the transcript slice');

  unsubscribe();
  engine.applyDocs('messages', [msg('m3', '2026-01-01T00:00:03.000Z')]);
  await flushTick();
  assert.equal(calls, 2);
});

test('select memoises by version and returns the same object when nothing changed', () => {
  const engine = new QueryEngine();
  engine.applyDocs('messages', [msg('m1', '2026-01-01T00:00:01.000Z')]);
  const spec = { store: 'transcript', where: { session_id: SESSION } };
  const first = engine.select(spec);
  const again = engine.select(spec);
  assert.equal(first, again);

  engine.apply([{ store: 'messages', key: 'm1', op: 'put', doc: msg('m1', '2026-01-01T00:00:01.000Z', { text: 'changed' }) }]);
  const next = engine.select(spec);
  assert.notEqual(next, first);
  assert.equal(next.items[0].text, 'changed');
});

test('search returns canonical hits only; pending writes are explicitly excluded', () => {
  const engine = new QueryEngine();
  engine.applyDocs('messages', [msg('m1', '2026-01-01T00:00:01.000Z', { text: 'Needle in a haystack' })]);
  engine.applyDocs('parts', [
    partDoc('p1', 'm1', 'another NEEDLE here', 0, 1, {
      session_id: SESSION,
      created_at: '2026-01-01T00:00:01.000Z',
    }),
  ]);
  engine.applyDocs('outbox', [pendingRow('aaaa')]);

  const hits = engine.search({ session_id: SESSION, text: 'needle' });
  assert.deepEqual(hits.items.map((hit) => `${hit.kind}:${hit.id}`), ['message:m1', 'part:p1']);
  assert.equal(hits.items.some((hit) => hit.kind === 'part' && hit.id === 'aaaa'), false);

  const pending = engine.select({ store: 'pending_writes', where: { session_id: SESSION } });
  assert.equal(pending.items.length, 1, 'the same pending row is still listable separately');
});

test('hydrate rebuilds the small-store mirror and leaves messages/parts on demand', async () => {
  const base = new MemoryStorage();
  await base.open(scope);
  const storage = hostFacade(base, HOST0);
  await storage.commitEvents(
    [
      { store: 'sessions', key: 'ses_1', op: 'put', doc: { id: 'ses_1', account_id: 'acc_1', rev: 1, server_seq: 1, deleted: 0, updated_at: NOW, title: 'hello' } },
      { store: 'messages', key: 'm1', op: 'put', doc: msg('m1', '2026-01-01T00:00:01.000Z') },
      {
        store: 'parts',
        key: 'p1',
        op: 'put',
        doc: partDoc('p1', 'm1', 'hello part', 0, 1, {
          session_id: SESSION,
          created_at: '2026-01-01T00:00:01.000Z',
        }),
      },
    ],
    1,
  );

  const engine = new QueryEngine({ storage });
  await engine.hydrate();
  assert.equal(QUERY_HYDRATE_STORES.includes('messages'), false, 'messages is on-demand now');
  assert.equal(QUERY_HYDRATE_STORES.includes('parts'), false, 'parts is on-demand now');
  assert.equal(engine.get('sessions', 'ses_1').title, 'hello');

  // The P0 guarantee: the two large tables are NOT loaded into the mirror.
  // Only the one hydrated `sessions` row counts; the message and part stay on disk.
  assert.equal(engine.stats.documents, 1, 'hydrate only mirrors the small stores');
  assert.equal(engine.select({ store: 'messages', where: { session_id: SESSION } }).items.length, 0);
  assert.equal(engine.select({ store: 'parts' }).items.length, 0);

  // …and a session page reads them from storage on demand, in canonical order.
  const page = await engine.readSessionPage(SESSION);
  assert.deepEqual(page.messages.map((doc) => doc.id), ['m1']);
  assert.deepEqual(page.parts.map((doc) => doc.id), ['p1']);
  assert.equal(page.has_more, false);
  assert.equal(page.limit, 100);
  assert.equal(engine.stats.documents, 1, 'a page read does not leak the rows into the mirror');
});

test('readSessionPage: long session returns only the newest N messages + their parts, in order', async () => {
  const base = new MemoryStorage();
  await base.open(scope);
  const storage = hostFacade(base, HOST0);
  const mutations = [{ store: 'sessions', key: SESSION, op: 'put', doc: { id: SESSION, account_id: 'acc_1', rev: 1, server_seq: 1, deleted: 0, updated_at: NOW } }];
  const TOTAL = 130;
  const ts = (n) => `2026-01-01T${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}:00.000Z`;
  for (let i = 1; i <= TOTAL; i += 1) {
    const id = `m_${String(i).padStart(3, '0')}`;
    mutations.push({
      store: 'messages',
      key: id,
      op: 'put',
      doc: msg(id, ts(i)),
    });
    mutations.push({
      store: 'parts',
      key: `${id}:1`,
      op: 'put',
      doc: partDoc(`${id}:1`, id, `text ${i}`, 0, 1, {
        session_id: SESSION,
        created_at: ts(i),
      }),
    });
  }
  // Another session's rows interleave with the same timestamps — they must not leak in.
  for (let i = 1; i <= 5; i += 1) {
    mutations.push({
      store: 'messages',
      key: `other_${i}`,
      op: 'put',
      doc: msg(`other_${i}`, ts(i), { session_id: 'ses_other' }),
    });
    mutations.push({
      store: 'parts',
      key: `other_${i}:1`,
      op: 'put',
      doc: partDoc(`other_${i}:1`, `other_${i}`, 'other', 0, 1, {
        session_id: 'ses_other',
        created_at: ts(i),
      }),
    });
  }
  await storage.commitEvents(mutations, 1);

  const engine = new QueryEngine({ storage });
  await engine.hydrate();
  assert.equal(
    engine.stats.documents,
    1,
    '130 messages + 130 parts + 5 other rows are on disk — the mirror holds only the session row',
  );

  const page = await engine.readSessionPage(SESSION);
  assert.equal(page.messages.length, 100, 'default page = 100 (Web INITIAL_PAGE)');
  assert.deepEqual(
    page.messages.map((doc) => doc.id),
    Array.from({ length: 100 }, (_, i) => `m_${String(i + 31).padStart(3, '0')}`),
    'the newest 100, oldest→newest (created_at, id)',
  );
  assert.equal(page.has_more, true, '130 > 100: older messages exist outside the page');
  assert.equal(page.parts.length, 100, 'only the page messages’ parts');
  assert.deepEqual(
    page.parts.map((doc) => doc.message_id).sort(),
    page.messages.map((doc) => doc.id).sort(),
    'no older-page message and no other-session part mixed in',
  );
  const pageMessageIds = new Set(page.messages.map((doc) => doc.id));
  assert.equal(
    page.parts.every((doc) => pageMessageIds.has(doc.message_id)),
    true,
    'older-page parts and other-session parts are excluded',
  );

  const small = await engine.readSessionPage(SESSION, { limit: 10 });
  assert.deepEqual(
    small.messages.map((doc) => doc.id),
    Array.from({ length: 10 }, (_, i) => `m_${String(i + 121).padStart(3, '0')}`),
  );
  assert.equal(small.has_more, true);
  assert.equal(small.parts.length, 10);

  const all = await engine.readSessionPage(SESSION, { limit: 200 });
  assert.equal(all.messages.length, TOTAL);
  assert.equal(all.messages[0].id, 'm_001');
  assert.equal(all.messages[TOTAL - 1].id, `m_${String(TOTAL).padStart(3, '0')}`);
  assert.equal(all.has_more, false);
  assert.equal(all.parts.length, TOTAL);

  const none = await engine.readSessionPage(SESSION, { limit: 0 });
  assert.deepEqual(none.messages, []);
  assert.deepEqual(none.parts, []);
  assert.equal(none.has_more, true, 'limit 0 still reports that messages exist');
});

test('readSessionPage merges unflushed event rows and tombstones from the mirror', async () => {
  const base = new MemoryStorage();
  await base.open(scope);
  const storage = hostFacade(base, HOST0);
  await storage.commitEvents(
    [
      { store: 'sessions', key: SESSION, op: 'put', doc: { id: SESSION, account_id: 'acc_1', rev: 1, server_seq: 1, deleted: 0, updated_at: NOW } },
      { store: 'messages', key: 'm1', op: 'put', doc: msg('m1', '2026-01-01T00:00:01.000Z') },
    ],
    1,
  );
  const engine = new QueryEngine({ storage });
  await engine.hydrate();
  // An event row that write-behind has not flushed yet (only in the mirror),
  // plus a tombstone hiding the persisted m1.
  engine.applyDocs('messages', [
    msg('m2', '2026-01-01T00:00:02.000Z'),
    msg('m1', '2026-01-01T00:00:01.000Z', { deleted: 1 }),
  ]);
  const page = await engine.readSessionPage(SESSION);
  assert.deepEqual(page.messages.map((doc) => doc.id), ['m2'], 'mirror tombstone hides storage row, new row is visible');
});

test('prefetchFrame loads a persisted part before a delta merges into it', async () => {
  const base = new MemoryStorage();
  await base.open(scope);
  const storage = hostFacade(base, HOST0);
  await storage.commitEvents(
    [
      {
        store: 'parts',
        key: 'prt_persisted',
        op: 'put',
        doc: partDoc('prt_persisted', 'm1', 'hel', 0, 1, {
          session_id: SESSION,
          created_at: '2026-01-01T00:00:01.000Z',
          last_delta_seq: 2,
        }),
      },
    ],
    2,
  );
  const engine = new QueryEngine({ storage });
  await engine.hydrate();
  assert.equal(engine.get('parts', 'prt_persisted'), undefined, 'not hydrated');
  await engine.prefetchFrame({
    type: 'part.delta',
    data: { part_id: 'prt_persisted', delta: 'lo' },
  });
  const existing = engine.get('parts', 'prt_persisted');
  assert.ok(existing, 'prefetchFrame loaded the persisted part');
  assert.equal(existing.text, 'hel');
});
