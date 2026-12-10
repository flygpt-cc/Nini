#!/usr/bin/env node
/**
 * `T618` — write-behind dirty marking, the derived-asset indexer, and the
 * capability wiring. Design §6 / §7.3 / §8 / §9 / §15.
 *
 *   node packages/nini-client-data/scripts/search-indexer.test.mjs
 *
 * Every test here is one acceptance line of the card, in that order:
 *
 *   1. **capability** — `node:sqlite` probes `'fts5'`; a fake build without the
 *      FTS5 module still `open()`s and answers `unsupported` (P0-1: "the app does
 *      not start" is never an acceptable outcome of a probe).
 *   2. **dirty marking costs a fixed 2 statements** — measured against the same
 *      code path with `capability='none'` (where no dirty mark is written at
 *      all), so the "+2" is proved in-process instead of by trusting a comment.
 *      Row count and session fan-out are varied to prove the count is a function
 *      of *chunks*, not rows. **Both write paths pay it** (`commitEvents` and
 *      `put('parts')`, T631); every non-`parts` store pays nothing.
 *   3. **indexer fills the FTS table** — 3 sessions / 300 rows: searchable, the
 *      ledger matches `parts`, and `search_slots.next_local` equals the rows
 *      handed out.
 *   4. **pause is row-level** — pause mid-session, assert nothing advances,
 *      resume, assert it continues (one INSERT per segment in total, i.e. no
 *      restart) and the reason is observable.
 *   5. **yielding** — index while writing; the write p95 stays under the
 *      single-segment budget (§16 #5: 150 ms desktop).
 *   6. **crash resume** — close the instance mid-rebuild (a segment boundary is
 *      the only place a crash can happen), reopen, assert the rebuild finishes
 *      and no half/duplicate row survives.
 *   7. **idle is idle** — after the queue drains, zero statements over 300 ms
 *      (no polling timer, no write amplification).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackageWithSqlite();
const {
  DESKTOP_SEGMENT,
  FTS_LOCAL_BITS,
  NodeSqlExecutor,
  SqliteStorage,
  deriveFtsRowId,
} = await loadSqlitePackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-search-indexer-'));
let fileCounter = 0;
const freshPath = () => path.join(tmp, `db-${(fileCounter += 1)}.db`);
const NOW = '2026-12-10T12:00:00.000Z';
const now = () => NOW;
const scope = { server_id: 'srv_idx', user_id: 'usr_idx', account_key: 'idx00001' };
const HOST = 'host0';
const OTHER = 'otherhost';

test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Every storage a test opens is closed here even when the test throws before its
 * own `close()`: an open indexer holds a timer, and a live timer keeps node:test
 * from exiting (the first run of this file did exactly that).
 */
const live = new Set();
const track = (storage) => {
  live.add(storage);
  return storage;
};
test.after(async () => {
  for (const storage of live) await storage.close().catch(() => undefined);
  live.clear();
});

/** One text part; `message_id` differs per row so identities never merge. */
function part({ session, index, text, message = `msg_${session}_${index}` }) {
  const id = `${session}:${index}`;
  return {
    id,
    message_id: message,
    session_id: session,
    type: 'text',
    text,
    created_at: NOW,
    updated_at: NOW,
    last_delta_seq: 0,
    account_id: 'acc_idx',
    rev: index + 1,
    server_seq: index + 1,
    deleted: 0,
  };
}

const putPart = (doc) => ({ op: 'put', store: 'parts', key: doc.id, doc });

