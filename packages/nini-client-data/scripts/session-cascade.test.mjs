#!/usr/bin/env node
/**
 * `T640` — **`session.deleted` is the only frame the service sends, and it must
 * take the transcript with it.**
 *
 *   node packages/nini-client-data/scripts/session-cascade.test.mjs
 *
 * What the service does (read from the source, not guessed —
 * `apps/nini-service/nini_service/runtime_stub.py:delete_session`): it deletes
 * `messages`, `parts` and `sessions` rows **physically** (every descendant
 * included) and emits exactly **one** `session.deleted` per session. It never
 * emits `message.deleted` and never tombstones a part individually, so on a
 * client the only trace is the session tombstone.
 *
 * Before T640 that left the deleted session's `messages`, its `parts` (with the
 * text) and both vector tables in the database for ever: "deleted" grew the
 * database. The acceptance lines of the card, in order:
 *
 *   1. a session with 20 messages / 40 parts / vectors → `session.deleted` →
 *      no 7-day grace: that session is 0/0/0 and its `session_vector` row is
 *      gone; session B is untouched;
 *   2. out of order: a part/message that arrives **after** the tombstone is
 *      removed by the next purge (the verification pass), not kept for ever;
 *   3. idempotent: the same `session.deleted` replayed twice does not throw and
 *      does not delete twice;
 *   4. interrupt/resume: a purge killed mid-session resumes to the same final
 *      set as one shot, no row deleted twice and none lost;
 *   5. statement counts: the write path is unchanged (a part of a deleted
 *      session costs what a normal part costs), a cascade batch is ≤500 rows,
 *      and a fully-drained verification pass is one statement per 500 deleted
 *      sessions;
 *   6. `EXPLAIN QUERY PLAN` proves the three cascade statements are index
 *      lookups, not `SCAN`s.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';

installWatchdog();

const outDir = buildPackageWithSqlite();
const { EventApplier, NodeSqlExecutor, SqliteStorage } = await loadSqlitePackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-session-cascade-'));
let fileCounter = 0;
const freshPath = () => path.join(tmp, `db-${(fileCounter += 1)}.db`);
const NOW = '2026-12-10T12:00:00.000Z';
const now = () => NOW;
const scope = { server_id: 'srv_casc', user_id: 'usr_casc', account_key: 'casc0001' };
const HOST = 'host0';
const MODEL = 'test-embed-4';

test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const live = new Set();
test.after(async () => {
  for (const storage of live) await storage.close().catch(() => undefined);
  live.clear();
});

function counting(inner) {
  const calls = { sql: 0, txn: 0 };
  return {
    calls,
    reset: () => {
      calls.sql = 0;
      calls.txn = 0;
    },
    executor: {
      exec: (sql) => {
        calls.sql += 1;
        return inner.exec(sql);
      },
      get: (sql, params) => {
        calls.sql += 1;
        return inner.get(sql, params);
      },
      all: (sql, params) => {
        calls.sql += 1;
        return inner.all(sql, params);
      },
      run: (sql, params) => {
        calls.sql += 1;
        return inner.run(sql, params);
      },
      begin: () => {
        calls.txn += 1;
        return inner.begin();
      },
      commit: () => {
        calls.txn += 1;
        return inner.commit();
      },
      rollback: () => {
        calls.txn += 1;
        return inner.rollback();
      },
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, { timeout = 10_000, interval = 10, label = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timeout waiting for ${label}`);
    await sleep(interval);
  }
}

async function waitIdle(storage) {
  return waitFor(
    async () => {
      const stats = await storage.searchIndexStats();
      const building = Number(
        (
          await storage.executor.get(
            "SELECT count(*) AS n FROM search_sessions WHERE status = 'building'",
          )
        ).n,
      );
      return stats.search_index_queued_sessions === 0 &&
        stats.search_index_lag_sessions === 0 &&
        building === 0
        ? stats
        : null;
    },
    { label: 'the indexer to drain' },
  );
}

const countRows = async (exec, sql, params = []) => Number((await exec.get(sql, params)).n);

async function openStorage({ path: file = ':memory:', purge = {} } = {}) {
  const driver = new NodeSqlExecutor({ path: file });
  const counted = counting(driver);
  const storage = new SqliteStorage({
    executor: counted.executor,
    now,
    searchIndex: { debounceMs: 0, yieldMs: 0 },
    searchReconcile: { intervalMs: 600_000 },
    purge: { intervalMs: 0, ...purge },
    onClose: () => driver.close(),
  });
  await storage.open(scope);
  live.add(storage);
  return { storage, calls: counted.calls, reset: counted.reset };
}

/* ------------------------------------------------------------- fixtures */

