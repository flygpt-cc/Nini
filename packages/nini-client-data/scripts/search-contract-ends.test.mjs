#!/usr/bin/env node
/**
 * `T620` — the C1–C18 contract, run against the **three real ends**.
 *
 *   node packages/nini-client-data/scripts/search-contract-ends.test.mjs
 *
 * `scripts/search-contract.test.mjs` proves the checks *bite* (wrong
 * implementations go red). This file proves the shipped implementations
 * **satisfy them**, and it does so the only way that cannot drift: each end is
 * described by a harness (how a row is seeded, how a page is searched) and the
 * assertions come from `contract.mjs` unchanged. Which checks run is decided by
 * the implementation's self-reported capability, printed at the end as a matrix:
 *
 *   - `sqlite:fts5`        — desktop/mobile: every C-check that touches an index;
 *   - `sqlite:no-fts (none)` — the same adapter on a build without FTS5;
 *   - `memory:linear`      — the reference scan end;
 *   - `indexeddb:none`     — today's Web (no wasm executor yet, design §11).
 *
 * Plus the four transcripts the card asks for as *output* (C5 middle substring,
 * C10 replace, C12 cross-host delete, C16 historyComplete), and the onDemand /
 * cursor / session-pagination behaviour that this card changed.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';
import {
  NOW,
  runSearchContract,
  scope,
  searchCapabilityMatrix,
  verifyCoveredChecks,
} from './contract.mjs';
import { createFakeIndexedDB } from './fake-indexeddb.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackageWithSqlite();
const { MemoryStorage, IndexedDbStorage, NodeSqlExecutor, SqliteStorage, FTS_LOCAL_BITS } =
  await loadSqlitePackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const now = () => NOW;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every storage opened here is closed even when a check throws first. */
const live = new Set();
const track = (storage) => {
  live.add(storage);
  return storage;
};
test.after(async () => {
  for (const storage of live) await storage.close().catch(() => undefined);
  live.clear();
});

let seq = 0;

/** One text part; `message_id` differs per row so identities never merge. */
function partDoc(part) {
  seq += 1;
  return {
    id: part.id,
    message_id: part.messageId,
    session_id: part.sessionId ?? 'ses_default',
    type: 'text',
    text: part.text,
    created_at: NOW,
    updated_at: NOW,
    account_id: 'acc_1',
    rev: seq,
    server_seq: seq,
    deleted: 0,
  };
}

/**
 * A real driver that refuses FTS5 the way a build compiled without the module
 * does: every `… USING fts5 …` throws `no such module: fts5`, and the option list
 * is hidden so the probe has to take its structural path. Same guard as
 * `search-indexer.test.mjs`, on purpose: the "no FTS on this build" end must be
 * the *same* adapter, not a mock.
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

async function waitFor(check, { timeout = 15_000, interval = 10, label = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timeout waiting for ${label}`);
    await sleep(interval);
  }
}

/* ========================================================================= *
 * sqlite (fts5) — the full contract
 * ========================================================================= */

async function openSqlite({ check, maxSlots, capability = 'real', ...options } = {}) {
  const driver = new NodeSqlExecutor({ path: ':memory:' });
  const executor = capability === 'none' ? noFts(driver) : driver;
  const events = [];
  const storage = track(
    new SqliteStorage({
      executor,
      now,
      maxSlots: check && check.id === 'C15' ? 2 : maxSlots,
      onHostSlotEvent: (event) => events.push(event),
      onClose: () => driver.close(),
      ...options,
    }),
  );
  await storage.open(scope);
  return { storage, driver, events, db: storage.executor };
}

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