/** Counting wrapper: every real statement is counted, transactions separately. */
function counting(inner) {
  const calls = { sql: 0, txn: 0, by: { exec: 0, get: 0, all: 0, run: 0 } };
  const wrap = {
    exec: (sql) => {
      calls.sql += 1;
      calls.by.exec += 1;
      return inner.exec(sql);
    },
    get: (sql, params) => {
      calls.sql += 1;
      calls.by.get += 1;
      return inner.get(sql, params);
    },
    all: (sql, params) => {
      calls.sql += 1;
      calls.by.all += 1;
      return inner.all(sql, params);
    },
    run: (sql, params) => {
      calls.sql += 1;
      calls.by.run += 1;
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
  };
  const reset = () => {
    calls.sql = 0;
    calls.txn = 0;
    calls.by.exec = 0;
    calls.by.get = 0;
    calls.by.all = 0;
    calls.by.run = 0;
  };
  return { executor: wrap, calls, reset };
}

/**
 * A real driver that refuses FTS5 exactly the way a build compiled without the
 * module does: every `… USING fts5 …` throws `no such module: fts5`. The option
 * list is also hidden, so the probe has to take its *structural* path (and fail
 * there), not short-circuit on a pragma.
 */
function noFts(inner) {
  const guard = (sql) => {
    if (/USING\s+fts5/i.test(sql)) throw new Error('no such module: fts5');
  };
  return {
    exec: (sql) => {
      guard(sql);
      return inner.exec(sql);
    },
    get: (sql, params) => {
      guard(sql);
      if (/pragma_compile_options/i.test(sql)) throw new Error('no such pragma: compile_options');
      return inner.get(sql, params);
    },
    all: (sql, params) => {
      guard(sql);
      return inner.all(sql, params);
    },
    run: (sql, params) => {
      guard(sql);
      return inner.run(sql, params);
    },
    begin: () => inner.begin(),
    commit: () => inner.commit(),
    rollback: () => inner.rollback(),
  };
}

async function waitFor(check, { timeout = 10_000, interval = 10, label = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timeout waiting for ${label}`);
    await sleep(interval);
  }
}

/** Every session is idle: nothing queued, nothing dirty, nothing building. */
async function waitIdle(storage) {
  const db = storage.executor;
  return waitFor(
    async () => {
      const stats = await storage.searchIndexStats();
      const building = Number(
        (await db.get("SELECT count(*) AS n FROM search_sessions WHERE status = 'building'")).n,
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

const countRows = async (db, sql, params = []) => Number((await db.get(sql, params)).n);

/** Open a storage with the test-wide fast scheduler unless overridden. */
async function openStorage({ path: file = ':memory:', searchIndex = {}, capability = 'real', searchScope } = {}) {
  const driver = new NodeSqlExecutor({ path: file });
  const counted = counting(capability === 'real' ? driver : noFts(driver));
  const storage = new SqliteStorage({
    executor: counted.executor,
    now,
    searchScope,
    searchIndex: { debounceMs: 0, yieldMs: 0, ...searchIndex },
    onClose: () => driver.close(),
  });
  await storage.open(scope);
  return { storage: track(storage), calls: counted.calls, reset: counted.reset };
}

/* ========================================================= 1. capability */

test('capability: node:sqlite probes fts5 and records it in meta', async () => {
  const { storage } = await openStorage();
  const db = storage.executor;
  assert.equal(storage.searchCapability, 'fts5');
  assert.equal((await db.get("SELECT value FROM meta WHERE key = 'search_capability'")).value, 'fts5');
  assert.equal(Number((await db.get("SELECT value FROM meta WHERE key = 'search_probe_fts5'")).value), 1);
  assert.equal(Number((await db.get("SELECT value FROM meta WHERE key = 'search_probe_trigram'")).value), 1);
  assert.equal(
    Number((await db.get("SELECT value FROM meta WHERE key = 'search_probe_error'"))?.value ?? 0),
    0,
    'no probe error row on a capable build',
  );
  assert.equal(
    (await db.get("SELECT name FROM sqlite_master WHERE name = 'parts_fts'")).name,
    'parts_fts',
    'the table exists only because the probe passed',
  );
  await storage.close();

  // A build without the module: `open()` must succeed, search must say why.
  const { storage: bare } = await openStorage({ capability: 'none' });
  assert.equal(bare.searchCapability, 'none');
  assert.equal((await bare.executor.get("SELECT name FROM sqlite_master WHERE name = 'parts_fts'")), undefined);
  const result = await bare.for(HOST).search({ text: '登录流' });
  assert.equal(result.status, 'unsupported');
  assert.ok(result.reason && result.reason.length > 0, 'unsupported must carry a reason (C2)');
  const meta = await bare.executor.get("SELECT value FROM meta WHERE key = 'search_capability'");
  assert.equal(meta.value, 'none');
  await bare.close();
});

test('capability: a probe that throws downgrades to none and never fails open()', async () => {
  // A build whose probe passed but whose FTS DDL is then rejected: the failure
  // must be absorbed by the capability try/catch (P0-1: "search unavailable",
  // never "the app does not start"), and counted as `search_probe_error`.
  const driver = new NodeSqlExecutor({ path: freshPath() });
  const sabotaged = {
    exec: (sql) => {
      if (/CREATE VIRTUAL TABLE IF NOT EXISTS parts_fts/i.test(sql)) {
        throw new Error('vfs refuses the fts5 table');
      }
      return driver.exec(sql);
    },
    get: (sql, params) => driver.get(sql, params),
    all: (sql, params) => driver.all(sql, params),
    run: (sql, params) => driver.run(sql, params),
    begin: () => driver.begin(),
    commit: () => driver.commit(),
    rollback: () => driver.rollback(),
  };
  const storage = new SqliteStorage({ executor: sabotaged, now, onClose: () => driver.close() });
  await storage.open(scope);
  assert.equal(storage.searchCapability, 'none');
  assert.match(String(storage.searchCapabilityReason), /refuses the fts5 table/);
  assert.ok(Number((await driver.get("SELECT value FROM meta WHERE key = 'search_probe_error'")).value) >= 1);
  assert.equal((await driver.get("SELECT name FROM sqlite_master WHERE name = 'parts_fts'")), undefined);
  assert.equal((await storage.for(HOST).search({ text: '登录流' })).status, 'unsupported');
  await storage.close();
});

/* ===================================================== 2. dirty statements */

/**
 * `commitEvents` of `rows` parts split over `sessions`. Returns the statement
 * count of the commit alone (open() is excluded by the reset).
 */
async function countCommit(rows, sessions) {
  const real = await openStorage({ searchIndex: { debounceMs: 60_000 } });
  const bare = await openStorage({ capability: 'none' });
  const docs = [];
  for (let i = 0; i < rows; i += 1) {
    docs.push(part({ session: `ses_${i % sessions}`, index: i, text: `正文 ${i} 登录流程` }));
  }
  real.reset();
  bare.reset();
  await real.storage.for(HOST).commitEvents(docs.map(putPart), 1);
  await bare.storage.for(HOST).commitEvents(docs.map(putPart), 1);
  const out = { rows, sessions, fts: real.calls.sql, none: bare.calls.sql };
  await real.storage.close();
  await bare.storage.close();
  return out;
}

test('dirty: one session batch costs exactly +2 statements, independent of rows', async () => {
  const one = await countCommit(1, 1);
  const many = await countCommit(500, 1);
  assert.equal(one.fts - one.none, 2, 'dirty UPSERT + sessions INSERT');
  assert.equal(many.fts - many.none, 2, 'still +2 for 500 rows of one session');
  assert.equal(many.fts, one.fts, 'the cost is independent of the row count');

  // 500 *different* sessions stay inside the fixed chunk: 2 statements, and the
  // bound for larger fan-out is 2 × ceil(S / 500).
  const fanout = await countCommit(500, 500);
  assert.equal(fanout.fts - fanout.none, 2, '500 sessions still one chunk');
  assert.equal(fanout.fts, one.fts, 'no per-session statement (the "遍历会话" defect)');
  assert.equal(2 * Math.ceil(500 / 500), 2, 'the documented upper bound');
});

/**
 * `put(store)` of `rows` docs split over `sessions`, counted on the FTS build
 * and on a `capability='none'` build. `open()` is excluded by the reset; the
 * indexer is parked (debounce 60 s) so no background statement can land inside
 * the measurement.
 */
async function countPut(rows, sessions, { store = 'parts', realOptions = {} } = {}) {
  const real = await openStorage({ searchIndex: { debounceMs: 60_000 }, ...realOptions });
  const bare = await openStorage({ capability: 'none', searchIndex: { debounceMs: 60_000 } });
  const docs = [];
  for (let i = 0; i < rows; i += 1) {
    docs.push(
      store === 'parts'
        ? part({ session: `ses_${i % sessions}`, index: i, text: `put 路径 ${i}` })
        : { id: `msg_${i}`, session_id: `ses_${i % sessions}`, role: 'user', created_at: NOW },
    );
  }
  real.reset();
  bare.reset();
  await real.storage.for(HOST).put(store, docs);
  await bare.storage.for(HOST).put(store, docs);
  const out = { rows, sessions, fts: real.calls.sql, none: bare.calls.sql };
  await real.storage.close();
  await bare.storage.close();
  return out;
}

test('dirty: put(parts) costs exactly +2 statements, independent of rows and fan-out', async () => {
  // T631: `put('parts')` is the other public way to write part text, so it owes
  // the same dirty mark `commitEvents` pays — one deduplicated UPSERT plus one
  // `DO NOTHING`, no matter how many rows or sessions share the batch.
  const one = await countPut(1, 1);
  const many = await countPut(500, 1);
  const fanout = await countPut(500, 500);
  assert.equal(one.fts - one.none, 2, 'dirty UPSERT + sessions INSERT');
  assert.equal(many.fts - many.none, 2, 'still +2 for 500 rows of one session');
  assert.equal(fanout.fts - fanout.none, 2, 'still +2 for 500 rows across 500 sessions');
  assert.equal(many.fts, one.fts, 'the cost is independent of the row count');
  assert.equal(fanout.fts, one.fts, 'no per-session statement (the "遍历会话" defect)');
});

test('dirty: put() of every non-parts store stays statement-identical to a no-FTS build', async () => {
  // Only `parts` carries searchable text. `messages` / `sessions` writes are the
  // same single-row path the benchmark gates on and must pay nothing.
  for (const store of ['messages', 'sessions']) {
    for (const rows of [1, 500]) {
      const counted = await countPut(rows, 1, { store });
      assert.equal(
        counted.fts,
        counted.none,
        `put('${store}', ${rows}) sends the same ${counted.none} statements with and without the index`,
      );
    }
  }
});

test('dirty: put(parts) is statement-identical to a no-FTS build when the index is off', async () => {
  // `capability='none'` (probe said no) and `searchScope='off'` (caller said no)
  // both disable the mark entirely: nothing to dirty, nothing to notify.
  const disabled = await countPut(500, 500, { realOptions: { capability: 'none' } });
  assert.equal(disabled.fts, disabled.none, 'capability=none: zero extra statements');
  const off = await countPut(500, 500, { realOptions: { searchScope: 'off' } });
  assert.equal(off.fts, off.none, 'scope=off: zero extra statements, even at 500 sessions');
  assert.equal(off.fts, disabled.none, 'scope=off costs exactly the no-FTS build');
});

test('dirty: put(parts) leaves one dirty row per session and a repeat put only bumps rev', async () => {
  const { storage } = await openStorage({ searchIndex: { debounceMs: 60_000 } });
  const db = storage.executor;
  const docs = Array.from({ length: 3 }, (_, i) =>
    part({ session: 'ses_put_one', index: i, text: `put 正文 ${i}` }),
  );
  await storage.for(HOST).put('parts', docs);
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_dirty'), 1, '3 rows, one session');
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_sessions'), 1);
  assert.equal(Number((await db.get('SELECT rev FROM search_dirty')).rev), 1);

  await storage.for(HOST).put('parts', docs);
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_dirty'), 1, 'still one row');
  assert.equal(Number((await db.get('SELECT rev FROM search_dirty')).rev), 2, 'rev bumped, not duplicated');
  assert.equal((await db.get('SELECT status FROM search_sessions')).status, 'pending');

  // Three separate sessions: three dirty rows, three ledger rows.
  const spread = ['ses_put_a', 'ses_put_b', 'ses_put_c'].map((session, i) =>
    part({ session, index: i, text: `put 分散 ${i}` }),
  );
  await storage.for(HOST).put('parts', spread);
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_dirty'), 4);
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_sessions'), 4);
  await storage.close();
});

test('dirty: text written only through put(parts) is searchable after the indexer runs', async () => {
  // The defect this test pins: `put('parts')` used to leave no dirty mark, so
  // this text was written, `scan` returned it, and `search` never did.
  const { storage } = await openStorage();
  await storage.for(HOST).put(
    'parts',
    Array.from({ length: 3 }, (_, i) =>
      part({ session: 'ses_put_search', index: i, text: `仅通过 put 写入的登陆链路 ${i}` }),
    ),
  );
  await waitIdle(storage);
  const found = await storage.for(HOST).search({ text: '登陆链路' });
  assert.equal(found.status, 'ok');
  assert.equal(found.items.length, 3, 'every put-written row is in the index');
  assert.ok(found.items.every((hit) => hit.sessionId === 'ses_put_search'));
  const db = storage.executor;
  assert.equal(
    (await db.get('SELECT status FROM search_sessions WHERE session_id = ?', ['ses_put_search'])).status,
    'indexed',
  );
  await storage.close();
});

test('dirty: 500 rows of one session leave exactly one dirty row and one session row', async () => {
  const { storage } = await openStorage({ searchIndex: { debounceMs: 60_000 } });
  const docs = Array.from({ length: 500 }, (_, i) =>
    part({ session: 'ses_hot', index: i, text: `流式写入 ${i}` }),
  );
  await storage.for(HOST).commitEvents(docs.map(putPart), 1);
  const db = storage.executor;
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_dirty'), 1);
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_sessions'), 1);
  assert.equal(
    Number((await db.get('SELECT rev FROM search_dirty')).rev),
    1,
    'one commit is one revision regardless of its 500 rows',
  );
  assert.equal((await db.get('SELECT status FROM search_sessions')).status, 'pending');
  await storage.close();
});

test('dirty: a remove learns the session before deleting the row', async () => {
  const { storage } = await openStorage({ searchIndex: { debounceMs: 60_000 } });
  const db = storage.executor;
  const doc = part({ session: 'ses_remove', index: 0, text: '将被删除的正文' });
  await storage.for(HOST).put('parts', [doc]);
  await db.run('DELETE FROM search_dirty');
  await db.run('DELETE FROM search_sessions');
  await storage.for(HOST).commitEvents([{ op: 'remove', store: 'parts', key: doc.id }], 1);
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_dirty'), 1, 'the session was recovered');
  assert.equal((await db.get('SELECT session_id FROM search_dirty')).session_id, 'ses_remove');
  await storage.close();
});

test('dirty: remove(parts) marks the session so the indexer clears its postings', async () => {
  // T635: the defect this pins — `remove('parts')` deleted the source row but
  // wrote no dirty mark, so the deleted body stayed in `parts_fts` (a retention
  // and disk problem) until a D2/D3 reconciliation happened to sweep it. No
  // reconciliation is run here: the dirty mark alone must make the indexer clear
  // the session, or the index and its ledger disagree.
  const { storage } = await openStorage();
  const db = storage.executor;
  const docs = Array.from({ length: 3 }, (_, i) =>
    part({ session: 'ses_remove_idx', index: i, text: `待删除的正文 ${i} 登录流` }),
  );
  await storage.for(HOST).put('parts', docs);
  await waitIdle(storage);
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM parts_fts'), 3);
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_docs'), 3);
  assert.equal((await storage.for(HOST).search({ text: '登录流' })).items.length, 3);

  const rowids = (
    await db.all('SELECT fts_rowid FROM search_docs WHERE host_id = ? AND session_id = ?', [
      HOST,
      'ses_remove_idx',
    ])
  ).map((row) => Number(row.fts_rowid));
  assert.equal(rowids.length, 3);

  await storage.for(HOST).remove('parts', docs.map((doc) => doc.id));
  await waitIdle(storage);

  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM parts_fts'), 0, 'no posting survives the delete');
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_docs'), 0, 'no ledger row survives');
  const holes = rowids.map(() => '?').join(', ');
  assert.equal(
    await countRows(db, `SELECT count(*) AS n FROM parts_fts WHERE rowid IN (${holes})`, rowids),
    0,
    'the exact deleted postings are gone, not just the count',
  );
  assert.equal((await storage.for(HOST).search({ text: '登录流' })).items.length, 0, 'search finds nothing');
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_dirty'), 0, 'the ledger drained');
  await storage.close();
});

test('dirty: a session emptied then re-created keeps only the new text (clear covers both)', async () => {
  // The `asset.clear` path is keyed on `search_docs` rows for the session. This
  // proves it also clears the postings of a session that is deleted to empty and
  // re-created with different text — the case a "clear only sessions with rows
  // left" bug would leak. Nothing outside `clear` is needed here.
  const { storage } = await openStorage();
  const db = storage.executor;
  await storage
    .for(HOST)
    .put('parts', [part({ session: 'ses_recycle', index: 0, text: '旧正文 登录流 甲' })]);
  await waitIdle(storage);
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM parts_fts'), 1);

  await storage.for(HOST).remove('parts', ['ses_recycle:0']);
  await storage
    .for(HOST)
    .put('parts', [part({ session: 'ses_recycle', index: 1, text: '新正文 支付流 乙' })]);
  await waitIdle(storage);

  assert.equal((await storage.for(HOST).search({ text: '登录流' })).items.length, 0, 'old text gone');
  const fresh = await storage.for(HOST).search({ text: '支付流' });
  assert.equal(fresh.items.length, 1, 'new text indexed');
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_docs'), 1, 'exactly the new row');
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM parts_fts'), 1, 'no stale posting');
  await storage.close();
});

/**
 * `remove(store, keys)` of `keys` docs spread `keysPerSession` per session,
 * counted on the FTS build and on a `capability='none'` build. The indexer is
 * parked (debounce 60 s) so no background statement lands inside the measure.
 * `selects` / `dirty` isolate the two pieces of the T635 overhead from the
 * per-key DELETEs that both builds pay.
 */
async function countRemove({ keys, keysPerSession = 1, store = 'parts', realOptions = {} }) {
  const real = await openStorage({ searchIndex: { debounceMs: 60_000 }, ...realOptions });
  const bare = await openStorage({ capability: 'none', searchIndex: { debounceMs: 60_000 } });
  const docs = [];
  for (let i = 0; i < keys; i += 1) {
    const session = `ses_rm_${Math.floor(i / keysPerSession)}`;
    docs.push(
      store === 'parts'
        ? part({ session, index: i, text: `删除路径 ${i}` })
        : { id: `msg_rm_${i}`, session_id: session, role: 'user', created_at: NOW },
    );
  }
  await real.storage.for(HOST).put(store, docs);
  await bare.storage.for(HOST).put(store, docs);
  real.reset();
  bare.reset();
  const rawKeys = docs.map((doc) => doc.id);
  await real.storage.for(HOST).remove(store, rawKeys);
  await bare.storage.for(HOST).remove(store, rawKeys);
  const out = {
    keys,
    fts: real.calls.sql,
    none: bare.calls.sql,
    selects: real.calls.by.all - bare.calls.by.all,
    dirty: real.calls.by.run - bare.calls.by.run,
    // T625 round 3: the absolute breakdown on the FTS build. `probe` is a `get`,
    // so it cancels in the FTS-vs-bare delta; measured directly so the new
    // statement is visible instead of hidden behind an unchanged total.
    realAll: real.calls.by.all,
    realGet: real.calls.by.get,
    realDirty: real.calls.by.run - keys,
    bareGet: bare.calls.by.get,
  };
  await real.storage.close();
  await bare.storage.close();
  return out;
}

test('dirty: remove(parts) costs 1 SELECT + 2 dirty marks + 1 vector probe, independent of keys', async () => {
  // T635 measured +1 SELECT / +2 statements for the FTS dirty mark. T625 round
  // 3 adds the vector cleanup to the **same** API (`remove('parts')` deletes a
  // part, so it deletes the part's vector too), and the only statement it adds
  // to a vector-free database is the one presence probe:
  //
  //   1 batched session SELECT  (shared with the FTS path; only runs when needed)
  // + 2 dirty statements        (UPSERT + ledger INSERT, T635)
  // + 1 vector presence probe   (`SELECT 1 FROM part_vectors LIMIT 1`, a `get`)
  // = 4 fixed, whatever the key count.
  //
  // The FTS-vs-bare **delta** stays 3 because both builds pay the probe — that
  // is why the probe is asserted on the absolute counts, not the delta, and why
  // the test must not use an empty `part_vectors` to make the delta look clean.
  // 500 keys — one session or 500 — stay inside the fixed chunk, so this
  // overhead does not grow with the key count; only the per-key DELETE does
  // (paid by both).
  const one = await countRemove({ keys: 1 });
  const many = await countRemove({ keys: 500, keysPerSession: 500 });
  const fanout = await countRemove({ keys: 500, keysPerSession: 1 });
  for (const [label, r] of [
    ['1 key', one],
    ['500 keys / 1 session', many],
    ['500 keys / 500 sessions', fanout],
  ]) {
    assert.equal(r.realAll, 1, `${label}: one batched SELECT for the sessions`);
    assert.equal(r.realDirty, 2, `${label}: dirty UPSERT + ledger INSERT`);
    assert.equal(r.realGet, 1, `${label}: one vector presence probe, never per row`);
    assert.equal(
      r.realAll + r.realDirty + r.realGet,
      4,
      `${label}: fixed overhead is 1 SELECT + 2 marks + 1 probe`,
    );
    assert.equal(r.bareGet, 1, `${label}: the probe also runs with FTS unavailable`);
    assert.equal(r.fts - r.none, 3, `${label}: FTS-only delta (the probe cancels)`);
  }
});

test('dirty: remove() of non-parts stores and the disabled index sends zero extra statements', async () => {
  // Only `parts` carries searchable text; a no-FTS build and a scope-off build
  // have nothing to dirty. All three must be statement-identical to the bare
  // build — no SELECT, no mark, no notify.
  for (const store of ['messages', 'sessions']) {
    const counted = await countRemove({ keys: 500, keysPerSession: 1, store });
    assert.equal(counted.fts, counted.none, `remove('${store}') sends the same statements`);
    assert.equal(counted.selects, 0, `remove('${store}') runs no session lookup`);
    assert.equal(counted.dirty, 0, `remove('${store}') writes no dirty mark`);
  }
  const disabled = await countRemove({
    keys: 500,
    keysPerSession: 500,
    realOptions: { capability: 'none' },
  });
  assert.equal(disabled.fts, disabled.none, 'capability=none: zero extra statements');
  const off = await countRemove({
    keys: 500,
    keysPerSession: 500,
    realOptions: { searchScope: 'off' },
  });
  assert.equal(off.fts, off.none, 'scope=off: zero extra statements');
});

test('dirty: remove(parts) is idempotent and never touches another host (C7/C12)', async () => {
  // Deleting the same batch twice must not throw, and a removal on host A must
  // not clear a posting that belongs to host B — the rowid partition and the
  // session-scoped clear are what keep the two apart (C7/C12).
  const { storage } = await openStorage();
  const db = storage.executor;
  const aDoc = part({ session: 'ses_iso_a', index: 0, text: '登录流程 A 的正文' });
  const bDoc = part({ session: 'ses_iso_b', index: 0, text: '登录流程 B 的正文' });
  await storage.for(HOST).put('parts', [aDoc]);
  await storage.for(OTHER).put('parts', [bDoc]);
  await waitIdle(storage);
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM parts_fts'), 2);

  const aRowids = (
    await db.all('SELECT fts_rowid FROM search_docs WHERE host_id = ? AND session_id = ?', [
      HOST,
      'ses_iso_a',
    ])
  ).map((row) => Number(row.fts_rowid));

  await storage.for(HOST).remove('parts', [aDoc.id]);
  await waitIdle(storage);

  assert.equal((await storage.for(HOST).search({ text: '登录流程' })).items.length, 0, 'A is gone');
  const b = await storage.for(OTHER).search({ text: '登录流程' });
  assert.equal(b.items.length, 1, 'B is untouched');
  assert.equal(b.items[0].sessionId, 'ses_iso_b');
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_docs WHERE host_id = ?', [OTHER]), 1);
  const aHoles = aRowids.map(() => '?').join(', ');
  assert.equal(
    await countRows(db, `SELECT count(*) AS n FROM parts_fts WHERE rowid IN (${aHoles})`, aRowids),
    0,
    "A's postings are gone",
  );
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM parts_fts'), 1, "only B's posting remains");

  // Idempotent: the rows are already gone, so a second remove is a no-op.
  await storage.for(HOST).remove('parts', [aDoc.id]);
  await waitIdle(storage);
  assert.equal((await storage.for(OTHER).search({ text: '登录流程' })).items.length, 1, 'B still untouched');
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM parts_fts'), 1);
  await storage.close();
});

/* ========================================================= 3. indexer */

test('indexer: 3 sessions / 300 rows become searchable, ledger and slots agree', async () => {
  const { storage } = await openStorage();
  const db = storage.executor;
  const sessions = ['ses_a', 'ses_b', 'ses_c'];
  const docs = [];
  for (const session of sessions) {
    for (let i = 0; i < 100; i += 1) {
      docs.push(
        part({
          session,
          index: i,
          text:
            i % 10 === 0
              ? `继续攻克登录流程的全部细节 ${session} #${i}`
              : `${session} 第 ${i} 条普通正文`,
        }),
      );
    }
  }
  await storage.for(HOST).commitEvents(docs.map(putPart), 1);
  const stats = await waitIdle(storage);

  assert.ok(stats.search_index_builds_total >= 1, 'the background loop ran');
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_docs'), 300);
  assert.equal(
    await countRows(db, 'SELECT count(*) AS n FROM parts WHERE text IS NOT NULL'),
    300,
    'one ledger row per indexable part',
  );
  const hits = await db.all("SELECT rowid FROM parts_fts WHERE parts_fts MATCH '\"登录流\"'");
  assert.equal(hits.length, 30, 'every 10th row carries the phrase');

  const slot = Number((await db.get('SELECT slot FROM hosts WHERE host_id = ?', [HOST])).slot);
  const nextLocal = Number(
    (await db.get('SELECT next_local FROM search_slots WHERE host_id = ?', [HOST])).next_local,
  );
  assert.equal(nextLocal, 300, 'rowids handed out = rows indexed');
  assert.equal(
    await countRows(
      db,
      'SELECT count(*) AS n FROM search_docs WHERE host_slot = ? AND fts_rowid >= ? AND fts_rowid < ?',
      [slot, slot * FTS_LOCAL_BITS, (slot + 1) * FTS_LOCAL_BITS],
    ),
    300,
    'every rowid is inside this host range (D12)',
  );
  for (const session of sessions) {
    assert.equal(
      (await db.get('SELECT status FROM search_sessions WHERE session_id = ?', [session])).status,
      'indexed',
    );
  }

  // The port actually answers, with the shape C13 asks for.
  const found = await storage.for(HOST).search({ text: '登录流', limit: 5 });
  assert.equal(found.status, 'ok');
  assert.ok(found.items.length > 0);
  for (const hit of found.items) {
    assert.equal(hit.host, HOST);
    assert.ok(sessions.includes(hit.sessionId), `sessionId is set (${hit.sessionId})`);
    assert.ok(hit.messageId.startsWith('msg_'));
    assert.ok(hit.partId.includes(':'));
    assert.ok(Number.isFinite(hit.score));
  }

  // Missing text is the one legal empty page (C6), not a shortfall. The page now
  // also carries the C9/C16 annotations, so assert the *contract* state rather
  // than exact object identity: an empty `ok` with no `shortfall` is "no such
  // string", anything else is the bug C6/C14 exist to catch.
  const none = await storage.for(HOST).search({ text: 'ZZZ不存在zzz' });
  assert.equal(none.status, 'ok');
  assert.deepEqual(none.items, []);
  assert.equal(none.shortfall, undefined, 'an absent string is not a shortfall');
  assert.equal(none.historyComplete, true, 'C16: a caught-up host says so on every ok page');
  assert.equal(none.partial, false, 'C9: the index is complete for this host');
  assert.equal(none.indexedRows, none.totalRows, 'C9: partial=false ⇒ indexed == total');

  // The 1–2 character boundary (§4): too short cross-session, a `LIKE` inside
  // one session (C11), never a silent empty page.
  assert.deepEqual(await storage.for(HOST).search({ text: '登' }), {
    status: 'need_more_chars',
    minChars: 3,
  });
  const inside = await storage.for(HOST).search({ text: '登', sessionId: 'ses_a' });
  assert.equal(inside.status, 'ok');
  assert.equal(inside.items.length, 10, 'the 10 marked rows of ses_a');
  assert.ok(inside.items.every((hit) => hit.sessionId === 'ses_a'));
  await storage.close();
});