function part({ session, index, message = `msg_${session}_${index}`, text }) {
  const id = `${session}:${index}`;
  return {
    id,
    message_id: message,
    session_id: session,
    type: 'text',
    text: text ?? `${session} 正文 ${index}`,
    created_at: NOW,
    updated_at: NOW,
    last_delta_seq: 0,
    account_id: 'acc_casc',
    rev: index + 1,
    server_seq: index + 1,
    deleted: 0,
  };
}

function message({ id, session }) {
  return {
    id,
    session_id: session,
    created_at: NOW,
    updated_at: NOW,
    account_id: 'acc_casc',
    rev: 1,
    server_seq: 1,
    deleted: 0,
  };
}

const vector = (seed) => Float32Array.from([seed, seed + 1, seed + 2, seed + 3]);

/** Seed one session: `messages` rows, `parts` rows and part vectors. */
async function seedSession(storage, { session, messages, parts, vectors }) {
  const view = storage.for(HOST);
  await view.put(
    'messages',
    Array.from({ length: messages }, (_, i) => message({ id: `msg_${session}_${i}`, session })),
  );
  await view.put(
    'parts',
    Array.from({ length: parts }, (_, i) => part({ session, index: i })),
  );
  for (let i = 0; i < vectors; i += 1) {
    await storage.setPartVector(HOST, `${session}:${i}`, session, MODEL, vector(i + 1));
  }
}

/** One applier per test: frames are ordered, so a fresh one would buffer a gap. */
function wire() {
  return new EventApplier({ host: HOST, accountId: 'acc_casc', now });
}

/** The real wire path: a `session.deleted` frame projected by the applier. */
async function pushSessionDeleted(view, applier, { session, seq }) {
  const applied = applier.push({
    v: 1,
    seq,
    type: 'session.deleted',
    session,
    data: { session_id: session },
  });
  assert.equal(applied.kind, 'applied');
  assert.equal(applied.mutations[0].doc.deleted, 1, 'session.deleted projects a tombstone');
  await view.commitEvents(applied.mutations, seq);
  return applied;
}

/** Run the reclaimer until it has nothing left (the measurement runs need a clean state). */
async function drainAll(storage) {
  for (let i = 0; i < 20; i += 1) {
    const result = await storage.runPurge(HOST, { maxBatches: 1000 });
    if (result.lag === 0) return result;
  }
  throw new Error('drainAll: the reclaimer did not converge');
}

/* ================================== 1. the cascade takes the transcript */