/** The `fts5` harness: real storage, real indexer, real reconciler installed. */
async function createSqliteHarness(check) {
  const { storage, db } = await openSqlite({
    check,
    searchIndex: { debounceMs: 0, yieldMs: 0 },
  });
  const view = (host) => storage.for(host);

  /**
   * Seeding goes through `commitEvents`, not `put('parts')`, for two reasons:
   * it is the path the app actually uses for event data, and it is the only one
   * that writes the `search_dirty` mark (`put('parts')` does not — a gap this
   * card found and reported, not silently worked around in production code).
   */
  const write = async (host, parts) => {
    const docs = parts.map(partDoc);
    seq += 1;
    await view(host).commitEvents(
      docs.map((doc) => ({ op: 'put', store: 'parts', key: doc.id, doc })),
      seq,
    );
  };
  const seedAndDrain = async (host, parts) => {
    await write(host, parts);
    await waitIdle(storage);
  };

  return {
    capability: storage.searchCapability,
    minChars: (kind) => view('host0').minChars(kind),
    seed: seedAndDrain,
    // C10: the same part id with new text — an update, not a new row.
    rewrite: seedAndDrain,
    // C9: write while the indexer is paused, so the "first build" state is
    // reachable deterministically instead of by racing a timer.
    async seedUnindexed(host, parts) {
      storage.pauseSearchIndex('test');
      await write(host, parts);
    },
    async drain() {
      storage.resumeSearchIndex();
      await waitIdle(storage);
    },
    search: (host, query) => view(host).search(query),
    async deleteHost(host) {
      await storage.deleteHost(host);
    },
    async searchDocCount(host) {
      return Number(
        (await db.get('SELECT count(*) AS n FROM search_docs WHERE host_id = ?', [String(host)])).n,
      );
    },
    async partCount(host) {
      return Number(
        (await db.get('SELECT count(*) AS n FROM parts WHERE host_id = ?', [String(host)])).n,
      );
    },
    async slotOf(host) {
      const row = await db.get('SELECT slot FROM hosts WHERE host_id = ?', [String(host)]);
      return row === undefined ? null : Number(row.slot);
    },
    async slotExhaustedTotal() {
      return storage.searchSlotStats.search_host_slot_exhausted_total;
    },
    /**
     * C14: build the "page window eaten by orphans" state the design describes —
     * 100 rowids inside this host's slot range that exist in `parts_fts` but have
     * no `search_docs` row, matching a text nothing else contains.
     */
    async shortfallProbe(host) {
      // The first write registers the host (and allocates its slot); only then
      // can the orphans be placed inside this host's rowid range.
      await seedAndDrain(host, [
        { id: 'prt_probe_base', messageId: 'msg_probe_base', sessionId: 'ses_probe', text: '正常正文占位' },
      ]);
      const row = await db.get('SELECT slot FROM hosts WHERE host_id = ?', [String(host)]);
      assert.ok(row, 'C14: the host must be registered before the probe');
      const slot = Number(row.slot);
      const text = '孤儿文本占满整个窗口';
      const lo = slot * FTS_LOCAL_BITS;
      for (let i = 0; i < 100; i += 1) {
        await db.run('INSERT INTO parts_fts(rowid, text) VALUES (?, ?)', [lo + 500_000 + i, text]);
      }
      return view(host).search({ text, limit: 5 });
    },
    // C16: the derived predicate `hosts.data_epoch < meta.data_epoch` (§13.6).
    // Written on the same connection while nothing else is in flight (the
    // indexer is drained), which is what `search-reconcile.test.mjs` does too.
    async staleHistory(host) {
      await db.run(
        "INSERT INTO meta (key, value) VALUES ('data_epoch', 5) ON CONFLICT(key) DO UPDATE SET value = 5",
      );
      await db.run('UPDATE hosts SET data_epoch = 0 WHERE host_id = ?', [String(host)]);
    },
    async catchUpHistory(host) {
      await db.run(
        "UPDATE hosts SET data_epoch = (SELECT value FROM meta WHERE key = 'data_epoch') WHERE host_id = ?",
        [String(host)],
      );
    },
    async queryStats() {
      return storage.searchQueryStats;
    },
    close: () => storage.close(),
  };
}

runSearchContract('search:sqlite-fts5', createSqliteHarness);

/* ========================================================================= *
 * sqlite without FTS5 — the same adapter, honestly `none` (C1/C2 on desktop)
 * ========================================================================= */

runSearchContract('search:sqlite-no-fts', async () => {
  const { storage } = await openSqlite({ capability: 'none' });
  const view = (host) => storage.for(host);
  return {
    capability: storage.searchCapability,
    async seed(host, parts) {
      const docs = parts.map(partDoc);
      seq += 1;
      await view(host).commitEvents(
        docs.map((doc) => ({ op: 'put', store: 'parts', key: doc.id, doc })),
        seq,
      );
    },
    search: (host, query) => view(host).search(query),
    close: () => storage.close(),
  };
});

/* ========================================================================= *
 * memory — `linear`
 * ========================================================================= */