test('indexer: cross-host isolation — host B never sees host A text (C7)', async () => {
  const { storage } = await openStorage();
  const db = storage.executor;
  await storage
    .for(HOST)
    .commitEvents([part({ session: 'ses_a', index: 0, text: '登录流程 A 的正文' })].map(putPart), 1);
  await storage
    .for(OTHER)
    .commitEvents([part({ session: 'ses_b', index: 0, text: '登录流程 B 的正文' })].map(putPart), 2);
  await waitIdle(storage);
  const a = await storage.for(HOST).search({ text: '登录流程' });
  const b = await storage.for(OTHER).search({ text: '登录流程' });
  assert.equal(a.items.length, 1);
  assert.equal(b.items.length, 1);
  assert.equal(a.items[0].sessionId, 'ses_a');
  assert.equal(b.items[0].sessionId, 'ses_b');
  assert.equal(Number((await db.get('SELECT next_local FROM search_slots WHERE host_id = ?', [HOST])).next_local), 1);
  await storage.close();
});

/* ============================================================ 4. pause */

test('pause: stops between segments, keeps the watermark, resumes without restarting', async () => {
  const db = new NodeSqlExecutor({ path: ':memory:' });
  const counted = counting(db);
  let paused = false;
  let segments = 0;
  let ftsInserts = 0;
  const storage = new SqliteStorage({
    executor: {
      ...counted.executor,
      run: (sql, params) => {
        if (/INSERT INTO parts_fts/i.test(sql)) ftsInserts += 1;
        return counted.executor.run(sql, params);
      },
    },
    now,
    searchIndex: {
      debounceMs: 1,
      yieldMs: 0,
      // 10 rows/segment ⇒ 40 segments for 400 rows: enough to pause in the middle.
      segmentRows: 10,
      onEvent: (event) => {
        if (event.type !== 'segment') return;
        segments += 1;
        if (segments === 3 && !paused) {
          paused = true;
          storage.pauseSearchIndex('low_battery');
        }
      },
    },
    onClose: () => db.close(),
  });
  await storage.open(scope);
  const docs = Array.from({ length: 400 }, (_, i) =>
    part({ session: 'ses_pause', index: i, text: `暂停测试正文 ${i} 登录流` }),
  );
  await storage.for(HOST).commitEvents(docs.map(putPart), 1);

  await waitFor(() => paused, { label: 'the pause' });
  // Nothing may advance after the pause: two samples 80 ms apart are equal.
  const frozen = await countRows(storage.executor, 'SELECT count(*) AS n FROM search_docs');
  assert.ok(frozen > 0 && frozen < 400, `paused mid-rebuild (${frozen} rows)`);
  await sleep(80);
  assert.equal(await countRows(storage.executor, 'SELECT count(*) AS n FROM search_docs'), frozen);
  const pausedStats = await storage.searchIndexStats();
  assert.equal(pausedStats.search_index_paused_reason, 'low_battery');
  assert.equal(
    (await storage.executor.get("SELECT value FROM meta WHERE key = 'search_paused_reason'")).value,
    'low_battery',
  );

  storage.resumeSearchIndex();
  const stats = await waitIdle(storage);
  assert.equal(await countRows(storage.executor, 'SELECT count(*) AS n FROM search_docs'), 400);
  assert.equal(
    await countRows(storage.executor, 'SELECT count(DISTINCT fts_rowid) AS n FROM search_docs'),
    400,
    'no duplicate rowid',
  );
  // 400 rows / 10 per segment = 40 INSERTs. A restart would have inserted more.
  assert.equal(ftsInserts, 40, 'resumed from the watermark, not from the top');
  assert.equal(stats.search_index_failures_total, 0);
  await storage.close();
});