test('cascade: session.deleted removes messages, parts, vectors and the session mean — no 7-day grace', async () => {
  const { storage } = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;
  const applier = wire();

  await seedSession(storage, { session: 'ses_a', messages: 20, parts: 40, vectors: 6 });
  await seedSession(storage, { session: 'ses_b', messages: 20, parts: 40, vectors: 3 });
  await waitIdle(storage);

  // The nasty shape: three vectors were written for `ses_a`, then one of them
  // lost its `part_vectors` row (a half-finished model switch / a crash between
  // the two writes). The mean now counts a vector that is no longer there, so
  // backing the remaining ones out can never reach zero on its own — the
  // explicit `session_vector` delete is what has to close it.
  await exec.run('DELETE FROM part_vectors WHERE storage_key = ?', [`${HOST}:ses_a:2`]);

  assert.deepEqual(
    {
      messages: await countRows(exec, 'SELECT count(*) AS n FROM messages'),
      parts: await countRows(exec, 'SELECT count(*) AS n FROM parts'),
      docs: await countRows(exec, 'SELECT count(*) AS n FROM search_docs'),
    },
    { messages: 40, parts: 80, docs: 80 },
    'both sessions are indexed before the delete',
  );
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM part_vectors'), 8);

  await pushSessionDeleted(view, applier, { session: 'ses_a', seq: 1 });

  // Rows are young (`NOW`): only the event path can remove them, never the
  // 7-day retention. This is the point of the card.
  const result = await storage.runPurge(HOST);
  assert.equal(result.cascaded.messages, 20, 'the session cascade took its messages');
  assert.equal(result.cascaded.parts, 40, 'and its parts');
  assert.equal(result.purged.messages, 20);
  assert.equal(result.purged.parts, 40);

  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM messages WHERE session_id = 'ses_a'"),
    0,
  );
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM parts WHERE session_id = 'ses_a'"),
    0,
    'the text is physically gone',
  );
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM search_docs WHERE session_id = 'ses_a'"),
    0,
    'its ledger rows went with them',
  );
  assert.equal(
    await countRows(
      exec,
      "SELECT count(*) AS n FROM part_vectors WHERE storage_key LIKE 'host0:ses_a:%'",
    ),
    0,
    'no embedding of a purged part survives',
  );
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM session_vector WHERE session_id = 'ses_a'"),
    0,
    'the session mean is gone — including the half-backed-out shape',
  );

  // Session B: not one row fewer, and its mean is intact.
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM messages WHERE session_id = 'ses_b'"),
    20,
  );
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM parts WHERE session_id = 'ses_b'"),
    40,
  );
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM part_vectors'), 3);
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM session_vector WHERE session_id = 'ses_b'"),
    1,
  );

  // The tombstone itself is kept (it is the durable trace the next runs read).
  assert.equal(
    await countRows(
      exec,
      "SELECT count(*) AS n FROM sessions WHERE id = 'ses_a' AND doc LIKE '%\"deleted\":1%'",
    ),
    1,
    'the tombstone row itself is kept: it is the durable trace',
  );
  await storage.close();
});

/* ============================================ 2. out of order: late rows */

test('cascade: a part/message that arrives after the tombstone is purged by the next run', async () => {
  const { storage } = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;
  const applier = wire();

  await seedSession(storage, { session: 'ses_a', messages: 2, parts: 4, vectors: 0 });
  await waitIdle(storage);
  await pushSessionDeleted(view, applier, { session: 'ses_a', seq: 1 });
  await storage.runPurge(HOST);
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts'), 0);
  await waitIdle(storage);

  // The replay/out-of-order case: the tombstone has already been applied and
  // the cascade already ran, and *then* a part and a message of that session
  // arrive. Nothing may drop them at write time (T631: the write path may not
  // grow a statement), so the reclaimer has to find them.
  const lateMessage = applier.push({
    v: 1,
    seq: 2,
    type: 'message.updated',
    session: 'ses_a',
    data: { message: { id: 'msg_late' } },
  });
  const latePart = applier.push({
    v: 1,
    seq: 3,
    type: 'part.updated',
    session: 'ses_a',
    data: {
      message_id: 'msg_late',
      part: part({ session: 'ses_a', index: 99, message: 'msg_late' }),
    },
  });
  await view.commitEvents([...lateMessage.mutations, ...latePart.mutations], 3);
  await waitIdle(storage);
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts'), 1, 'the late part landed');
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM messages'), 1);

  // One ordinary background run — no special API, no event, no grace period.
  const result = await storage.runPurge(HOST);
  assert.equal(result.cascaded.parts, 1, 'the verification pass found the late part');
  assert.equal(result.cascaded.messages, 1, 'and the late message');
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts'), 0);
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM messages'), 0);
  assert.equal(storage.purgeStats().purge_lag, 0, 'drained: nothing awaits the next run');

  // ... and the search side follows: the late part's postings do not survive a
  // verdict that its row is gone.
  await waitIdle(storage);
  assert.equal(
    await countRows(exec, 'SELECT count(*) AS n FROM search_docs'),
    0,
    'no posting for a part that no longer exists',
  );
  await storage.close();
});

/* ================================================== 3. replayed delete */