runSearchContract('search:memory-linear', async () => {
  const storage = track(new MemoryStorage({ now }));
  await storage.open(scope);
  const view = (host) => storage.for(host);
  return {
    capability: view('host0').searchCapability,
    minChars: (kind) => view('host0').minChars(kind),
    async seed(host, parts) {
      const docs = parts.map(partDoc);
      seq += 1;
      await view(host).commitEvents(
        docs.map((doc) => ({ op: 'put', store: 'parts', key: doc.id, doc })),
        seq,
      );
    },
    search: (host, query) => view(host).search(query),
    close: () => storage.close(),
  };
});

/* ========================================================================= *
 * IndexedDB — today's Web: `none`
 * ========================================================================= */

let databaseCounter = 0;
runSearchContract('search:indexeddb-none', async () => {
  databaseCounter += 1;
  const storage = track(
    new IndexedDbStorage({
      factory: createFakeIndexedDB(),
      now,
      databaseName: `search-none-${databaseCounter}`,
    }),
  );
  await storage.open(scope);
  const view = (host) => storage.for(host);
  return {
    capability: view('host0').searchCapability,
    async seed(host, parts) {
      const docs = parts.map(partDoc);
      seq += 1;
      await view(host).commitEvents(
        docs.map((doc) => ({ op: 'put', store: 'parts', key: doc.id, doc })),
        seq,
      );
    },
    search: (host, query) => view(host).search(query),
    close: () => storage.close(),
  };
});

/* ========================================================================= *
 * 1. The capability matrix (which C-check runs where) and the C17/C18 pointer
 * ========================================================================= */

