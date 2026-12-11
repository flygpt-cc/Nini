#!/usr/bin/env node
/**
 * `T639` — **hybrid retrieval supports pagination**, keyword pagination is
 * untouched.
 *
 *   node packages/nini-client-data/scripts/hybrid-pagination.test.mjs
 *
 * The card is the acceptance list, so the suite is the same list, in order, and
 * every line is a measurement:
 *
 *   1. **no gap, no repeat** — page a 23-candidate fusion 5 rows at a time; the
 *      concatenation equals one `limit: 23` fetch, item for item;
 *   2. **a mid-scroll change restarts** — write a new part (keyword side) and, in
 *      a separate fixture, advance a vector (semantic side), then the next page
 *      says `restarted: true` + `reason: 'index_changed'` and is **page 1 of the
 *      new ranking**, never "page 3 of the old one";
 *   3. **degraded paging == keyword paging** — all five degradation states page
 *      byte-for-byte like `search({ text })` (`deepEqual`, cursor included), plus
 *      exactly `degraded.reason`;
 *   4. **keyword unchanged** — cursor still `v2.`, page 2 a different row, no
 *      `hybrid`/`match`/`degraded` fields;
 *   5. **cursor size is independent of the candidate count** (design A) — one
 *      page of 23 vs 150 candidates yields the same-size `v3.` cursor;
 *   6. **a tie is stable across insertion order** — the paged concatenation of a
 *      shuffled insert equals the single full fetch.
 *
 * Design: `docs/arch-design/architecture/20261210-client-search-design.md`
 * §14.13 #5, and `application/semantic-fusion.ts` (the pure ranking this suite
 * pages over). Design A is chosen: the cursor is an **offset** into a ranking
 * the adapter recomputes per page, guarded by a hash of the exact RRF inputs.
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
const { NodeSqlExecutor, SqliteStorage } = await loadSqlitePackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-hybrid-paging-'));
test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const NOW = '2026-12-10T12:00:00.000Z';
const now = () => NOW;
const scope = { server_id: 'srv_paging', user_id: 'usr_paging', account_key: 'pag00001' };
const HOST = 'host0';
const DIM = 8;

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

let fileCounter = 0;
const freshPath = () => path.join(tmp, `db-${(fileCounter += 1)}.db`);

/* ------------------------------------------------------------- utilities */

/** `[1, 0, 0, …]` — the query vector the fake provider returns in most tests. */
const axis = (dim, at = 0, weight = 1) =>
  Float32Array.from({ length: dim }, (_, index) => (index === at ? weight : 0));

function fakeProvider({ model = 'fake-8d', dim = DIM, tokensPerCall = 30, vector, throwOnCall = false } = {}) {
  const calls = { n: 0 };
  return {
    calls,
    provider: {
      model,
      dim,
      async embed(texts) {
        calls.n += 1;
        if (throwOnCall) throw new Error('network down');
        const fixed = vector ?? axis(dim);
        return { vectors: texts.map(() => Float32Array.from(fixed)), tokens: tokensPerCall };
      },
    },
  };
}

async function openStorage({ file = false, semantic } = {}) {
  const filePath = file ? freshPath() : ':memory:';
  const driver = new NodeSqlExecutor({ path: filePath });
  const storage = track(
    new SqliteStorage({
      executor: driver,
      now,
      onClose: () => driver.close(),
      searchIndex: { debounceMs: 0, yieldMs: 0 },
      ...(semantic === undefined ? {} : { semantic }),
    }),
  );
  await storage.open(scope);
  return { storage, path: filePath };
}

const view = (storage, host = HOST) => storage.for(host);

function partDoc({ id, session, text, message = `msg_${id}`, seq = 1 }) {
  return {
    id,
    message_id: message,
    session_id: session,
    type: 'text',
    text,
    created_at: NOW,
    updated_at: NOW,
    account_id: 'acc_paging',
    rev: seq,
    server_seq: seq,
    deleted: 0,
  };
}

async function putParts(storage, docs, host = HOST) {
  const mutations = docs.map((doc) => ({ op: 'put', store: 'parts', key: doc.id, doc }));
  await view(storage, host).commitEvents(mutations, docs.length);
}

async function waitIdle(storage) {
  const db = storage.executor;
  for (let attempt = 0; attempt < 3000; attempt += 1) {
    const stats = await storage.searchIndexStats();
    const building = Number(
      (await db.get("SELECT count(*) AS n FROM search_sessions WHERE status = 'building'")).n,
    );
    if (
      stats.search_index_queued_sessions === 0 &&
      stats.search_index_lag_sessions === 0 &&
      building === 0
    ) {
      return;
    }
    await sleep(10);
  }
  throw new Error('the indexer did not drain in 30 s');
}