test('cascade: the same session.deleted replayed twice does not throw and does not delete twice', async () => {
  const { storage } = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;
  const applier = wire();

  await seedSession(storage, { session: 'ses_a', messages: 3, parts: 6, vectors: 2 });
  await waitIdle(storage);
  await pushSessionDeleted(view, applier, { session: 'ses_a', seq: 1 });
  const first = await storage.runPurge(HOST);
  assert.equal(first.cascaded.messages, 3);
  assert.equal(first.cascaded.parts, 6);

  // The same event again: a resubscribe replays it, the applier may hand the
  // same tombstone back. It must be a no-op, not an error and not a second count.
  await pushSessionDeleted(view, applier, { session: 'ses_a', seq: 2 });
  const second = await storage.runPurge(HOST);
  assert.equal(second.cascaded.messages, 0);
  assert.equal(second.cascaded.parts, 0);
  assert.equal(second.purged.messages, 0);
  assert.equal(second.purged.parts, 0);
  assert.ok(second.batches > 0, 'the run still probes; it just finds nothing to delete');
  assert.equal(storage.purgeStats().purge_lag, 0);

  const third = await storage.runPurge(HOST);
  assert.equal(third.purged.parts + third.purged.messages, 0);
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts'), 0);
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM part_vectors'), 0);
  await storage.close();
});

/* ================================================ 4. interrupt / resume */

test('cascade: a purge killed mid-session resumes to the one-shot result, no repeat and no loss', async () => {
  const file = freshPath();
  const first = await openStorage({ path: file });
  // 600 parts: the cascade needs two pages of 500, so two batches are not
  // enough for one session's parts.
  await seedSession(first.storage, { session: 'ses_a', messages: 1, parts: 600, vectors: 0 });
  await waitIdle(first.storage);
  await pushSessionDeleted(first.storage.for(HOST), wire(), { session: 'ses_a', seq: 1 });

  const partial = await first.storage.runPurge(HOST, { maxBatches: 2 });
  assert.equal(partial.cascaded.messages, 1, 'messages are one page');
  assert.equal(partial.cascaded.parts, 500, 'a page is at most 500 rows');
  assert.ok(partial.lag > 0, 'the session is still open: that is what purge_lag reports');
  assert.equal(first.storage.purgeStats().purge_paused_reason, 'budget-exhausted');
  // The process dies here: no `close()`-time flush, no journal, nothing.
  const left = await countRows(first.storage.executor, 'SELECT count(*) AS n FROM parts');
  assert.equal(left, 100, 'only the second page is left');
  await first.storage.close();

  const second = await openStorage({ path: file });
  const runs = [];
  for (let i = 0; i < 10; i += 1) {
    const result = await second.storage.runPurge(HOST, { maxBatches: 2 });
    runs.push(result.cascaded.parts);
    if (result.cascaded.parts === 0 && result.purged.parts === 0) break;
  }
  assert.ok(
    runs.every((n) => n <= 500),
    `every page is ≤500 rows (${runs.join(', ')})`,
  );
  assert.equal(
    runs.reduce((sum, n) => sum + n, 0),
    100,
    'the resumed runs deleted exactly the 100 that were left — no repeat, no loss',
  );
  assert.equal(await countRows(second.storage.executor, 'SELECT count(*) AS n FROM parts'), 0);
  assert.equal(second.storage.purgeStats().purge_lag, 0);
  await second.storage.close();

  // One shot on the same shape must reach the same set.
  const oneShot = await openStorage();
  await seedSession(oneShot.storage, { session: 'ses_a', messages: 1, parts: 600, vectors: 0 });
  await waitIdle(oneShot.storage);
  await pushSessionDeleted(oneShot.storage.for(HOST), wire(), { session: 'ses_a', seq: 1 });
  const all = await oneShot.storage.runPurge(HOST, { maxBatches: 64 });
  assert.equal(all.cascaded.parts, 600);
  assert.equal(
    await countRows(oneShot.storage.executor, 'SELECT count(*) AS n FROM parts'),
    0,
    'the batch split is invisible in the final set',
  );
  await oneShot.storage.close();
});

/* ==================================================== 5. statement counts */