/* ========================================================== 5. yielding */

test('yielding: writes during a rebuild stay under the single-segment budget', async () => {
  const { storage } = await openStorage({ searchIndex: { segmentRows: 12 } });
  const big = Array.from({ length: 3000 }, (_, i) =>
    part({ session: 'ses_big', index: i, text: `大会话正文 ${i} `.padEnd(900, 'x') }),
  );
  await storage.for(HOST).commitEvents(big.map(putPart), 1);

  // Wait until the rebuild is actually running (the debounce timer is a
  // macrotask, so the write loop below would otherwise win the race).
  const before = await waitFor(
    async () => {
      const stats = await storage.searchIndexStats();
      return stats.search_index_segments_total >= 1 ? stats : null;
    },
    { label: 'the first segment' },
  );

  // Write a different session while the big one is rebuilding; each write must
  // wait at most the one segment that is running (§16 #5).
  const latencies = [];
  for (let i = 0; i < 20; i += 1) {
    const doc = part({ session: 'ses_writer', index: i, text: `并发写 ${i}` });
    const started = process.hrtime.bigint();
    await storage.for(HOST).commitEvents([putPart(doc)], i + 2);
    latencies.push(Number(process.hrtime.bigint() - started) / 1e6);
    await sleep(1);
  }
  const after = await storage.searchIndexStats();
  assert.ok(
    after.search_index_segments_total > before.search_index_segments_total,
    'the rebuild really was running concurrently',
  );
  const sorted = [...latencies].sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  const max = sorted[sorted.length - 1];
  console.log(
    `  [yielding] write p95=${p95.toFixed(1)} ms max=${max.toFixed(1)} ms ` +
      `(segments ${before.search_index_segments_total}→${after.search_index_segments_total})`,
  );
  assert.ok(p95 <= DESKTOP_SEGMENT.batchBytes / 1024, `write p95 ${p95.toFixed(1)} ms ≤ 150 ms`);
  assert.ok(max <= 400, `no write swallowed a whole session (max ${max.toFixed(1)} ms)`);
  await storage.close();
});