test('contract: the capability matrix is derived, and C17/C18 point at a live test', () => {
  const matrix = searchCapabilityMatrix();
  for (const row of matrix) {
    console.log(
      `  [matrix] ${row.id.padEnd(3)} → ${
        row.coveredBy ? `covered by ${row.coveredBy}` : row.runsOn.join(' / ') || 'none'
      }`,
    );
  }
  const fts = matrix.filter((row) => row.runsOn.includes('fts5')).map((row) => row.id);
  assert.deepEqual(
    fts,
    ['C1', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9', 'C10', 'C11', 'C12', 'C13', 'C14', 'C15', 'C16'],
    'every index-shaped check must be bound to fts5',
  );
  const linear = matrix.filter((row) => row.runsOn.includes('linear')).map((row) => row.id);
  assert.deepEqual(linear, ['C1', 'C3', 'C4', 'C6', 'C7', 'C8', 'C11', 'C13']);
  const none = matrix.filter((row) => row.runsOn.includes('none')).map((row) => row.id);
  assert.deepEqual(none, ['C1', 'C2'], 'a none end only owes C1/C2');

  const covered = verifyCoveredChecks();
  console.log(`  [matrix] covered elsewhere: ${covered.join(', ')}`);
  assert.deepEqual(covered, [
    'C17→scripts/search-reconcile.test.mjs',
    'C18→scripts/search-reconcile.test.mjs',
  ]);
});

/* ========================================================================= *
 * 2. The four transcripts, one per line, on the real sqlite end
 * ========================================================================= */

test('transcripts: C5 / C10 / C12 / C16 in isolation', async () => {
  // --- C5: a middle substring of the design's seed sentence -----------------
  {
    const harness = await createSqliteHarness({ id: 'C5' });
    await harness.seed('host0', [
      { id: 'prt_seed_mid', messageId: 'msg_seed', sessionId: 'ses_seed', text: '继续攻克登录流程的全部细节' },
    ]);
    const hit = await harness.search('host0', { text: '攻克登' });
    console.log(
      `  [C5] 攻克登 → status=${hit.status} items=${hit.items.length} partId=${hit.items[0]?.partId}`,
    );
    assert.equal(hit.items.length, 1, 'C5: the middle substring must hit once');
    await harness.close();
  }

  // --- C10: same part id, new text -----------------------------------------
  {
    const harness = await createSqliteHarness({ id: 'C10' });
    const part = { id: 'prt_replace', messageId: 'msg_replace', sessionId: 'ses_rev', text: '旧的短语 已经过期' };
    await harness.seed('host0', [part]);
    const before = await harness.search('host0', { text: '旧的短语' });
    await harness.rewrite('host0', [{ ...part, text: '新的短语 才是正文' }]);
    const oldPhrase = await harness.search('host0', { text: '旧的短语' });
    const newPhrase = await harness.search('host0', { text: '新的短语' });
    console.log(
      `  [C10] 旧的短语 ${before.items.length} → ${oldPhrase.items.length}; 新的短语 ${newPhrase.items.length}`,
    );
    assert.equal(oldPhrase.items.length, 0, 'C10: the old phrase must be gone');
    assert.equal(newPhrase.items.length, 1, 'C10: the new phrase must be there');
    await harness.close();
  }

  // --- C12: deleteHost(A) leaves B alone -----------------------------------
  {
    const harness = await createSqliteHarness({ id: 'C12' });
    const text = '删除宿主后的可见性';
    await harness.seed('hostA', [{ id: 'prt_del_a', messageId: 'msg_a', sessionId: 'ses_a', text }]);
    await harness.seed('hostB', [{ id: 'prt_del_b', messageId: 'msg_b', sessionId: 'ses_b', text }]);
    const bBefore = await harness.search('hostB', { text });
    await harness.deleteHost('hostA');
    const aAfter = await harness.search('hostA', { text });
    const bAfter = await harness.search('hostB', { text });
    const aHits = aAfter.status === 'unsupported' ? 0 : aAfter.items.length;
    console.log(
      `  [C12] A: ${aHits} hits (${aAfter.status}) · B: ${bBefore.items.length} → ${bAfter.items.length} · search_docs(A)=${await harness.searchDocCount('hostA')}`,
    );
    assert.equal(aHits, 0, "C12: A's hits are gone");
    assert.equal(bAfter.items.length, bBefore.items.length, "C12: B's hits are untouched");
    assert.equal(await harness.searchDocCount('hostA'), 0, "C12: A's ledger rows are gone");
    await harness.close();
  }

  // --- C16: historyComplete is a separate axis from partial ----------------
  {
    const harness = await createSqliteHarness({ id: 'C16' });
    await harness.seed('host0', [
      { id: 'prt_epoch', messageId: 'msg_epoch', sessionId: 'ses_epoch', text: '历史完整性必须自报' },
    ]);
    const fresh = await harness.search('host0', { text: '历史完整性' });
    await harness.staleHistory('host0');
    const stale = await harness.search('host0', { text: '历史完整性' });
    await harness.catchUpHistory('host0');
    const caughtUp = await harness.search('host0', { text: '历史完整性' });
    console.log(
      `  [C16] historyComplete: fresh=${fresh.historyComplete} stale=${stale.historyComplete} (partial=${stale.partial}) caught-up=${caughtUp.historyComplete}`,
    );
    assert.equal(fresh.historyComplete, true);
    assert.equal(stale.historyComplete, false, 'C16: stale host must say false');
    assert.equal(stale.partial, false, 'C16: partial and historyComplete are different axes');
    assert.equal(caughtUp.historyComplete, true);
    await harness.close();
  }
});

/* ========================================================================= *
 * 3. Query-shape fixes this card made (the defects it found)
 * ========================================================================= */

test('query shape: a 1-character session query paginates instead of truncating', async () => {
  const harness = await createSqliteHarness({ id: 'paging' });
  const parts = [];
  for (let i = 0; i < 5; i += 1) {
    parts.push({
      id: `prt_one_${i}`,
      messageId: `msg_one_${i}`,
      sessionId: 'ses_one',
      text: `甲 第${i}条`,
    });
  }
  await harness.seed('host0', parts);

  const seen = [];
  let cursor;
  for (let page = 0; page < 10; page += 1) {
    const result = await harness.search('host0', {
      text: '甲',
      sessionId: 'ses_one',
      limit: 2,
      ...(cursor === undefined ? {} : { cursor }),
    });
    assert.equal(result.status, 'ok', 'session paging: every page is ok');
    for (const hit of result.items) seen.push(hit.partId);
    if (result.cursor === undefined) break;
    assert.notEqual(result.cursor, cursor, 'session paging: the cursor must advance');
    cursor = result.cursor;
  }
  console.log(`  [paging] ses_one 1-char query, limit 2 → ${seen.length} hits: ${seen.join(', ')}`);
  assert.equal(seen.length, 5, 'the page union must be the whole session set (no truncation)');
  assert.equal(new Set(seen).size, 5, 'no row may repeat across pages');
  await harness.close();
});

test('query shape: a cursor from before a rebuild restarts and says so (§12.2)', async () => {
  const harness = await createSqliteHarness({ id: 'epoch' });
  const parts = [0, 1, 2, 3].map((i) => ({
    id: `prt_epoch_${i}`,
    messageId: `msg_epoch_${i}`,
    sessionId: 'ses_epoch',
    text: `纪元语料 第${i}条`,
  }));
  await harness.seed('host0', parts);
  const first = await harness.search('host0', { text: '纪元语料', limit: 2 });
  assert.equal(first.items.length, 2);
  assert.ok(first.cursor, 'page 1 must hand out a cursor');

  // A write + rebuild moves `meta.search_epoch`, which invalidates bm25 order.
  await harness.seed('host0', [
    { id: 'prt_epoch_new', messageId: 'msg_epoch_new', sessionId: 'ses_epoch', text: '纪元语料 新增' },
  ]);
  const restarted = await harness.search('host0', {
    text: '纪元语料',
    limit: 2,
    cursor: first.cursor,
  });
  // Page 1 of the *new* ranking, which is what a restart means: the bm25 order
  // moved (a shorter document now scores higher), so "same first row" would be
  // the wrong assertion — "same as a fresh page 1" is the right one.
  const fresh = await harness.search('host0', { text: '纪元语料', limit: 2 });
  console.log(
    `  [epoch] stale cursor → restarted=${restarted.restarted} reason=${restarted.reason} first=${restarted.items[0]?.partId} (fresh page1=${fresh.items[0]?.partId})`,
  );
  assert.equal(restarted.status, 'ok');
  assert.equal(restarted.restarted, true, 'a stale cursor must restart, not continue');
  assert.equal(restarted.reason, 'index_changed');
  assert.deepEqual(
    restarted.items.map((hit) => hit.partId),
    fresh.items.map((hit) => hit.partId),
    'a restart re-runs page 1 of the current ranking (it does not continue the stale one)',
  );
  await harness.close();
});

/* ========================================================================= *
 * 3b. An unreadable cursor must be *reported*, not silently treated as page 1
 * ========================================================================= */

test('cursor: an unreadable cross-session cursor restarts page 1 and says cursor-unreadable', async () => {
  const harness = await createSqliteHarness({ id: 'cursor-unreadable' });
  const parts = [0, 1, 2, 3].map((i) => ({
    id: `prt_c_${i}`,
    messageId: `msg_c_${i}`,
    sessionId: 'ses_cursor',
    text: `游标语料 第${i}条`,
  }));
  await harness.seed('host0', parts);
  const page1 = await harness.search('host0', { text: '游标语料', limit: 2 });
  assert.equal(page1.restarted, undefined, 'a first page is not a restart');

  // The pre-epoch format the card just replaced: `v1.<float score>.<rowid>`.
  const legacy = await harness.search('host0', {
    text: '游标语料',
    limit: 2,
    cursor: 'v1.-1.4e-6.123',
  });
  console.log(
    `  [cursor-unreadable] cross-session legacy cursor → status=${legacy.status} restarted=${legacy.restarted} reason=${legacy.reason} items=${legacy.items.length}`,
  );
  assert.equal(legacy.status, 'ok', 'an unreadable cursor is still a servable page');
  assert.equal(legacy.restarted, true, 'a cursor that was given but cannot be read is a restart');
  assert.equal(legacy.reason, 'cursor-unreadable', 'and it must not claim `index_changed`');
  assert.deepEqual(
    legacy.items.map((hit) => hit.partId),
    page1.items.map((hit) => hit.partId),
    'the restart really is page 1, not a silently-continued page 2',
  );
  await harness.close();
});

test('cursor: an unreadable session cursor restarts page 1 and says cursor-unreadable', async () => {
  const harness = await createSqliteHarness({ id: 'cursor-unreadable-session' });
  const parts = [];
  for (let i = 0; i < 4; i += 1) {
    parts.push({
      id: `prt_s_${i}`,
      messageId: `msg_s_${i}`,
      sessionId: 'ses_cursor_one',
      text: `乙 第${i}条`,
    });
  }
  await harness.seed('host0', parts);
  const page1 = await harness.search('host0', { text: '乙', sessionId: 'ses_cursor_one', limit: 2 });
  const legacy = await harness.search('host0', {
    text: '乙',
    sessionId: 'ses_cursor_one',
    limit: 2,
    cursor: 'v1.not-json',
  });
  console.log(
    `  [cursor-unreadable] session legacy cursor → status=${legacy.status} restarted=${legacy.restarted} reason=${legacy.reason} items=${legacy.items.length}`,
  );
  assert.equal(legacy.status, 'ok');
  assert.equal(legacy.restarted, true, 'the session path must report it too');
  assert.equal(legacy.reason, 'cursor-unreadable');
  assert.deepEqual(
    legacy.items.map((hit) => hit.partId),
    page1.items.map((hit) => hit.partId),
    'page 1 again, explicitly — never a silent replay',
  );
  await harness.close();
});

test('cursor: a real page-2 cursor is never mistaken for a restart', async () => {
  const harness = await createSqliteHarness({ id: 'cursor-normal' });
  const parts = [0, 1, 2, 3].map((i) => ({
    id: `prt_n_${i}`,
    messageId: `msg_n_${i}`,
    sessionId: 'ses_normal',
    text: `正常游标 第${i}条`,
  }));
  await harness.seed('host0', parts);
  const page1 = await harness.search('host0', { text: '正常游标', limit: 2 });
  const page2 = await harness.search('host0', { text: '正常游标', limit: 2, cursor: page1.cursor });
  // The two ways of saying "no cursor" must both stay quiet.
  const absent = await harness.search('host0', { text: '正常游标', limit: 2 });
  const empty = await harness.search('host0', { text: '正常游标', limit: 2, cursor: '' });
  console.log(
    `  [cursor-normal] page1 restarted=${page1.restarted} · page2 restarted=${page2.restarted} items=${page2.items.length} · absent=${absent.restarted} empty=${empty.restarted}`,
  );
  assert.equal(page2.restarted, undefined, 'a valid cursor must not be flagged as a restart');
  assert.equal(page2.reason, undefined, 'no reason on a normal page');
  assert.notDeepEqual(
    page2.items.map((hit) => hit.partId),
    page1.items.map((hit) => hit.partId),
    'page 2 really is page 2',
  );
  assert.equal(absent.restarted, undefined, 'no cursor ⇒ no restart signal');
  assert.equal(empty.restarted, undefined, 'an empty cursor is "no cursor", not "unreadable"');
  await harness.close();
});

/* ========================================================================= *
 * 4. onDemand (design §11): no enumerate, requestIndex, hard budget
 * ========================================================================= */

test('onDemand: no history enumeration, requestIndex indexes exactly one session', async () => {
  const { storage, db } = await openSqlite({
    searchScope: 'onDemand',
    searchIndex: { debounceMs: 0, yieldMs: 0 },
  });
  const host = 'host0';
  // A normal write (the "open a session" path) allocates the host + its slot.
  const liveDoc = partDoc({
    id: 'prt_live',
    messageId: 'msg_live',
    sessionId: 'ses_live',
    text: '在线会话的正文',
  });
  seq += 1;
  await storage
    .for(host)
    .commitEvents([{ op: 'put', store: 'parts', key: liveDoc.id, doc: liveDoc }], seq);
  await waitIdle(storage);

  // History that the app never opened: written straight to `parts`, so no ledger
  // row and no dirty mark — exactly what a v3 → v4 upgrade leaves behind.
  const slot = Number((await db.get('SELECT slot FROM hosts WHERE host_id = ?', [host])).slot);
  const historical = partDoc({
    id: 'prt_hist',
    messageId: 'msg_hist',
    sessionId: 'ses_hist',
    text: '历史会话里的登录流程',
  });
  await db.run(
    'INSERT INTO parts (storage_key, host_id, host_slot, id, message_id, session_id, text, doc) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      `${host}:${historical.id}`,
      host,
      slot,
      historical.id,
      historical.message_id,
      'ses_hist',
      historical.text,
      JSON.stringify(historical),
    ],
  );

  // §11 ②: the full-history entry point must be a no-op on this scope.
  assert.deepEqual(await storage.startSearchIndex(), { sessions: 0, rows: 0 });
  await sleep(30);
  assert.equal(
    Number((await db.get("SELECT count(*) AS n FROM search_sessions WHERE session_id = 'ses_hist'")).n),
    0,
    'onDemand must not enumerate history (no ledger row appears)',
  );
  const before = await storage.for(host).search({ text: '历史会话里的登录流程' });
  assert.equal(before.status, 'ok');
  assert.equal(before.items.length, 0, 'the unrequested session is not searchable yet');

  // §8.3: the one trigger is the caller opening that session.
  await storage.for(host).requestIndex('ses_hist');
  await waitIdle(storage);
  const after = await storage.for(host).search({ text: '历史会话里的登录流程' });
  console.log(
    `  [onDemand] enumerate=${JSON.stringify(await storage.startSearchIndex())} · before=${before.items.length} hit · after requestIndex=${after.items.length} hit`,
  );
  assert.equal(after.items.length, 1, 'requestIndex must make exactly that session searchable');
  assert.equal(after.items[0].sessionId, 'ses_hist');
});

