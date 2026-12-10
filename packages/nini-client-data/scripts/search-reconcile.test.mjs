#!/usr/bin/env node
/**
 * `T619` — reconciliation: an index that breaks must be able to heal itself,
 * and no threshold may be used to hide a difference.
 *
 *   node packages/nini-client-data/scripts/search-reconcile.test.mjs
 *
 * Design: `docs/arch-design/architecture/20261210-client-search-design.md`
 * §10.2 D3/D10/D11/D12/D13, §10.3 (set difference + five slot copies), §13.2
 * C14/C17/C18, §14.2 (`deleteHost` tombstone + D13), §15 (metrics).
 *
 * The acceptance lines of the card, in order:
 *
 *   1. **C17, pure** — six deterministic fixtures + twenty seeded corpora. The
 *      assertions are the design's verbatim ones: elements, not counts; the
 *      terminal cursor normalised to `HI`; a bounded iteration count. A
 *      single-frontier implementation (the v4/v5 shape) is fed the same cases
 *      and must go red on all four it is run against.
 *   2. **D10** — extra FTS rows disappear, the two counts become equal, the
 *      orphan counter moves by exactly the number removed.
 *   3. **D11** — lost ledger rows mark their session `pending`, the missing
 *      counter moves, and the rebuilt index lands equal.
 *   4. **C18** — one extra row triggers D10 (no epsilon); a `building` session
 *      skips D3, moves `d3_skipped_building_total`, and deletes **nothing**.
 *   5. **D12** — a wrong `host_slot` marks the session pending below the 0.1%
 *      line and turns the host `indexable=false` above it.
 *   6. **D13** — a process killed between `deleteHost`'s two phases is cleaned
 *      on reopen: three counts reach zero, the tombstone row disappears, and
 *      the slot is re-issued (`MAX_SLOTS = 1` registers again).
 *   7. **C14** — a page whose hits are all orphans is labelled
 *      `{shortfall:true, reason:'all-hits-orphaned'}`, never a bare empty page.
 *   8. **No slowdown** — a write sends the same statements with the reconciler
 *      present; a write concurrent with a reconcile keeps p95 under budget; an
 *      idle storage sends zero statements.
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
  NodeSqlExecutor,
  RECONCILE_SLOT_SPAN,
  SqliteStorage,
  reconcileDiff,
} = await loadSqlitePackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-search-reconcile-'));
let fileCounter = 0;
const freshPath = () => path.join(tmp, `db-${(fileCounter += 1)}.db`);
const NOW = '2026-12-10T12:00:00.000Z';
const now = () => NOW;
const scope = { server_id: 'srv_rec', user_id: 'usr_rec', account_key: 'rec00001' };
const HOST = 'host0';

test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const live = new Set();
const track = (storage) => {
  live.add(storage);
  return storage;
};
test.after(async () => {
  for (const storage of live) await storage.close().catch(() => undefined);
  live.clear();
});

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
    account_id: 'acc_rec',
    rev: index + 1,
    server_seq: index + 1,
    deleted: 0,
  };
}
const putPart = (doc) => ({ op: 'put', store: 'parts', key: doc.id, doc });

/** Count every statement the storage sends (transactions separately). */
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
        (await storage.executor.get(
          "SELECT count(*) AS n FROM search_sessions WHERE status = 'building'",
        )).n,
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

async function openStorage({ path: file = ':memory:', searchIndex = {}, searchReconcile = {}, maxSlots } = {}) {
  const driver = new NodeSqlExecutor({ path: file });
  const counted = counting(driver);
  const storage = new SqliteStorage({
    executor: counted.executor,
    now,
    ...(maxSlots === undefined ? {} : { maxSlots }),
    searchIndex: { debounceMs: 0, yieldMs: 0, ...searchIndex },
    searchReconcile: { intervalMs: 600_000, ...searchReconcile },
    onClose: () => driver.close(),
  });
  await storage.open(scope);
  return { storage: track(storage), calls: counted.calls, reset: counted.reset, driver };
}

/** `fts \ ledger`, ascending — the reference implementation of the assertion. */
function diff(a, b) {
  const set = new Set(b);
  return a.filter((value) => !set.has(value));
}
const sorted = (values) => [...values].sort((a, b) => a - b);

/* =================================================== 1. C17, pure (six) */