/* ======================================================= 6. crash resume */

test('crash: a dropped instance resumes on reopen with no half rows left behind', async () => {
  const file = freshPath();
  const docs = Array.from({ length: 300 }, (_, i) =>
    part({ session: 'ses_crash', index: i, text: `崩溃续跑正文 ${i} 登录流` }),
  );

  let segments = 0;
  let closePromise = null;
  const driverA = new NodeSqlExecutor({ path: file });
  const storageA = new SqliteStorage({
    executor: driverA,
    now,
    searchIndex: {
      debounceMs: 0,
      yieldMs: 0,
      segmentRows: 10,
      onEvent: (event) => {
        if (event.type !== 'segment') return;
        segments += 1;
        if (segments === 2 && closePromise === null) {
          // Simulate the process dying at a segment boundary: stop the loop and
          // close the driver without ever finalising the session. Not awaited
          // from inside the indexer's own callback (that would deadlock).
          closePromise = storageA.close().then(() => driverA.close());
        }
      },
    },
  });
  await storageA.open(scope);
  await storageA.for(HOST).commitEvents(docs.map(putPart), 1);
  await waitFor(() => closePromise !== null, { label: 'the simulated crash' });
  await closePromise;

  // The mid-build state is `building` with some committed segments.
  const inspect = new NodeSqlExecutor({ path: file });
  assert.equal(
    (await inspect.get('SELECT status FROM search_sessions WHERE session_id = ?', ['ses_crash'])).status,
    'building',
  );
  const half = Number((await inspect.get('SELECT count(*) AS n FROM search_docs')).n);
  assert.ok(half > 0 && half < 300, `a partial build survived the crash (${half} rows)`);
  const burned = Number(
    (await inspect.get('SELECT next_local FROM search_slots WHERE host_id = ?', [HOST])).next_local,
  );
  assert.equal(burned, half, 'every committed segment handed out its rowids exactly once');
  await inspect.close();

  // Reopen: `open()` resets building → pending, the rebuild clears and redoes.
  const { storage } = await openStorage({ path: file });
  await waitIdle(storage);
  const db = storage.executor;
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM search_docs'), 300);
  assert.equal(await countRows(db, 'SELECT count(DISTINCT fts_rowid) AS n FROM search_docs'), 300);
  assert.equal(await countRows(db, "SELECT count(*) AS n FROM parts_fts WHERE parts_fts MATCH '\"登录流\"'"), 300);
  assert.equal(
    await countRows(
      db,
      'SELECT count(*) AS n FROM search_docs d LEFT JOIN parts p ON p.storage_key = d.storage_key WHERE p.storage_key IS NULL',
    ),
    0,
    'no orphan ledger row from the interrupted build',
  );
  assert.equal(
    Number((await db.get('SELECT next_local FROM search_slots WHERE host_id = ?', [HOST])).next_local),
    burned + 300,
    'the rebuild allocates new numbers: a rowid is never reused (§7.3)',
  );
  assert.equal(
    await countRows(db, 'SELECT count(*) AS n FROM search_docs WHERE fts_rowid < ?', [burned]),
    0,
    'the crashed segments\' numbers were burned, not handed out again',
  );
  await storage.close();
});