test('onDemand: over the 64 MB budget the session is scanned, not refused (T651)', async () => {
  const over = await openSqlite({
    searchScope: 'onDemand',
    searchIndex: { debounceMs: 0, yieldMs: 0 },
    indexFootprint: () => 65 * 1024 * 1024,
  });
  const doc = partDoc({
    id: 'prt_over',
    messageId: 'msg_over',
    sessionId: 'ses_over',
    text: '超出预算的会话仍会被关键字扫描命中',
  });
  seq += 1;
  await over.storage
    .for('host0')
    .commitEvents([{ op: 'put', store: 'parts', key: doc.id, doc }], seq);
  await waitFor(
    async () => {
      const row = await over.db.get(
        "SELECT count(*) AS n FROM search_sessions WHERE status = 'over_budget'",
      );
      return Number(row.n) === 1 ? true : null;
    },
    { label: 'the budget to stop the session' },
  );
  const page = await over.storage.for('host0').search({ text: '关键字扫描命中' });
  console.log(
    `  [onDemand] over budget → status=${page.status} items=${page.items?.length} degraded_scan=${page.degraded_scan}`,
  );
  assert.equal(page.status, 'ok', 'a spent budget must not read as "unsupported"');
  assert.equal(page.degraded_scan, true, 'the page says it was served by the scan');
  assert.equal(page.items.length, 1, 'the session is still searchable');
  assert.equal(page.items[0].sessionId, 'ses_over');
  const indexed = Number(
    (await over.db.get('SELECT count(*) AS n FROM search_docs')).n,
  );
  assert.equal(indexed, 0, 'nothing was written into the index past the ceiling');
  const budget = await over.storage.searchBudgetStats();
  assert.equal(budget.scope, 'onDemand');
  assert.equal(budget.budget_bytes, 64 * 1024 * 1024);
  assert.equal(budget.measured_by, 'injected');
  assert.equal(budget.over_budget_sessions, 1);
  await over.storage.close();

  const inside = await openSqlite({
    searchScope: 'onDemand',
    searchIndex: { debounceMs: 0, yieldMs: 0 },
    indexFootprint: () => 32 * 1024 * 1024,
  });
  const budgetDoc = partDoc({
    id: 'prt_budget',
    messageId: 'msg_budget',
    sessionId: 'ses_b',
    text: '预算之内的正文',
  });
  seq += 1;
  await inside.storage
    .for('host0')
    .commitEvents([{ op: 'put', store: 'parts', key: budgetDoc.id, doc: budgetDoc }], seq);
  await waitIdle(inside.storage);
  const served = await inside.storage.for('host0').search({ text: '预算之内' });
  assert.equal(served.status, 'ok', 'inside the budget the same scope searches normally');
  assert.equal(served.items.length, 1);
  assert.equal(served.degraded_scan, undefined, 'no scan happened, so no claim of one');
  console.log(`  [onDemand] inside budget (32 MB) → status=${served.status} items=${served.items.length}`);
  await inside.storage.close();
});

test('onDemand: the Web end is IndexedDB and says none, with a reason naming why', async () => {
  const storage = track(
    new IndexedDbStorage({
      factory: createFakeIndexedDB(),
      now,
      databaseName: 'web-none-reason',
    }),
  );
  await storage.open(scope);
  const view = storage.for('host0');
  const answer = await view.search({ text: '登录' });
  console.log(`  [web] capability=${view.searchCapability} reason=${answer.reason}`);
  assert.equal(view.searchCapability, 'none');
  assert.equal(answer.status, 'unsupported');
  assert.match(answer.reason, /no fts5|wasm/i, 'the reason must name the missing executor');
  await storage.close();
});