const HI = 2 ** 40;
const N = 2;
const fixture = (name, fts, ledger) => ({ name, fts, ledger });
const FIXTURES = [
  fixture('F⊃D', Array.from({ length: 10 }, (_, i) => i + 1), [1, 2, 3, 4, 5]),
  fixture('D⊃F', [1, 2, 3, 4, 5], Array.from({ length: 10 }, (_, i) => i + 1)),
  fixture('交错', [1, 3, 5, 7], [2, 3, 6, 7]),
  fixture('F 空', [], [1, 2, 3]),
  fixture('D 空', [1, 3], []),
  fixture(
    '分批边界 200/N=2',
    Array.from({ length: 200 }, (_, i) => i + 1),
    Array.from({ length: 100 }, (_, i) => i * 2 + 1),
  ),
];

/** The design's C17 assertions, verbatim — used for every corpus. */
function assertC17(corpus, result, expect = {}) {
  assert.deepEqual(
    sorted(result.deleted),
    sorted(diff(corpus.fts, corpus.ledger)),
    `${corpus.name}: deleted must be the element-wise set difference (fts \\ ledger)`,
  );
  assert.deepEqual(
    sorted(result.missing),
    sorted(diff(corpus.ledger, corpus.fts)),
    `${corpus.name}: missing must be the element-wise set difference (ledger \\ fts)`,
  );
  if (expect.expectOrphans) {
    assert.ok(result.deleted.length > 0, `${corpus.name}: expected orphans (a real assertion)`);
  }
  if (expect.expectMissing) {
    assert.ok(result.missing.length > 0, `${corpus.name}: expected missing rows`);
  }
  assert.equal(result.pFts, HI, `${corpus.name}: terminal pFts must normalise to HI`);
  assert.equal(result.pDocs, HI, `${corpus.name}: terminal pDocs must normalise to HI`);
  assert.equal(result.pFts, result.pDocs);
  assert.ok(
    result.iterations <= (corpus.fts.length + corpus.ledger.length) / 2 + 2,
    `${corpus.name}: iterations ${result.iterations} must be bounded`,
  );
}

test('C17: the six deterministic fixtures satisfy the verbatim assertions', () => {
  for (const corpus of FIXTURES) {
    const r = reconcileDiff(corpus.fts, corpus.ledger, { LO: 0, HI, N, buildingRowids: [] });
    assertC17(
      corpus,
      r,
      {
        expectOrphans: corpus.name === 'F⊃D' || corpus.name === 'D 空',
        expectMissing: corpus.name === 'D⊃F' || corpus.name === 'F 空',
      },
    );
    console.log(
      `  [C17] ${corpus.name}: deleted=${r.deleted.length} missing=${r.missing.length} ` +
        `p=${r.pFts} iterations=${r.iterations}`,
    );
  }
});

test('C17: twenty seeded corpora satisfy the same assertions', () => {
  for (let seed = 1; seed <= 20; seed += 1) {
    let state = seed >>> 0;
    const random = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
    const size = 1 + Math.floor(random() * 40);
    const ftsSet = new Set();
    const ledgerSet = new Set();
    for (let i = 0; i < size; i += 1) {
      if (random() < 0.7) ftsSet.add(1 + Math.floor(random() * 500));
      if (random() < 0.7) ledgerSet.add(1 + Math.floor(random() * 500));
    }
    const corpus = {
      name: `seed ${seed}`,
      fts: [...ftsSet].sort((a, b) => a - b),
      ledger: [...ledgerSet].sort((a, b) => a - b),
    };
    const building = corpus.fts.filter(() => random() < 0.1);
    const r = reconcileDiff(corpus.fts, corpus.ledger, { LO: 0, HI, N, buildingRowids: building });
    // The reference difference must exclude building rows on both sides.
    const buildingSet = new Set(building);
    assert.deepEqual(
      sorted(r.deleted),
      sorted(diff(corpus.fts, corpus.ledger).filter((rid) => !buildingSet.has(rid))),
      `seed ${seed}: deleted`,
    );
    assert.deepEqual(
      sorted(r.missing),
      sorted(diff(corpus.ledger, corpus.fts).filter((rid) => !buildingSet.has(rid))),
      `seed ${seed}: missing`,
    );
    assert.equal(r.pFts, HI);
    assert.equal(r.pDocs, HI);
    assert.ok(r.iterations <= (corpus.fts.length + corpus.ledger.length) / 2 + 2);
  }
  console.log('  [C17] 20/20 seeded corpora green');
});