/* ======================================================= wipe goes with data */

test('wipeScope: the index is wiped with the data, not left as searchable text', async () => {
  const { storage } = await openStorage();
  const db = storage.executor;
  await storage
    .for(HOST)
    .commitEvents([part({ session: 'ses_wipe', index: 0, text: '擦除前可搜的登录流正文' })].map(putPart), 1);
  await waitIdle(storage);
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM parts_fts'), 1);

  await storage.wipeScope();
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM parts_fts'), 0, 'no postings survive');
  for (const table of ['search_docs', 'search_sessions', 'search_dirty', 'search_slots']) {
    assert.equal(await countRows(db, `SELECT count(*) AS n FROM ${table}`), 0, `${table} cleared`);
  }
  assert.equal(await countRows(db, 'SELECT count(*) AS n FROM parts'), 0);
  await storage.close();
});

/* ============================================================== 7. idle */
test('idle: a drained indexer sends zero statements and leaves no timer', async () => {
  const { storage, calls, reset } = await openStorage();
  await storage
    .for(HOST)
    .commitEvents(
      Array.from({ length: 40 }, (_, i) => part({ session: 'ses_idle', index: i, text: `空闲 ${i}` }))
        .map(putPart),
      1,
    );
  await waitIdle(storage);
  reset();
  await sleep(300);
  assert.equal(calls.sql, 0, 'no polling query while idle');
  assert.equal(calls.txn, 0, 'no transaction while idle');
  assert.equal((await storage.searchIndexStats()).search_index_queued_sessions, 0);
  await storage.close();
});

/* ================================================== rowid helper (pure) */

test('rowid: the two halves are combined in exactly one place (§7.3)', () => {
  assert.equal(deriveFtsRowId(0, 0), 0);
  assert.equal(deriveFtsRowId(1, 0), 2 ** 40);
  assert.equal(deriveFtsRowId(1023, 2 ** 40 - 1), 1023 * 2 ** 40 + 2 ** 40 - 1);
  assert.ok(Number.isSafeInteger(deriveFtsRowId(1023, 2 ** 40 - 1)));
  assert.throws(() => deriveFtsRowId(-1, 0), /non-negative/);
});