test('cascade: the write path is unchanged, a batch is ≤500 rows, a drained verification page is one statement', async () => {
  const { storage, calls, reset } = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;
  const applier = wire();

  await seedSession(storage, { session: 'ses_a', messages: 1, parts: 2, vectors: 0 });
  await waitIdle(storage);
  await pushSessionDeleted(view, applier, { session: 'ses_a', seq: 1 });
  await storage.runPurge(HOST);

  // A part of a **deleted** session is written with exactly the statements of a
  // normal part: the mechanism is the reclaimer, not a write-time check (T631).
  reset();
  await view.put('parts', [part({ session: 'ses_live', index: 0 })]);
  const plain = { sql: calls.sql, txn: calls.txn };
  reset();
  await view.put('parts', [part({ session: 'ses_a', index: 5 })]);
  const deletedSessionPart = { sql: calls.sql, txn: calls.txn };
  assert.deepEqual(
    deletedSessionPart,
    plain,
    'writing a part of a tombstoned session costs what a live part costs',
  );

  // And a tombstone event costs what a live session write costs (the hint is a
  // `Set#add`, not a statement).
  reset();
  await view.commitEvents(
    [{ op: 'put', store: 'sessions', key: 'ses_live2', doc: { id: 'ses_live2' } }],
    10,
  );
  const liveSession = { sql: calls.sql, txn: calls.txn };
  reset();
  await view.commitEvents(
    [{ op: 'put', store: 'sessions', key: 'ses_gone2', doc: { id: 'ses_gone2', deleted: 1 } }],
    11,
  );
  const tombstoneSession = { sql: calls.sql, txn: calls.txn };
  assert.deepEqual(tombstoneSession, liveSession, 'recording a cascade hint is not a statement');

  // The verification pass: a page of deleted sessions that are all clean costs
  // **one** statement, whatever the page holds. Compare 1 vs 61 tombstones,
  // with every hint drained first so the number is the steady-state page.
  const seedTombstones = async (count, prefix, seq) => {
    await view.commitEvents(
      Array.from({ length: count }, (_, i) => ({
        op: 'put',
        store: 'sessions',
        key: `${prefix}_${i}`,
        doc: { id: `${prefix}_${i}`, deleted: 1 },
      })),
      seq,
    );
  };

  await seedTombstones(1, 'ses_t1', 20);
  await drainAll(storage);
  reset();
  await storage.runPurge(HOST);
  const one = calls.sql;

  await seedTombstones(60, 'ses_t60', 21);
  await drainAll(storage);
  reset();
  await storage.runPurge(HOST);
  const sixty = calls.sql;
  assert.equal(
    sixty,
    one,
    `a clean verification page is independent of the session count (1 tombstone: ${one}, 61: ${sixty})`,
  );
  assert.ok(sixty <= 24, `a fully-drained run stays at a small constant (measured ${sixty})`);

  // Past a page boundary the number does not move either: 661 deleted sessions
  // are still one statement per page, and a page is 500 sessions.
  await seedTombstones(600, 'ses_t600', 22);
  await drainAll(storage);
  reset();
  const pageOne = await storage.runPurge(HOST);
  const bigOne = calls.sql;
  reset();
  await storage.runPurge(HOST);
  const bigTwo = calls.sql;
  assert.equal(bigOne, one, `page 1 of 661 tombstones costs the same (${bigOne} vs ${one})`);
  assert.equal(bigTwo, one, `page 2 of 661 tombstones costs the same (${bigTwo} vs ${one})`);
  assert.ok(
    pageOne.batches <= 12,
    `a clean run spends a bounded number of batches (${pageOne.batches})`,
  );
  console.log(
    `  [cascade] statements per clean run: 1 tombstone ${one}, 61 ${sixty}, ` +
      `661 page1 ${bigOne} / page2 ${bigTwo}`,
  );
  assert.equal(
    await countRows(exec, 'SELECT count(*) AS n FROM sessions WHERE doc LIKE \'%"deleted":1%\''),
    663,
    'the tombstones are kept — they are the durable trace, not garbage',
  );
  await storage.close();

  // And a page's **row count** does not change its statement count either: the
  // same first page of a cascade, once with 40 parts and once with 1,200, sends
  // the same statements (the difference is how many pages are needed, not what
  // one page costs).
  const firstPageStatements = async (parts) => {
    const opened = await openStorage();
    await seedSession(opened.storage, { session: 'ses_page', messages: 1, parts, vectors: 0 });
    await waitIdle(opened.storage);
    await pushSessionDeleted(opened.storage.for(HOST), wire(), { session: 'ses_page', seq: 1 });
    opened.reset();
    const result = await opened.storage.runPurge(HOST, { maxBatches: 2 });
    const sent = opened.calls.sql;
    await opened.storage.close();
    return { sent, purged: result.cascaded.parts };
  };
  const small = await firstPageStatements(40);
  const big = await firstPageStatements(1200);
  assert.equal(small.purged, 40, 'the small session fits in one page');
  assert.equal(big.purged, 500, 'the big session fills one page and leaves the rest');
  assert.equal(
    big.sent,
    small.sent,
    `one page costs the same whatever it holds (40 rows: ${small.sent}, 500 rows: ${big.sent})`,
  );
  console.log(
    `  [cascade] statements for one cascade page: 40 rows ${small.sent}, 500 rows ${big.sent}`,
  );
});