async function seedAndDrain(storage, docs) {
  await putParts(storage, docs);
  await waitIdle(storage);
}

const searchEpoch = async (storage) =>
  Number((await storage.executor.get("SELECT value FROM meta WHERE key = 'search_epoch'"))?.value ?? 0);

/** Page through every page of one hybrid query; returns the concatenation. */
async function pageAllHybrid(storage, query, limit) {
  const pages = [];
  let cursor;
  for (let guard = 0; guard < 1000; guard += 1) {
    const page = await view(storage).search({ ...query, limit, mode: 'hybrid', ...(cursor === undefined ? {} : { cursor }) });
    assert.equal(page.status, 'ok', 'every page is an ok page');
    pages.push(page);
    if (page.cursor === undefined || page.cursor === null) return pages;
    cursor = page.cursor;
  }
  throw new Error('hybrid paging did not terminate');
}

const idsOf = (page) => page.items.map((hit) => hit.partId);

/** The keyword page with the one hybrid annotation removed (deepEqual helper). */
function withoutDegraded(page) {
  const copy = { ...page };
  delete copy.degraded;
  return copy;
}

/* ---------------------------------------------------------------- fixtures */

/** `count` parts that all contain `QUERY`, across a couple of sessions. */
function matchingDocs(count, { query = '独特标记', sessionPrefix = 'ses_p' } = {}) {
  const docs = [];
  for (let index = 0; index < count; index += 1) {
    const id = `k${String(index).padStart(3, '0')}`;
    docs.push(
      partDoc({
        id,
        session: `${sessionPrefix}${index % 3}`,
        text: `${query} 第${index}条 说明 ${'补充'.repeat(index % 4)}`,
        seq: index + 1,
      }),
    );
  }
  return docs;
}

/* ======================================================================== *
 * 1. no gap, no repeat
 * ======================================================================== */

test('paging: 23 fused candidates paged 5-at-a-time equals one 23-row fetch, in order', async () => {
  const fake = fakeProvider({ dim: DIM, vector: axis(DIM) });
  const { storage } = await openStorage({
    semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 1e9 },
  });
  const docs = matchingDocs(23);
  await seedAndDrain(storage, docs);
  // At least one vector, so the fusion is real (not a `no-vectors` degradation).
  await storage.setPartVector(HOST, 'k000', 'ses_p0', fake.provider.model, axis(DIM, 0));

  const full = await view(storage).search({ text: '独特标记', limit: 23, mode: 'hybrid' });
  assert.equal(full.status, 'ok');
  assert.equal(full.hybrid, true, 'a fused page, not a degraded one');
  assert.equal(full.cursor, undefined, 'one fetch of the whole window has no next page');
  assert.equal(full.items.length, 23, 'the window is exactly the 23 candidates');
  assert.equal(full.shortfall, undefined, '23 < the recall window: nothing was cut');

  const pages = await pageAllHybrid(storage, { text: '独特标记' }, 5);
  assert.equal(pages.length, 5, '23 rows at 5 per page is 5 pages (5,5,5,5,3)');
  assert.deepEqual(pages.map((page) => page.items.length), [5, 5, 5, 5, 3], 'the last page is short');

  const pagedIds = pages.flatMap(idsOf);
  assert.equal(pagedIds.length, 23, 'every candidate is delivered');
  assert.equal(new Set(pagedIds).size, 23, 'and none is delivered twice');
  assert.deepEqual(pagedIds, idsOf(full), 'the concatenation equals the single 23-row fetch, in order');

  // The literal "3 pages" reading of the card: after 3 pages the 15 rows are
  // exactly the first 15 of the full fetch (no gap, no repeat).
  const firstThree = pages.slice(0, 3).flatMap(idsOf);
  assert.equal(firstThree.length, 15);
  assert.deepEqual(firstThree, idsOf(full).slice(0, 15));

  // Scores of a repeated key are identical across the pages it spans: a page-2
  // item that also appeared on page 1 would show the same RRF score.
  const scoreById = new Map();
  for (const page of pages) for (const hit of page.items) scoreById.set(hit.partId, hit.score);
  for (const hit of full.items) assert.equal(hit.score, scoreById.get(hit.partId), 'same key, same score');

  console.log(
    `\n  paging 23 candidates @limit 5: pages=${pages.length} ` +
      `sizes=${pages.map((p) => p.items.length).join(',')} order=${pagedIds.slice(0, 6).join(',')}…\n`,
  );
});