/**
 * The pre-v6 single-frontier shape: one cursor, `rid < frontier` instead of
 * set membership, and no terminal normalisation. It is *the* implementation the
 * design says must go red.
 */
function frontierReconcile(ftsRows, ledgerRows, { LO, HI: high, N: batchSize }) {
  const deleted = [];
  const missing = [];
  let p = LO;
  let iterations = 0;
  for (;;) {
    iterations += 1;
    const F = ftsRows.filter((rid) => rid > p && rid < high).slice(0, batchSize);
    const D = ledgerRows.filter((rid) => rid > p && rid < high).slice(0, batchSize);
    if (F.length === 0 && D.length === 0) break;
    const reachF = F.length < batchSize ? high : F[F.length - 1];
    const reachD = D.length < batchSize ? high : D[D.length - 1];
    const frontier = Math.min(reachF, reachD);
    if (frontier <= p) break;
    const dSet = new Set(D);
    for (const rid of F) if (rid <= frontier && !dSet.has(rid)) deleted.push(rid);
    // The v4 defect: "below the frontier" is not "in the other stream".
    for (const rid of D) if (rid < frontier) missing.push(rid);
    p = frontier;
  }
  return { deleted, missing, pFts: p, pDocs: p, iterations };
}

test('C17: the single-frontier shape goes red on 4/4 (the test has teeth)', () => {
  const victims = FIXTURES.filter((corpus) =>
    ['F⊃D', 'D⊃F', '交错', '分批边界 200/N=2'].includes(corpus.name),
  );
  let red = 0;
  for (const corpus of victims) {
    const r = frontierReconcile(corpus.fts, corpus.ledger, { LO: 0, HI, N });
    const deletedOk = JSON.stringify(sorted(r.deleted)) === JSON.stringify(sorted(diff(corpus.fts, corpus.ledger)));
    const missingOk = JSON.stringify(sorted(r.missing)) === JSON.stringify(sorted(diff(corpus.ledger, corpus.fts)));
    const terminalOk = r.pFts === HI && r.pDocs === HI;
    const iterationsOk = r.iterations <= (corpus.fts.length + corpus.ledger.length) / 2 + 2;
    const isRed = !(deletedOk && missingOk && terminalOk && iterationsOk);
    if (isRed) red += 1;
    console.log(
      `  [C17-red] ${corpus.name}: deleted=${deletedOk ? 'ok' : 'WRONG'} ` +
        `missing=${missingOk ? 'ok' : 'WRONG'} terminal=${terminalOk ? 'ok' : 'WRONG'} ` +
        `iterations=${iterationsOk ? 'ok' : 'WRONG'}`,
    );
  }
  assert.equal(red, 4, 'the frontier implementation must fail all four fixtures');
});

test('C17: building rowids are excluded but still advance the cursor', () => {
  const fts = [1, 2, 3, 4, 5];
  const ledger = [1, 2, 3, 4, 5];
  const r = reconcileDiff(fts, ledger, { LO: 0, HI, N: 2, buildingRowids: [3] });
  assert.deepEqual(r.deleted, [], 'a building row is not an orphan');
  assert.deepEqual(r.missing, [], 'a building row is not missing');
  assert.equal(r.pFts, HI, 'the cursor still reached HI');
  assert.equal(r.pDocs, HI);
});

/* ============================================ 2. D3/D10 integration */