/* =================================================== 6. the query plans */

test('cascade: every statement of the cascade is an index lookup, never a SCAN', async () => {
  const { storage } = await openStorage();
  const exec = storage.executor;
  const plan = async (sql, params) =>
    (await exec.all(`EXPLAIN QUERY PLAN ${sql}`, params)).map((row) => String(row.detail));

  // 1. a session's `parts`, keyed on (host_id, session_id) — `parts_host_session`.
  const partsPlan = await plan(
    'SELECT storage_key FROM parts WHERE host_id = ? AND session_id = ? LIMIT ?',
    [HOST, 'ses_a', 500],
  );
  assert.ok(
    partsPlan.some((line) => line.includes('USING INDEX parts_host_session')),
    partsPlan.join(' | '),
  );

  // 2. a session's `messages` — never a `parts`-style `message_id` scan.
  const messagesPlan = await plan(
    'DELETE FROM messages WHERE rowid IN (' +
      'SELECT rowid FROM messages WHERE host_id = ? AND session_id = ? LIMIT ?)',
    [HOST, 'ses_a', 500],
  );
  assert.ok(
    messagesPlan.some((line) => /USING (COVERING )?INDEX messages_host_session/.test(line)),
    messagesPlan.join(' | '),
  );
  assert.ok(
    !messagesPlan.some((line) => /^SCAN (messages|parts|sessions)\b/.test(line)),
    `no table scan: ${messagesPlan.join(' | ')}`,
  );

  // 3. the out-of-order verification page: the sessions page plus two `LIMIT 1`
  //    index probes per row (correlated `EXISTS`), one statement per page.
  const verifyPlan = await plan(
    'SELECT s.storage_key AS sk, s.id AS id, s.doc AS doc, ' +
      'EXISTS (SELECT 1 FROM parts p WHERE p.host_id = s.host_id ' +
      'AND p.session_id = coalesce(s.id, substr(s.storage_key, ?))) AS has_parts, ' +
      'EXISTS (SELECT 1 FROM messages m WHERE m.host_id = s.host_id ' +
      'AND m.session_id = coalesce(s.id, substr(s.storage_key, ?))) AS has_messages ' +
      'FROM sessions s WHERE s.host_id = ? AND s.storage_key > ? AND s.doc LIKE \'%"deleted":1%\' ' +
      'ORDER BY s.storage_key LIMIT ?',
    [HOST.length + 2, HOST.length + 2, HOST, '', 500],
  );
  assert.ok(
    verifyPlan.some((line) => /SEARCH s USING INDEX/.test(line)),
    `the sessions page is an index search: ${verifyPlan.join(' | ')}`,
  );
  assert.ok(
    verifyPlan.some((line) => line.includes('USING COVERING INDEX parts_host_session')),
    verifyPlan.join(' | '),
  );
  assert.ok(
    verifyPlan.some((line) => line.includes('USING COVERING INDEX messages_host_session')),
    verifyPlan.join(' | '),
  );
  assert.ok(
    !verifyPlan.some((line) => /^SCAN (messages|parts|sessions)\b/.test(line)),
    `no table scan: ${verifyPlan.join(' | ')}`,
  );

  // 4. the session mean.
  const meanPlan = await plan('DELETE FROM session_vector WHERE host_id = ? AND session_id = ?', [
    HOST,
    'ses_a',
  ]);
  assert.ok(
    meanPlan.some((line) => /SEARCH session_vector USING (COVERING )?INDEX/.test(line)),
    meanPlan.join(' | '),
  );
  await storage.close();
});