/* ======================================================================== *
 * 2. a mid-scroll change restarts
 * ======================================================================== */

test('restart: a keyword change and a vector change both restart with index_changed', async () => {
  // (a) keyword side: a brand-new part bumps `search_epoch` (the indexer rebuilds).
  const fake = fakeProvider({ dim: DIM, vector: axis(DIM) });
  const { storage } = await openStorage({
    semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 1e9 },
  });
  await seedAndDrain(storage, matchingDocs(12));
  await storage.setPartVector(HOST, 'k000', 'ses_p0', fake.provider.model, axis(DIM, 0));

  const p1 = await view(storage).search({ text: '独特标记', limit: 5, mode: 'hybrid' });
  const p2 = await view(storage).search({ text: '独特标记', limit: 5, mode: 'hybrid', cursor: p1.cursor });
  assert.equal(p1.restarted, undefined);
  assert.equal(p2.restarted, undefined, 'a valid continuation does not restart');
  assert.notDeepEqual(idsOf(p1), idsOf(p2), 'page 2 is different rows');

  const epochBefore = await searchEpoch(storage);
  await seedAndDrain(storage, [partDoc({ id: 'newcomer', session: 'ses_p0', text: '独特标记 新加入的一条', seq: 99 })]);
  assert.notEqual(await searchEpoch(storage), epochBefore, 'the index rebuild bumped search_epoch');

  const p3 = await view(storage).search({ text: '独特标记', limit: 5, mode: 'hybrid', cursor: p2.cursor });
  assert.equal(p3.status, 'ok');
  assert.equal(p3.restarted, true, 'the next page restarts instead of continuing a stale offset');
  assert.equal(p3.reason, 'index_changed', 'and names the reason from the existing vocabulary');
  const freshNew = await view(storage).search({ text: '独特标记', limit: 5, mode: 'hybrid' });
  assert.deepEqual(idsOf(p3), idsOf(freshNew), 'the restart page is page 1 of the NEW ranking');
  assert.notDeepEqual(idsOf(p3), idsOf(p2), 'and it is not the old page 3');

  // (b) semantic side only: a vector is written **under the same epoch** (a
  // backfill step, no index rebuild), so `search_epoch` alone cannot catch it —
  // the candidate hash must, and does.
  const fake2 = fakeProvider({ dim: DIM, vector: axis(DIM) });
  const { storage: s2 } = await openStorage({
    semantic: { enabled: true, provider: fake2.provider, monthlyTokenBudget: 1e9 },
  });
  await seedAndDrain(s2, matchingDocs(12));
  await s2.setPartVector(HOST, 'k000', 'ses_p0', fake2.provider.model, axis(DIM, 0));

  const q1 = await view(s2).search({ text: '独特标记', limit: 5, mode: 'hybrid' });
  const q2 = await view(s2).search({ text: '独特标记', limit: 5, mode: 'hybrid', cursor: q1.cursor });
  const epoch2Before = await searchEpoch(s2);
  // A new vector appears for a part that had none: the semantic list grows, the
  // fused order changes, but nothing rebuilds the keyword index.
  await s2.setPartVector(HOST, 'k001', 'ses_p1', fake2.provider.model, axis(DIM, 1));
  assert.equal(await searchEpoch(s2), epoch2Before, 'no epoch bump for a vector-only change');

  const q3 = await view(s2).search({ text: '独特标记', limit: 5, mode: 'hybrid', cursor: q2.cursor });
  assert.equal(q3.restarted, true, 'a vector-only change still restarts the page');
  assert.equal(q3.reason, 'index_changed');
  const fresh2 = await view(s2).search({ text: '独特标记', limit: 5, mode: 'hybrid' });
  assert.deepEqual(idsOf(q3), idsOf(fresh2), 'page 1 of the new ranking');

  console.log(
    `\n  restart: keyword change epoch ${epochBefore}→${await searchEpoch(storage)} (index_changed); ` +
      `vector-only change epoch ${epoch2Before}→${epoch2Before} but restarted=index_changed\n`,
  );
});

/* ======================================================================== *
 * 3. degraded paging == keyword paging (all five states)
 * ======================================================================== */