test('D3/D10: extra FTS rows are deleted, no tolerance, counter +3', async () => {
  const { storage } = await openStorage();
  const exec = storage.executor;
  const sessions = ['ses_a', 'ses_b', 'ses_c'];
  const docs = [];
  for (const session of sessions) {
    for (let i = 0; i < 40; i += 1) {
      docs.push(part({ session, index: i, text: `登录流程正文 ${session} ${i}` }));
    }
  }
  await storage.for(HOST).commitEvents(docs.map(putPart), 1);
  await waitIdle(storage);
  const before = {
    fts: await countRows(exec, 'SELECT count(*) AS n FROM parts_fts'),
    docs: await countRows(exec, 'SELECT count(*) AS n FROM search_docs'),
  };
  assert.equal(before.fts, 120);
  assert.equal(before.docs, 120);

  const slot = Number((await exec.get('SELECT slot FROM hosts WHERE host_id = ?', [HOST])).slot);
  const nextLocal = Number(
    (await exec.get('SELECT next_local FROM search_slots WHERE host_id = ?', [HOST])).next_local,
  );
  for (let i = 0; i < 3; i += 1) {
    await exec.run('INSERT INTO parts_fts (rowid, text) VALUES (?, ?)', [
      slot * RECONCILE_SLOT_SPAN + nextLocal + 1000 + i,
      '孤儿正文登录流程',
    ]);
  }
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts_fts'), 123, 'FTS is ahead');

  // `loadSession` must not get slower because the reconciler exists.
  const loadTimings = [];
  for (let i = 0; i < 20; i += 1) {
    const started = process.hrtime.bigint();
    await storage.for(HOST).loadSession('ses_a');
    loadTimings.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  const outcome = await storage.runReconcile(HOST);
  assert.equal(outcome.deleted, 3, 'exactly the three orphans');
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts_fts'), 120);
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM search_docs'), 120);
  const afterTimings = [];
  for (let i = 0; i < 20; i += 1) {
    const started = process.hrtime.bigint();
    await storage.for(HOST).loadSession('ses_a');
    afterTimings.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const beforeMs = median(loadTimings);
  const afterMs = median(afterTimings);
  console.log(`  [D3] loadSession median ${beforeMs.toFixed(2)} ms → ${afterMs.toFixed(2)} ms`);
  assert.ok(afterMs <= beforeMs * 3 + 5, 'loadSession must not be made slower by reconcile');
  const stats = await storage.searchIndexStats();
  assert.equal(stats.search_fts_orphan_rows_deleted_total, 3, 'orphan counter +3');
  console.log(
    `  [stats] reconcile_ms last=${stats.search_reconcile_ms_last} p50=${stats.search_reconcile_ms_p50} ` +
      `orphan=${stats.search_fts_orphan_rows_deleted_total} paused=${stats.search_reconcile_paused_reason}`,
  );
  await storage.close();
});

/* ================================================== 3. D11 integration */

test('D11: lost ledger rows mark the session pending and rebuild to equality', async () => {
  const { storage } = await openStorage();
  const exec = storage.executor;
  const docs = [];
  for (const session of ['ses_a', 'ses_b', 'ses_c']) {
    for (let i = 0; i < 30; i += 1) {
      docs.push(part({ session, index: i, text: `丢行恢复正文 ${session} ${i}` }));
    }
  }
  await storage.for(HOST).commitEvents(docs.map(putPart), 1);
  await waitIdle(storage);
  const gone = await exec.all("SELECT fts_rowid FROM search_docs WHERE session_id = 'ses_a' LIMIT 3");
  for (const row of gone) {
    await exec.run('DELETE FROM search_docs WHERE fts_rowid = ?', [row.fts_rowid]);
  }
  const ftsIds = (await exec.all('SELECT rowid AS rid FROM parts_fts ORDER BY rowid')).map((r) => Number(r.rid));
  const docIds = (await exec.all('SELECT fts_rowid AS rid FROM search_docs ORDER BY fts_rowid')).map((r) => Number(r.rid));
  const outcome = await storage.runReconcile(HOST);
  assert.equal(outcome.deleted, diff(ftsIds, docIds).length, 'every orphan row is removed');
  assert.ok(outcome.missing >= 3, `missing counted (${outcome.missing})`);
  assert.ok(outcome.pendingSessions.includes('ses_a'), 'the owning session is pending');
  const status = String(
    (await exec.get("SELECT status FROM search_sessions WHERE session_id = 'ses_a'")).status,
  );
  assert.equal(status, 'pending');
  let stats = await storage.searchIndexStats();
  assert.ok(stats.search_fts_missing_rows_total >= 3, 'missing counter moved');
  await waitIdle(storage);
  console.log(
    `  [D11] deleted=${outcome.deleted} missing=${outcome.missing} ` +
      `fts=${await countRows(exec, 'SELECT count(*) AS n FROM parts_fts')} ` +
      `docs=${await countRows(exec, 'SELECT count(*) AS n FROM search_docs')}`,
  );
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts_fts'), 90);
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM search_docs'), 90);
  stats = await storage.searchIndexStats();
  assert.equal(stats.search_fts_missing_rows_total >= 3, true);
  const found = await storage.for(HOST).search({ text: '丢行恢复', limit: 200 });
  assert.equal(found.status, 'ok');
  assert.equal(found.items.length, 90, 'every row is searchable again');
  await storage.close();
});

/* ===================================================== 4. C18 */

test('C18: one extra row triggers D3; a building session skips it without deleting', async () => {
  const { storage } = await openStorage();
  const exec = storage.executor;
  await storage
    .for(HOST)
    .commitEvents(
      Array.from({ length: 5 }, (_, i) => part({ session: 'ses_c18', index: i, text: `阈值正文 ${i}` })).map(
        putPart,
      ),
      1,
    );
  await waitIdle(storage);
  const slot = Number((await exec.get('SELECT slot FROM hosts WHERE host_id = ?', [HOST])).slot);
  const nextLocal = Number(
    (await exec.get('SELECT next_local FROM search_slots WHERE host_id = ?', [HOST])).next_local,
  );
  // A difference of exactly 1 must be handled — there is no epsilon anywhere.
  await exec.run('INSERT INTO parts_fts (rowid, text) VALUES (?, ?)', [
    slot * RECONCILE_SLOT_SPAN + nextLocal + 500,
    '阈值正文',
  ]);
  const first = await storage.runReconcile(HOST);
  assert.equal(first.skippedBuilding, false);
  assert.equal(first.deleted, 1, 'the single extra row was deleted');
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts_fts'), 5);
  let stats = await storage.searchIndexStats();
  assert.equal(stats.d3_skipped_building_total, 0);

  // Now the same host has a `building` session: D3 must not run at all.
  await exec.run("UPDATE search_sessions SET status = 'building' WHERE session_id = 'ses_c18'");
  await exec.run('INSERT INTO parts_fts (rowid, text) VALUES (?, ?)', [
    slot * RECONCILE_SLOT_SPAN + nextLocal + 600,
    '阈值正文',
  ]);
  const beforeFts = await countRows(exec, 'SELECT count(*) AS n FROM parts_fts');
  const second = await storage.runReconcile(HOST);
  assert.equal(second.skippedBuilding, true);
  assert.equal(second.deleted, 0, 'nothing may be deleted while a session builds');
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts_fts'), beforeFts, 'count unchanged');
  stats = await storage.searchIndexStats();
  assert.equal(stats.d3_skipped_building_total, 1, 'd3_skipped_building_total +1');
  await storage.close();
});

/* ===================================================== 5. D12 */

test('D12: a rare wrong slot marks the session pending (below 0.1%)', async () => {
  const { storage } = await openStorage();
  const exec = storage.executor;
  const docs = [];
  for (const session of ['ses_a', 'ses_b', 'ses_c']) {
    for (let i = 0; i < 500; i += 1) {
      docs.push(part({ session, index: i, text: `槽位一致性正文 ${session} ${i}` }));
    }
  }
  await storage.for(HOST).commitEvents(docs.map(putPart), 1);
  await waitIdle(storage);
  const row = await exec.get('SELECT fts_rowid, session_id FROM search_docs LIMIT 1');
  await exec.run('UPDATE search_docs SET host_slot = host_slot + 1 WHERE fts_rowid = ?', [row.fts_rowid]);
  const outcome = await storage.runReconcile(HOST);
  assert.equal(outcome.slotMismatch, true);
  assert.equal(outcome.pausedReason, null, '1 in 3,000 is below the 0.1% line');
  assert.ok(outcome.pendingSessions.includes(String(row.session_id)));
  assert.equal(
    String((await exec.get('SELECT status FROM search_sessions WHERE session_id = ?', [row.session_id])).status),
    'pending',
  );
  const stats = await storage.searchIndexStats();
  assert.equal(stats.search_slot_mismatch_total, 1);
  assert.equal(stats.search_reconcile_paused_reason, null);
  await storage.close();
});

test('D12: a systemic wrong slot turns the host non-indexable (above 0.1%)', async () => {
  const { storage } = await openStorage();
  const exec = storage.executor;
  await storage
    .for(HOST)
    .commitEvents(
      Array.from({ length: 3 }, (_, i) => part({ session: 'ses_small', index: i, text: `系统性槽位 ${i}` })).map(
        putPart,
      ),
      1,
    );
  await waitIdle(storage);
  const row = await exec.get('SELECT fts_rowid FROM search_docs LIMIT 1');
  await exec.run('UPDATE search_docs SET host_slot = host_slot + 1 WHERE fts_rowid = ?', [row.fts_rowid]);
  const outcome = await storage.runReconcile(HOST);
  assert.equal(outcome.pausedReason, 'slot-mismatch');
  const stats = await storage.searchIndexStats();
  assert.equal(stats.search_reconcile_paused_reason, 'slot-mismatch');
  const result = await storage.for(HOST).search({ text: '系统性槽位' });
  assert.equal(result.status, 'unsupported', 'a systemic D12 stops this host, not the capability');
  assert.equal(storage.searchCapability, 'fts5', 'storage-level capability is unchanged');
  await storage.close();
});

/* ===================================================== 6. D13 */

test('D13: a deleteHost killed after phase 1 is swept on reopen and the slot is reused', async () => {
  const file = freshPath();
  const first = await openStorage({
    path: file,
    maxSlots: 1,
    searchReconcile: {
      onDeleteHostStep: () => {
        throw new Error('simulated kill after deleteHost phase 1');
      },
    },
  });
  await first.storage
    .for(HOST)
    .commitEvents(
      Array.from({ length: 10 }, (_, i) => part({ session: 'ses_kill', index: i, text: `删除中断正文 ${i}` })).map(
        putPart,
      ),
      1,
    );
  await waitIdle(first.storage);
  await assert.rejects(first.storage.deleteHost(HOST), /simulated kill/);
  const inspect = first.storage.executor;
  assert.ok(
    Number((await inspect.get('SELECT count(*) AS n FROM hosts WHERE deleting_at IS NOT NULL')).n) === 1,
    'the tombstone is committed',
  );
  assert.ok(Number((await inspect.get('SELECT count(*) AS n FROM parts_fts')).n) > 0, 'FTS rows survive');
  await first.storage.close();

  const second = await openStorage({
    path: file,
    maxSlots: 1,
    searchReconcile: { intervalMs: 10 },
  });
  const reopened = second.storage.executor;
  await waitFor(
    async () =>
      (await countRows(reopened, 'SELECT count(*) AS n FROM hosts')) === 0 &&
      (await countRows(reopened, 'SELECT count(*) AS n FROM parts_fts')) === 0 &&
      (await countRows(reopened, 'SELECT count(*) AS n FROM search_docs')) === 0 &&
      (await countRows(reopened, 'SELECT count(*) AS n FROM search_slots')) === 0,
    { label: 'D13 to sweep the tombstoned slot' },
  );
  const stats = await second.storage.searchIndexStats();
  assert.ok(stats.search_slot_reclaimed_total >= 1, 'the slot was reclaimed');

  // `MAX_SLOTS = 1`: registration only succeeds if slot 0 is really free.
  await second.storage
    .for('host1')
    .commitEvents([part({ session: 'ses_new', index: 0, text: '重新分配槽位正文' })].map(putPart), 1);
  const slotRow = await reopened.get('SELECT slot FROM hosts WHERE host_id = ?', ['host1']);
  assert.equal(Number(slotRow.slot), 0, 'slot 0 was re-issued');
  const partSlot = await reopened.get('SELECT host_slot FROM parts WHERE host_id = ?', ['host1']);
  assert.equal(Number(partSlot.host_slot), 0);
  await second.storage.close();
});

/* ===================================================== 7. C14 */

test('C14: a page of pure orphans is labelled, never a bare empty array', async () => {
  const { storage } = await openStorage();
  const exec = storage.executor;
  await storage
    .for(HOST)
    .commitEvents([part({ session: 'ses_c14', index: 0, text: '正常正文内容' })].map(putPart), 1);
  await waitIdle(storage);
  const slot = Number((await exec.get('SELECT slot FROM hosts WHERE host_id = ?', [HOST])).slot);
  const nextLocal = Number(
    (await exec.get('SELECT next_local FROM search_slots WHERE host_id = ?', [HOST])).next_local,
  );
  for (let i = 0; i < 100; i += 1) {
    await exec.run('INSERT INTO parts_fts (rowid, text) VALUES (?, ?)', [
      slot * RECONCILE_SLOT_SPAN + nextLocal + 100 + i,
      `孤儿专用词甲乙 ${i}`,
    ]);
  }
  const before = (await storage.searchIndexStats()).search_page_shortfall_total;
  const result = await storage.for(HOST).search({ text: '孤儿专用词', limit: 20 });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.items, []);
  assert.equal(result.shortfall, true, 'shortfall is part of the contract');
  assert.equal(result.reason, 'all-hits-orphaned');
  const after = (await storage.searchIndexStats()).search_page_shortfall_total;
  assert.equal(after, before + 1, 'search_page_shortfall_total +1');
  await storage.close();
});

/* ===================================================== 8. no slowdown */

test('slowdown: commitEvents sends the same statements with the reconciler installed', async () => {
  const { storage, calls, reset } = await openStorage({ searchIndex: { debounceMs: 60_000 } });
  const rows = (offset) =>
    Array.from({ length: 20 }, (_, i) =>
      part({ session: 'ses_stmt', index: offset + i, text: `语句计数正文 ${offset + i}` }),
    ).map(putPart);
  await storage.for(HOST).commitEvents(rows(0), 1); // warm the slot cache
  reset();
  await storage.for(HOST).commitEvents(rows(20), 2);
  const before = { sql: calls.sql, txn: calls.txn };
  await storage.runReconcile(HOST); // in-sync host; must not touch the write path
  reset();
  await storage.for(HOST).commitEvents(rows(40), 3);
  const after = { sql: calls.sql, txn: calls.txn };
  assert.deepEqual(after, before, `commitEvents statements unchanged (${before.sql})`);
  await storage.close();
});

test('slowdown: concurrent writes keep p95 under the segment budget during reconcile', async () => {
  const { storage } = await openStorage();
  const exec = storage.executor;
  const docs = Array.from({ length: 3000 }, (_, i) =>
    part({ session: 'ses_big', index: i, text: `对账并发正文 ${i} `.padEnd(600, 'x') }),
  );
  await storage.for(HOST).commitEvents(docs.map(putPart), 1);
  await waitIdle(storage);
  const slot = Number((await exec.get('SELECT slot FROM hosts WHERE host_id = ?', [HOST])).slot);
  const nextLocal = Number(
    (await exec.get('SELECT next_local FROM search_slots WHERE host_id = ?', [HOST])).next_local,
  );
  // Give the reconciler real work: a handful of orphans to delete.
  for (let i = 0; i < 50; i += 1) {
    await exec.run('INSERT INTO parts_fts (rowid, text) VALUES (?, ?)', [
      slot * RECONCILE_SLOT_SPAN + nextLocal + 1000 + i,
      '对账并发正文',
    ]);
  }
  const reconciling = storage.runReconcile(HOST);
  const latencies = [];
  for (let i = 0; i < 20; i += 1) {
    const started = process.hrtime.bigint();
    await storage
      .for(HOST)
      .commitEvents([part({ session: 'ses_writer', index: i, text: `并发写 ${i}` })].map(putPart), i + 2);
    latencies.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  await reconciling;
  const sortedMs = [...latencies].sort((a, b) => a - b);
  const p95 = sortedMs[Math.min(sortedMs.length - 1, Math.floor(sortedMs.length * 0.95))];
  const max = sortedMs[sortedMs.length - 1];
  console.log(`  [slowdown] write p95=${p95.toFixed(1)} ms max=${max.toFixed(1)} ms`);
  assert.ok(p95 <= 150, `write p95 ${p95.toFixed(1)} ms ≤ 150 ms`);
  assert.ok(max <= 400, `no write swallowed the whole reconcile (max ${max.toFixed(1)} ms)`);
  await storage.close();
});

test('idle: a drained storage sends zero statements', async () => {
  const { storage, calls, reset } = await openStorage();
  await storage
    .for(HOST)
    .commitEvents(
      Array.from({ length: 40 }, (_, i) => part({ session: 'ses_idle', index: i, text: `空闲 ${i}` })).map(
        putPart,
      ),
      1,
    );
  await waitIdle(storage);
  reset();
  await sleep(300);
  assert.equal(calls.sql, 0, 'no polling query while idle');
  assert.equal(calls.txn, 0, 'no transaction while idle');
  await storage.close();
});