test('degrade: all five states page byte-for-byte like keyword mode', async () => {
  const Q = { text: '降级分页 测试' };
  const docs = [
    partDoc({ id: 'a', session: 'ses_d', text: '降级分页 测试 之一', seq: 1 }),
    partDoc({ id: 'b', session: 'ses_d', text: '降级分页 测试 之二 以及 补充', seq: 2 }),
    partDoc({ id: 'c', session: 'ses_e', text: '降级分页 测试 之三 更长 一些 内容 文字', seq: 3 }),
  ];

  /** Collect the first three pages of both modes for one degraded fixture. */
  const verify = async (reason, { semantic, vectorDim = null, vectorModel = 'fake-8d' } = {}) => {
    const { storage } = await openStorage({ semantic });
    await seedAndDrain(storage, docs);
    if (vectorDim !== null) {
      await storage.setPartVector(HOST, 'a', 'ses_d', vectorModel, axis(vectorDim));
    }
    let kwCursor;
    let hyCursor;
    for (let index = 0; index < 3; index += 1) {
      const kw = await view(storage).search({ ...Q, limit: 1, ...(kwCursor === undefined ? {} : { cursor: kwCursor }) });
      const hy = await view(storage).search({
        ...Q,
        limit: 1,
        mode: 'hybrid',
        ...(hyCursor === undefined ? {} : { cursor: hyCursor }),
      });
      assert.equal(kw.status, 'ok');
      assert.equal(hy.status, 'ok');
      assert.deepEqual(hy.degraded, { reason }, `page ${index + 1}: the state is reported`);
      assert.equal(hy.hybrid, undefined, 'nothing was fused');
      assert.deepEqual(withoutDegraded(hy), kw, `page ${index + 1}: identical to the keyword page`);
      kwCursor = kw.cursor;
      hyCursor = hy.cursor;
      if (kwCursor === undefined) break;
    }
    return { pages: kwCursor === undefined };
  };

  // (a) disabled — the switch is off, a provider is wired in.
  await verify('disabled', {
    semantic: { enabled: false, provider: fakeProvider().provider, monthlyTokenBudget: 10_000 },
  });

  // (b) budget — every token is already spent (0-token month), a vector exists so
  //     the probe reaches the budget gate rather than `no-vectors`.
  await verify('budget', {
    semantic: { enabled: true, provider: fakeProvider().provider, monthlyTokenBudget: 0 },
    vectorDim: DIM,
  });

  // (c) offline — the provider throws; the error never reaches the caller.
  await verify('offline', {
    semantic: { enabled: true, provider: fakeProvider({ throwOnCall: true }).provider, monthlyTokenBudget: 10_000 },
    vectorDim: DIM,
  });

  // (d) no-vectors — the host has nothing to compare against, no token is spent.
  await verify('no-vectors', {
    semantic: { enabled: true, provider: fakeProvider().provider, monthlyTokenBudget: 10_000 },
  });

  // (e) dim-mismatch — the provider was swapped under the same model name, so the
  //     stored 8-dim vector cannot be compared with a 16-dim query.
  await verify('dim-mismatch', {
    semantic: {
      enabled: true,
      provider: fakeProvider({ dim: 16 }).provider,
      monthlyTokenBudget: 10_000,
    },
    vectorDim: 8,
    vectorModel: 'fake-8d',
  });

  console.log('\n  degrade: disabled/budget/offline/no-vectors/dim-mismatch each page == keyword (deepEqual)\n');
});

/* ======================================================================== *
 * 4. keyword is unchanged
 * ======================================================================== */

test('keyword: the cursor is still v2. and page 2 is a different row (keyword shape untouched)', async () => {
  const fake = fakeProvider({ dim: DIM, vector: axis(DIM) });
  const { storage } = await openStorage({
    semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 1e9 },
  });
  await seedAndDrain(storage, matchingDocs(6));
  await storage.setPartVector(HOST, 'k000', 'ses_p0', fake.provider.model, axis(DIM, 0));

  const p1 = await view(storage).search({ text: '独特标记', limit: 2 });
  assert.equal(p1.status, 'ok');
  assert.equal(typeof p1.cursor, 'string');
  assert.match(p1.cursor, /^v2\./, 'the keyword cursor format did not change');
  assert.equal(p1.hybrid, undefined, 'a keyword page has no hybrid claim');
  assert.equal(p1.fusion, undefined);
  assert.equal(p1.degraded, undefined);
  assert.equal(
    p1.items.some((hit) => hit.match !== undefined),
    false,
    'a keyword hit never carries `match`',
  );

  const p2 = await view(storage).search({ text: '独特标记', limit: 2, cursor: p1.cursor });
  assert.equal(p2.status, 'ok');
  assert.deepEqual(
    idsOf(p1).filter((id) => idsOf(p2).includes(id)),
    [],
    'page 2 overlaps page 1 in nothing',
  );
  console.log(`\n  keyword: cursor=${String(p1.cursor).slice(0, 6)}… page1=${idsOf(p1).join(',')} page2=${idsOf(p2).join(',')}\n`);
});

/* ======================================================================== *
 * 5. cursor size is independent of the candidate count (design A)
 * ======================================================================== */

test('cursor: a v3 cursor does not grow with the candidate count (offset, not a frozen list)', async () => {
  const sizeFor = async (count) => {
    const fake = fakeProvider({ dim: DIM, vector: axis(DIM) });
    const { storage } = await openStorage({
      semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 1e9 },
    });
    await seedAndDrain(storage, matchingDocs(count, { sessionPrefix: `ses_${count}_` }));
    return async () => {
      await storage.setPartVector(HOST, 'k000', `ses_${count}_0`, fake.provider.model, axis(DIM, 0));
      const page = await view(storage).search({ text: '独特标记', limit: 1, mode: 'hybrid' });
      assert.equal(page.status, 'ok');
      assert.equal(typeof page.cursor, 'string', `count ${count}: there is a next page`);
      assert.match(page.cursor, /^v3\./);
      assert.equal(page.cursor.includes('host0:'), false, 'the cursor never embeds candidate keys');
      return page.cursor.length;
    };
  };

  const small = await sizeFor(23);
  const large = await sizeFor(150);
  const smallLen = await small();
  const largeLen = await large();

  // Same page (offset 1, limit 1), same model, same hash width ⇒ identical size,
  // even though one fixture has 23 candidates and the other 150.
  assert.equal(smallLen, largeLen, `cursor size is independent of candidate count (${smallLen} vs ${largeLen})`);
  assert.ok(smallLen <= 200, `a v3 cursor stays tiny (${smallLen} bytes ≤ 200)`);
  console.log(`\n  cursor: 23 candidates → ${smallLen} B, 150 candidates → ${largeLen} B (independent of count)\n`);
});

/* ======================================================================== *
 * 6. a tie is stable across insertion order
 * ======================================================================== */

test('order: paging a shuffled insert concatenates to exactly the single full fetch', async () => {
  // Two keyword ranks and two semantic ranks, chosen so the RRF sums tie in two
  // pairs (`aa`/`zz` at 1/61, `bb`/`mm` at 1/62) — the case a code-unit tie-break
  // exists for.
  const docs = [
    { id: 'zz', session: 'ses_k', text: '登录流程说明' },
    { id: 'mm', session: 'ses_k', text: '登录流程说明以及很多很多很多补充说明文字内容' },
    { id: 'aa', session: 'ses_s', text: 'qqq www eee' },
    { id: 'bb', session: 'ses_s', text: 'rrr ttt yyy' },
  ];
  const vectors = new Map([
    ['aa', axis(DIM, 0, 1)],
    ['bb', axis(DIM, 0, 0.5)],
  ]);

  const run = async (permutation) => {
    const fake = fakeProvider({ dim: DIM, vector: axis(DIM) });
    const { storage } = await openStorage({
      semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 1e9 },
    });
    await seedAndDrain(
      storage,
      permutation.map((index, order) => partDoc({ ...docs[index], seq: order + 1 })),
    );
    for (const [id, vector] of vectors) {
      await storage.setPartVector(HOST, id, 'ses_s', fake.provider.model, vector);
    }
    const full = await view(storage).search({ text: '登录流程说明', limit: 4, mode: 'hybrid' });
    const pages = await pageAllHybrid(storage, { text: '登录流程说明' }, 1);
    return { full: idsOf(full), paged: pages.flatMap(idsOf) };
  };

  const first = await run([0, 1, 2, 3]);
  const second = await run([3, 0, 2, 1]);
  const third = await run([2, 3, 1, 0]);

  assert.deepEqual(first.paged, first.full, 'paged concatenation == full fetch (insert order 1)');
  assert.deepEqual(first.full, ['aa', 'zz', 'bb', 'mm'], 'ties ordered by storage_key asc');
  assert.deepEqual(second.paged, first.full, 'a different insert order gives the same paged order');
  assert.deepEqual(third.paged, first.full, 'and a third one too');
  console.log(`\n  order: paged == full across 3 insert permutations → ${first.full.join(', ')}\n`);
});
