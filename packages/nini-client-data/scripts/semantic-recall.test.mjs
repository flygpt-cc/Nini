#!/usr/bin/env node
/**
 * `T625` round 3 — **two-level recall, RRF fusion, and the four degraded states**.
 *
 *   node packages/nini-client-data/scripts/semantic-recall.test.mjs
 *
 * This is the one round that changes what `search()` can return, so the suite is
 * organised as the card's acceptance list, in order, and every line is a
 * measurement rather than a comment:
 *
 *   1. **semantic recall** — a part with the highest cosine and *no* keyword
 *      match is returned by `mode: 'hybrid'` and not by `mode: 'keyword'`;
 *   2. **RRF** — a document first in both lists outranks a document first in one
 *      list, with the formula (`1/(60+rank)`) and the numbers asserted;
 *   3. **degradation** — `disabled` / `budget` / `offline` / `no-vectors` all
 *      produce *exactly* the keyword page (`deepEqual` on items) plus
 *      `degraded.reason`, and a throwing provider never reaches the caller;
 *   4. **two levels, not a full scan** — 1000 sessions × 8 parts: level ② reads
 *      only the Top-K sessions' rows (`semanticQueryStats`), and the same
 *      database flipped to `semantic.__test.scanAll` reads all 8000 (the negative
 *      proof: the assertion would go red if the recall regressed to a scan);
 *   5. **cursor** — hybrid has no cursor and says so (`cursorUnsupported`,
 *      `restarted`, `cursor: null`); keyword paging is unchanged;
 *   6. **stable order** — ties (equal RRF scores) are ordered by `storage_key`,
 *      identical across three shuffled insertion orders;
 *   7. plus the **cost of the frozen schema** the card asks to report: at 200k
 *      `part_vectors` rows, what the `parts` join and the key lookups cost next
 *      to the full scan they replace.
 *
 * Design: `docs/arch-design/architecture/20261210-client-search-design.md`
 * §14.13 (#5 RRF, #4 model identity), and `application/semantic-fusion.ts`,
 * `application/semantic-vectors.ts` for the two formulas involved.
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

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-semantic-recall-'));
test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const NOW = '2026-12-10T12:00:00.000Z';
const now = () => NOW;
const scope = { server_id: 'srv_recall', user_id: 'usr_recall', account_key: 'rec00001' };
const HOST = 'host0';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every storage opened here is closed even when a test throws before its own. */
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

/** Deterministic PRNG so a failure is reproducible. */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const randomVector = (rng, dim) => Float32Array.from({ length: dim }, () => rng() * 2 - 1);

/** `[1, 0, 0, …]` — the query vector the fake provider returns in most tests. */
const axis = (dim, at = 0, weight = 1) =>
  Float32Array.from({ length: dim }, (_, index) => (index === at ? weight : 0));

function l2(vector) {
  let sum = 0;
  for (let i = 0; i < vector.length; i += 1) sum += vector[i] * vector[i];
  return Math.sqrt(sum);
}

/** Local float32 little-endian bytes, for the bulk loads (no internal exports). */
function float32Bytes(vector) {
  const bytes = new Uint8Array(vector.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < vector.length; i += 1) view.setFloat32(i * 4, vector[i], true);
  return bytes;
}

/**
 * A fake provider: one call per `embed`, deterministic vectors, fixed token
 * cost, and a `throwOnCall` mode for the `offline` degradation. The package
 * still ships no provider — this is the only "model" anywhere in the suite.
 */
function fakeProvider({ model = 'fake-8d', dim = 8, tokensPerCall = 30, vector, throwOnCall = false } = {}) {
  const calls = { n: 0, texts: [] };
  const provider = {
    model,
    dim,
    async embed(texts) {
      calls.n += 1;
      calls.texts.push(...texts);
      if (throwOnCall) throw new Error('network down');
      const fixed = vector ?? axis(dim);
      return { vectors: texts.map(() => Float32Array.from(fixed)), tokens: tokensPerCall };
    },
  };
  return { provider, calls };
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

/**
 * A counting executor: how many statements of each recall shape one hybrid query
 * sends. Wraps a real driver, so the counts are the ones production sends.
 */
function counting(inner) {
  const counts = { session_vector: 0, parts: 0, part_vectors: 0, total: 0 };
  const record = (sql) => {
    counts.total += 1;
    // `FROM …` only: the DDL blob mentions both tables by name, and a `CREATE
    // TABLE` is not a recall read.
    if (/FROM session_vector\b/.test(sql)) counts.session_vector += 1;
    if (/FROM part_vectors\b/.test(sql)) counts.part_vectors += 1;
    if (/FROM parts\b/.test(sql)) counts.parts += 1;
  };
  return {
    counts,
    executor: {
      exec: (sql) => {
        record(sql);
        return inner.exec(sql);
      },
      get: (sql, params) => {
        record(sql);
        return inner.get(sql, params);
      },
      all: (sql, params) => {
        record(sql);
        return inner.all(sql, params);
      },
      run: (sql, params) => {
        record(sql);
        return inner.run(sql, params);
      },
      begin: () => inner.begin(),
      commit: () => inner.commit(),
      rollback: () => inner.rollback(),
    },
  };
}

/** One text part; `message_id` differs per row so identities never merge. */
function partDoc({ id, session, text, message = `msg_${id}`, seq = 1 }) {
  return {
    id,
    message_id: message,
    session_id: session,
    type: 'text',
    text,
    created_at: NOW,
    updated_at: NOW,
    account_id: 'acc_recall',
    rev: seq,
    server_seq: seq,
    deleted: 0,
  };
}

const view = (storage, host = HOST) => storage.for(host);

/** Write parts through `commitEvents` (the path that also marks the index dirty). */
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

/** The host's slot, which a bulk `parts` insert has to carry. */
async function slotOf(storage) {
  const row = await storage.executor.get('SELECT slot FROM hosts WHERE host_id = ?', [HOST]);
  assert.ok(row && Number(row.slot) >= 0, 'the host must be registered before a bulk seed');
  return Number(row.slot);
}

/** Decode a stored `vec` BLOB without importing the internal helper. */
function decodeBytes(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

/* ======================================================================== *
 * 1. semantic recall — the cosine winner with no keyword match
 * ======================================================================== */

test('recall: a part with the best cosine but no keyword match is semantic-only in hybrid mode', async () => {
  const DIM = 8;
  const fake = fakeProvider({ dim: DIM, vector: axis(DIM) });
  const { storage } = await openStorage({
    semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 10_000 },
  });
  await seedAndDrain(storage, [
    partDoc({ id: 'kw', session: 'ses_kw', text: '登录流程 说明', seq: 1 }),
    // No keyword overlap with the query at all — only the vector knows it is
    // related. This is the whole point of a semantic retriever.
    partDoc({ id: 'sem', session: 'ses_sem', text: 'alpha beta gamma delta', seq: 2 }),
  ]);
  // `kw` points away from the query (`e1`), `sem` points at it (`e0`).
  await storage.setPartVector(HOST, 'kw', 'ses_kw', fake.provider.model, axis(DIM, 1));
  await storage.setPartVector(HOST, 'sem', 'ses_sem', fake.provider.model, axis(DIM, 0));

  const keyword = await view(storage).search({ text: '登录流程' });
  assert.equal(keyword.status, 'ok');
  assert.deepEqual(
    keyword.items.map((hit) => hit.partId),
    ['kw'],
    'keyword mode cannot see the semantic hit',
  );
  assert.equal(
    keyword.items.some((hit) => hit.match !== undefined),
    false,
    'a keyword page has no `match` field (its shape is unchanged)',
  );
  assert.equal(fake.calls.n, 0, 'keyword mode never calls the provider');
  const explicit = await view(storage).search({ text: '登录流程', mode: 'keyword' });
  assert.deepEqual(explicit, keyword, 'mode: "keyword" is byte-for-byte the default result');

  const hybrid = await view(storage).search({ text: '登录流程', mode: 'hybrid' });
  assert.equal(hybrid.status, 'ok');
  assert.equal(hybrid.hybrid, true);
  assert.equal(hybrid.fusion, 'rrf');
  assert.equal(hybrid.cursor, undefined, 'two fused hits fit one page: no next cursor');
  assert.equal(hybrid.degraded, undefined, 'it did not degrade');
  assert.equal(hybrid.shortfall, undefined, 'two sessions are the whole recall window: no shortfall');
  assert.equal(fake.calls.n, 1, 'one query embedding for one hybrid search');

  const byId = new Map(hybrid.items.map((hit) => [hit.partId, hit]));
  assert.ok(byId.has('sem'), 'the semantic-only part is recalled');
  assert.equal(byId.get('sem').match, 'semantic', 'and it says where it came from');
  assert.equal(byId.get('sem').sessionId, 'ses_sem');
  assert.ok(byId.has('kw'), 'the keyword hit is still there');
  assert.equal(byId.get('kw').match, 'both');
  assert.equal(keyword.items[0].partId, 'kw', 'and keyword mode still returns only the keyword hit');
  console.log(
    `\n  hybrid order: ${hybrid.items
      .map((hit) => `${hit.partId}:${hit.match}@${hit.score.toFixed(5)}`)
      .join(', ')}\n`,
  );
});

/* ======================================================================== *
 * 2. RRF — the formula, and one document beating another
 * ======================================================================== */

test('rrf: first in both lists outranks first in one, and the score is Σ 1/(60+rank)', async () => {
  const DIM = 8;
  const fake = fakeProvider({ dim: DIM, vector: axis(DIM) });
  const { storage } = await openStorage({
    semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 10_000 },
  });
  // Text lengths are chosen so bm25 ranks `both` before `kwOnly` (shorter doc,
  // same single occurrence). `semOnly` shares no token with the query.
  await seedAndDrain(storage, [
    partDoc({ id: 'both', session: 'ses_1', text: '登录流程', seq: 1 }),
    partDoc({
      id: 'kwOnly',
      session: 'ses_1',
      text: '登录流程 以及 另外 一些 无关紧要 的 补充 说明 文字',
      seq: 2,
    }),
    partDoc({ id: 'semOnly', session: 'ses_2', text: 'zzz yyy xxx www vvv', seq: 3 }),
  ]);
  await storage.setPartVector(HOST, 'both', 'ses_1', fake.provider.model, axis(DIM, 0, 1)); // cos 1.0
  await storage.setPartVector(HOST, 'semOnly', 'ses_2', fake.provider.model, axis(DIM, 0, 0.5)); // cos 0.5
  // `kwOnly` has no vector: it is in the keyword list and nowhere else.

  const keyword = await view(storage).search({ text: '登录流程', limit: 5 });
  const hybrid = await view(storage).search({ text: '登录流程', limit: 5, mode: 'hybrid' });
  assert.equal(keyword.status, 'ok');
  assert.equal(hybrid.status, 'ok');

  const keywordOrder = keyword.items.map((hit) => hit.partId);
  assert.deepEqual(
    keywordOrder.slice(0, 2),
    ['both', 'kwOnly'],
    `bm25 order is the fixture's assumption, got ${keywordOrder.join(',')}`,
  );

  const byId = new Map(hybrid.items.map((hit) => [hit.partId, hit]));
  const both = byId.get('both');
  const kwOnly = byId.get('kwOnly');
  const semOnly = byId.get('semOnly');
  assert.equal(both.match, 'both');
  assert.equal(kwOnly.match, 'keyword');
  assert.equal(semOnly.match, 'semantic');

  const rrf = (rank) => 1 / (60 + rank);
  assert.equal(both.score, rrf(1) + rrf(1), 'rank 1 in both lists: 1/61 + 1/61');
  assert.equal(kwOnly.score, rrf(2), 'rank 2 in the keyword list only: 1/62');
  assert.equal(semOnly.score, rrf(2), 'rank 2 in the semantic list only: 1/62');
  assert.ok(both.score > kwOnly.score, 'a document both retrievers agree on beats one of them');
  assert.deepEqual(
    hybrid.items.map((hit) => hit.partId),
    ['both', 'kwOnly', 'semOnly'],
    'the 1/62 tie is ordered by storage_key (host0:kwOnly < host0:semOnly)',
  );
  console.log(
    `\n  rrf: both=${both.score} (1/61+1/61), kwOnly=${kwOnly.score} (1/62), ` +
      `semOnly=${semOnly.score} (1/62)\n` +
      `  fused order: ${hybrid.items
        .map((hit) => `${hit.partId}@${hit.score.toFixed(5)}`)
        .join(', ')}\n`,
  );
});

/* ======================================================================== *
 * 3. the four degraded states
 * ======================================================================== */

test('degrade: disabled / budget / offline / no-vectors each return the keyword page verbatim', async () => {
  const DIM = 8;
  const seeds = [
    partDoc({ id: 'a', session: 'ses_d', text: '部署流程说明之一', seq: 1 }),
    partDoc({ id: 'b', session: 'ses_d', text: '部署流程说明之二以及补充', seq: 2 }),
    partDoc({ id: 'c', session: 'ses_e', text: '完全不同 的 内容', seq: 3 }),
  ];
  // A single ≥3-character phrase: the trigram tokenizer cannot serve a 2-char
  // token, and a degraded page is only meaningful if the keyword page has rows.
  const QUERY = { text: '部署流程说明', limit: 5 };

  /** Every state gets its own database so one cannot leak into another. */
  const harness = async (semantic, { vector = false } = {}) => {
    const { storage } = await openStorage({ semantic });
    await seedAndDrain(storage, seeds);
    if (vector) {
      await storage.setPartVector(HOST, 'a', 'ses_d', String(semantic?.provider?.model ?? 'fake-8d'), axis(DIM));
    }
    const keyword = await view(storage).search(QUERY);
    assert.equal(keyword.status, 'ok');
    assert.ok(keyword.items.length > 0, 'the keyword page is not empty (otherwise deepEqual proves nothing)');
    const hybrid = await view(storage).search({ ...QUERY, mode: 'hybrid' });
    return { storage, keyword, hybrid };
  };

  // (a) disabled: `enabled: false` with a provider wired in, and no option at all.
  const offProvider = fakeProvider({ dim: DIM });
  const disabled = await harness({
    enabled: false,
    provider: offProvider.provider,
    monthlyTokenBudget: 10_000,
  });
  assert.equal(disabled.hybrid.status, 'ok');
  assert.deepEqual(disabled.hybrid.items, disabled.keyword.items, 'disabled: items deepEqual keyword');
  assert.deepEqual(disabled.hybrid.degraded, { reason: 'disabled' });
  assert.equal(offProvider.calls.n, 0, 'disabled never calls the provider');
  assert.equal(disabled.hybrid.hybrid, undefined, 'nothing was fused, so no hybrid claim');

  const bare = await harness(undefined);
  assert.deepEqual(bare.hybrid.items, bare.keyword.items, 'no semantic option at all: same page');
  assert.deepEqual(bare.hybrid.degraded, { reason: 'disabled' });

  // (b) budget: 30 tokens per call and a 30-token month → the second query degrades.
  const budgetProvider = fakeProvider({ dim: DIM, tokensPerCall: 30 });
  const { storage: budgetStorage } = await openStorage({
    semantic: { enabled: true, provider: budgetProvider.provider, monthlyTokenBudget: 30 },
  });
  await seedAndDrain(budgetStorage, seeds);
  await budgetStorage.setPartVector(HOST, 'a', 'ses_d', budgetProvider.provider.model, axis(DIM));
  const first = await view(budgetStorage).search({ ...QUERY, mode: 'hybrid' });
  assert.equal(first.status, 'ok');
  assert.equal(first.degraded, undefined, 'the first query fits in the budget');
  assert.equal((await budgetStorage.semanticStats()).tokens_used, 30, 'the spend is counted');
  const second = await view(budgetStorage).search({ ...QUERY, mode: 'hybrid' });
  const keywordPage = await view(budgetStorage).search(QUERY);
  assert.deepEqual(second.items, keywordPage.items, 'budget: items deepEqual keyword');
  assert.deepEqual(second.degraded, { reason: 'budget' });
  assert.equal(budgetProvider.calls.n, 1, 'the over-budget query never reaches the provider');

  // (c) offline: the provider throws, the caller never sees it.
  const offlineProvider = fakeProvider({ dim: DIM, throwOnCall: true });
  const offline = await harness(
    {
      enabled: true,
      provider: offlineProvider.provider,
      monthlyTokenBudget: 10_000,
    },
    // A stored vector, so `no-vectors` cannot be the reason: offline must be.
    { vector: true },
  );
  assert.equal(offline.hybrid.status, 'ok', 'a throwing provider is not an error');
  assert.deepEqual(offline.hybrid.items, offline.keyword.items, 'offline: items deepEqual keyword');
  assert.deepEqual(offline.hybrid.degraded, { reason: 'offline' });
  assert.equal(offlineProvider.calls.n, 1, 'the provider was called (and threw)');

  // (d) no-vectors: a working provider, an empty vector table, no token spent.
  const noVecProvider = fakeProvider({ dim: DIM });
  const noVectors = await harness({
    enabled: true,
    provider: noVecProvider.provider,
    monthlyTokenBudget: 10_000,
  });
  assert.deepEqual(noVectors.hybrid.items, noVectors.keyword.items, 'no-vectors: items deepEqual keyword');
  assert.deepEqual(noVectors.hybrid.degraded, { reason: 'no-vectors' });
  assert.equal(noVecProvider.calls.n, 0, 'nothing to search ⇒ not one token is spent');
  assert.equal((await noVectors.storage.semanticStats()).tokens_used, 0);
  assert.equal(noVectors.storage.semanticQueryStats.degraded_total['no-vectors'], 1);

  console.log(
    `\n  degraded pages deepEqual keyword: disabled/offline/no-vectors ` +
      `(${disabled.keyword.items.length} items each), budget after 30 tokens\n`,
  );
});

/* ======================================================================== *
 * 3b. the query-side spend is durable (round 2's "memory projection" defect)
 * ======================================================================== */

test('budget: a query embedding’s tokens survive a restart and still stop the next query', async () => {
  const DIM = 8;
  const fake = fakeProvider({ dim: DIM, tokensPerCall: 30 });
  const { storage, path: dbPath } = await openStorage({
    file: true,
    semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 30 },
  });
  await seedAndDrain(storage, [partDoc({ id: 'a', session: 'ses_p', text: '持久化 预算 说明', seq: 1 })]);
  await storage.setPartVector(HOST, 'a', 'ses_p', fake.provider.model, axis(DIM));
  const first = await view(storage).search({ text: '持久化 预算 说明', mode: 'hybrid' });
  assert.equal(first.status, 'ok');
  assert.equal(first.degraded, undefined);
  await storage.close();

  // Reopen: the durable `meta` rows must carry the spend, not a lost in-memory
  // projection (the round-2 defect this card told us not to repeat).
  const driver = new NodeSqlExecutor({ path: dbPath });
  const reopened = track(
    new SqliteStorage({
      executor: driver,
      now,
      onClose: () => driver.close(),
      searchIndex: { debounceMs: 0, yieldMs: 0 },
      semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 30 },
    }),
  );
  await reopened.open(scope);
  assert.equal((await reopened.semanticStats()).tokens_used, 30, 'the query spend was persisted');
  const callsBefore = fake.calls.n;
  const second = await view(reopened).search({ text: '持久化 预算 说明', mode: 'hybrid' });
  assert.equal(second.status, 'ok');
  assert.deepEqual(second.degraded, { reason: 'budget' }, 'the month is still exhausted after a restart');
  assert.equal(fake.calls.n, callsBefore, 'and the provider was not called again');
  console.log(`\n  durable query spend: tokens_used=30 after close/reopen, next hybrid → budget\n`);
});

/* ======================================================================== *
 * 3c. a dimension disagreement is a degradation, never a silent keyword page
 * ======================================================================== */

test('dim-mismatch: vectors of another dimension degrade loudly, and only then', async () => {
  const STORED = 8;
  const seeds = [
    partDoc({ id: 'a', session: 'ses_d', text: '维度 不一致 说明', seq: 1 }),
    partDoc({ id: 'b', session: 'ses_d', text: '维度 不一致 说明之二 补充', seq: 2 }),
  ];
  const QUERY = { text: '维度 不一致 说明', limit: 5 };

  // (a) the provider was swapped for a 16-dim model under the *same* model name:
  // every stored vector lives in another space. Must degrade, not look empty.
  const swapped = fakeProvider({ dim: 16 });
  const { storage: a } = await openStorage({
    semantic: { enabled: true, provider: swapped.provider, monthlyTokenBudget: 10_000 },
  });
  await seedAndDrain(a, seeds);
  for (const id of ['a', 'b']) {
    await a.setPartVector(HOST, id, 'ses_d', swapped.provider.model, axis(STORED, 0));
  }
  const keywordA = await view(a).search(QUERY);
  const hybridA = await view(a).search({ ...QUERY, mode: 'hybrid' });
  assert.equal(keywordA.status, 'ok');
  assert.equal(hybridA.status, 'ok');
  assert.deepEqual(hybridA.degraded, { reason: 'dim-mismatch' }, 'the page says why it is keywords only');
  assert.deepEqual(hybridA.items, keywordA.items, 'and is the keyword page verbatim');
  assert.equal(hybridA.hybrid, undefined, 'nothing was fused');
  assert.equal(swapped.calls.n, 0, 'the probe knew before spending a token');
  assert.equal(a.semanticQueryStats.degraded_total['dim-mismatch'], 1);

  // (b) the recall level re-detects it for a table the probe cannot speak for: a
  // part row written at the provider's dimension while the session means (and the
  // other part rows) are still at the old one. Nothing can be ranked.
  const mixed = fakeProvider({ dim: STORED });
  const { storage: b } = await openStorage({
    semantic: { enabled: true, provider: mixed.provider, monthlyTokenBudget: 10_000 },
  });
  await seedAndDrain(b, seeds);
  await b.setPartVector(HOST, 'a', 'ses_d', mixed.provider.model, axis(STORED, 0));
  await b.setPartVector(HOST, 'b', 'ses_d', mixed.provider.model, axis(STORED, 0));
  // Make the *probe* agree while the ranking cannot: `host0:a` keeps the
  // provider's dim (the probe is `LIMIT 1` on the primary key, so it reads `a`),
  // while the session mean and part `b` are at `dim 4`. Only level ① can see it.
  const db = b.executor;
  await db.run(
    'UPDATE part_vectors SET dim = ?, vec = ?, norm = ? WHERE storage_key = ?',
    [4, float32Bytes(axis(4, 0)), 1, `${HOST}:b`],
  );
  await db.run('DELETE FROM session_vector WHERE host_id = ?', [HOST]);
  await db.run(
    'INSERT INTO session_vector (host_id, session_id, model, dim, vec, norm, source_count, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [HOST, 'ses_d', mixed.provider.model, 4, float32Bytes(axis(4, 0)), 1, 2, NOW],
  );
  const keywordB = await view(b).search(QUERY);
  const hybridB = await view(b).search({ ...QUERY, mode: 'hybrid' });
  assert.deepEqual(hybridB.degraded, { reason: 'dim-mismatch' }, 'the recall level catches it too');
  assert.deepEqual(hybridB.items, keywordB.items, 'still the keyword page verbatim');
  assert.equal(mixed.calls.n, 1, 'this branch only learns after the query embedding');
  assert.ok(b.semanticQueryStats.skipped_dim_mismatch >= 1, 'and the skipped rows are counted');

  // (c) the reverse: dimensions agree ⇒ no such reason, a real fused page.
  const aligned = fakeProvider({ dim: STORED, vector: axis(STORED) });
  const { storage: c } = await openStorage({
    semantic: { enabled: true, provider: aligned.provider, monthlyTokenBudget: 10_000 },
  });
  await seedAndDrain(c, seeds);
  await c.setPartVector(HOST, 'a', 'ses_d', aligned.provider.model, axis(STORED));
  const hybridC = await view(c).search({ ...QUERY, mode: 'hybrid' });
  assert.equal(hybridC.degraded, undefined, 'an agreeing dimension never degrades');
  assert.equal(hybridC.hybrid, true);
  assert.equal(hybridC.fusion, 'rrf');
  assert.equal(aligned.calls.n, 1);
  assert.equal(c.semanticQueryStats.degraded_total['dim-mismatch'], 0);
  console.log(
    `\n  dim-mismatch: provider 16 / stored 8 → reason=dim-mismatch (0 provider calls), ` +
      `items deepEqual keyword; mixed part row → same reason via recall; ` +
      `8/8 → fused page, reason absent\n`,
  );
});

/* ======================================================================== *
 * 4. two levels, not a full scan (and the negative proof)
 * ======================================================================== */

test('recall is two-level: only the Top-K sessions are read — and scanAll shows the regression', async () => {
  const DIM = 8;
  const SESSIONS = 1000;
  const PARTS = 8;
  const TOP_K = 20;
  const MODEL = 'fake-8d';

  const { storage, path: dbPath } = await openStorage({
    file: true,
    semantic: { enabled: true, provider: fakeProvider({ dim: DIM }).provider, monthlyTokenBudget: 1e9 },
  });
  const db = storage.executor;
  // A first write registers the host and allocates its slot; the bulk rows below
  // must carry that slot (the column is NOT NULL) but need no indexer.
  await seedAndDrain(storage, [partDoc({ id: 'probe', session: 'ses_probe', text: 'recall probe', seq: 1 })]);
  const slot = await slotOf(storage);

  const rng = mulberry32(20261210);
  const sessionMeans = [];
  storage.pauseSearchIndex('bulk');
  await db.exec('BEGIN');
  for (let s = 0; s < SESSIONS; s += 1) {
    const session = `s${String(s).padStart(4, '0')}`;
    // Every part of a session shares the session's mean, so the mean *is* the
    // session's direction and the ranking is predictable.
    const mean = randomVector(rng, DIM);
    sessionMeans.push(mean);
    const meanBytes = float32Bytes(mean);
    await db.run(
      'INSERT INTO session_vector (host_id, session_id, model, dim, vec, norm, source_count, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [HOST, session, MODEL, DIM, meanBytes, l2(mean), PARTS, NOW],
    );
    for (let p = 0; p < PARTS; p += 1) {
      const id = `${session}:${p}`;
      const doc = partDoc({ id, session, text: `正文 ${id}`, seq: s * PARTS + p });
      await db.run(
        'INSERT INTO parts (storage_key, host_id, host_slot, id, message_id, session_id, part_seq, ' +
          'identity_key, text, doc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [`${HOST}:${id}`, HOST, slot, id, `msg_${id}`, session, p, null, doc.text, JSON.stringify(doc)],
      );
      await db.run(
        'INSERT INTO part_vectors (storage_key, model, dim, vec, norm, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [`${HOST}:${id}`, MODEL, DIM, meanBytes, l2(mean), NOW],
      );
    }
  }
  await db.exec('COMMIT');
  storage.resumeSearchIndex();

  // The query vector points along `sessionMeans[7]`'s direction, so that session
  // must be the first session candidate.
  const queryVector = sessionMeans[7].slice();
  const provider = {
    model: MODEL,
    dim: DIM,
    async embed(texts) {
      return { vectors: texts.map(() => Float32Array.from(queryVector)), tokens: 5 };
    },
  };
  await storage.close();

  // Reopen the same file with that provider (the reopen is what a restart does).
  const reopen = async (semantic) => {
    const driver = new NodeSqlExecutor({ path: dbPath });
    const probe = counting(driver);
    const next = track(
      new SqliteStorage({
        executor: probe.executor,
        now,
        onClose: () => driver.close(),
        searchIndex: { debounceMs: 0, yieldMs: 0 },
        semantic,
      }),
    );
    await next.open(scope);
    return { storage: next, probe };
  };

  const normalRun = await reopen({ enabled: true, provider, monthlyTokenBudget: 1e9 });
  const normal = normalRun.storage;
  // No indexer noise in the statement count: this is a query measurement.
  normal.pauseSearchIndex('count');
  // No keyword hit: this query shares no token with any indexed text, so the
  // page comes from the semantic list alone and its order is the cosine order.
  const QUERY = 'semantic recall probe zzz';
  const page = await view(normal).search({ text: QUERY, limit: 5, mode: 'hybrid' });
  assert.equal(page.status, 'ok');
  const stats = normal.semanticQueryStats;
  assert.equal(stats.scan_sessions, SESSIONS, 'one host scan of the 1000 session vectors');
  assert.equal(
    stats.scan_parts,
    TOP_K * PARTS,
    `level ② read only the Top-K sessions' parts (${TOP_K} × ${PARTS} = ${TOP_K * PARTS})`,
  );
  assert.equal(stats.scan_part_vectors, TOP_K * PARTS, 'and only their vectors');
  assert.equal(page.items.length, 5, 'the page is still one page');
  assert.equal(page.items[0].sessionId, 's0007', 'the session the query points at wins');
  assert.equal(page.items[0].match, 'semantic', 'no keyword list, so nothing is `both`');
  // 1000 sessions is more than K=20, so the recall window is bounded and the page
  // must say so instead of looking complete (a hybrid page has no cursor).
  assert.equal(page.shortfall, true, 'a Top-K-bounded page is a shortfall');
  assert.equal(page.reason, 'semantic-topk', 'and it names the bound');

  // Statements, not just rows: level ① is one session read, level ② is one
  // `parts` range plus ceil(keys / 400) key lookups (+1 to hydrate the page).
  const counts = normalRun.probe.counts;
  assert.equal(counts.session_vector, 1, 'one session_vector statement per hybrid query');
  assert.equal(
    counts.part_vectors,
    // one `no-vectors` probe (a primary-key range, `LIMIT 1`) + one per 400 keys
    1 + Math.ceil((TOP_K * PARTS) / 400),
    'one part_vectors statement per 400-key chunk, plus the no-vectors probe',
  );
  assert.ok(counts.parts <= 2, `session→keys and the hit hydration: ${counts.parts}`);
  // Snapshot before the `EXPLAIN` calls below (they read the same tables by name).
  const statementTotal = { ...counts };

  // The query plan is the other half of the proof: an index range, never a scan.
  const plan = (sql, params = []) =>
    normal.executor
      .all(`EXPLAIN QUERY PLAN ${sql}`, params)
      .map((row) => String(row.detail))
      .join(' | ');
  const sessionPlan = plan(
    'SELECT session_id, dim, vec, norm FROM session_vector WHERE host_id = ? AND model = ?',
    [HOST, MODEL],
  );
  const partsPlan = plan('SELECT storage_key FROM parts WHERE host_id = ? AND session_id IN (?, ?)', [
    HOST,
    's0000',
    's0001',
  ]);
  const vectorsPlan = plan(
    'SELECT storage_key, dim, vec, norm FROM part_vectors WHERE storage_key IN (?, ?) AND model = ?',
    [`${HOST}:a`, `${HOST}:b`, MODEL],
  );
  assert.match(sessionPlan, /USING (PRIMARY KEY|COVERING INDEX|INDEX)/, `session scan: ${sessionPlan}`);
  assert.doesNotMatch(sessionPlan, /SCAN session_vector/, `session scan: ${sessionPlan}`);
  assert.match(partsPlan, /parts_host_session/, `parts lookup: ${partsPlan}`);
  // The primary key of `part_vectors` is the implicit `sqlite_autoindex`; the
  // point is that the plan is a seek (`SEARCH … (storage_key=? …)`), not a scan.
  assert.match(vectorsPlan, /(autoindex_part_vectors|PRIMARY KEY)/, `vector lookup: ${vectorsPlan}`);
  assert.match(vectorsPlan, /storage_key=\?/, `vector lookup: ${vectorsPlan}`);
  assert.doesNotMatch(vectorsPlan, /SCAN part_vectors/, `vector lookup: ${vectorsPlan}`);

  // Negative proof: flip the one option and level ② reads the whole table.
  await normal.close();
  const scannedRun = await reopen({
    enabled: true,
    provider,
    monthlyTokenBudget: 1e9,
    __test: { scanAll: true },
  });
  const scanned = scannedRun.storage;
  const scanPage = await view(scanned).search({ text: QUERY, limit: 5, mode: 'hybrid' });
  assert.equal(scanPage.status, 'ok');
  const scanStats = scanned.semanticQueryStats;
  assert.equal(scanStats.scan_part_vectors, SESSIONS * PARTS, 'scanAll reads all 8000 vectors');
  assert.equal(scanStats.scan_parts, 0, 'and needs no session→key join (it reads every row)');
  console.log(
    `\n  two-level: sessions=${stats.scan_sessions} parts=${stats.scan_parts} ` +
      `vectors=${stats.scan_part_vectors} of ${SESSIONS * PARTS} stored\n` +
      `  statements: ${statementTotal.total} total (${statementTotal.session_vector} session_vector, ` +
      `${statementTotal.parts} parts, ${statementTotal.part_vectors} part_vectors)\n` +
      `  full scan (the regression the assertion above catches): ` +
      `vectors=${scanStats.scan_part_vectors}\n` +
      `  plans: ${sessionPlan} || ${partsPlan} || ${vectorsPlan}\n`,
  );
});

/* ======================================================================== *
 * 5. cursors
 * ======================================================================== */

test('cursor: keyword paging unchanged; hybrid pages with v3 and refuses a keyword cursor', async () => {
  const DIM = 8;
  const fake = fakeProvider({ dim: DIM });
  const { storage } = await openStorage({
    semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 10_000 },
  });
  // Three parts: two share the query, one is semantic-only, so the fused window
  // has enough rows for two pages at limit 1.
  await seedAndDrain(storage, [
    partDoc({ id: 'p1', session: 'ses_c', text: '检索流程第一页', seq: 1 }),
    partDoc({ id: 'p2', session: 'ses_c', text: '检索流程第二页内容', seq: 2 }),
    partDoc({ id: 'p3', session: 'ses_s', text: 'alpha beta gamma', seq: 3 }),
  ]);
  await storage.setPartVector(HOST, 'p1', 'ses_c', fake.provider.model, axis(DIM));
  await storage.setPartVector(HOST, 'p3', 'ses_s', fake.provider.model, axis(DIM, 0, 0.5));

  // Keyword paging still works, cursor and all (C1–C18 own the deep coverage).
  const page1 = await view(storage).search({ text: '检索流程', limit: 1 });
  assert.equal(page1.status, 'ok');
  assert.equal(typeof page1.cursor, 'string', 'keyword mode still returns a cursor');
  assert.match(page1.cursor, /^v2\./, 'keyword cursor is still v2.');
  const page2 = await view(storage).search({ text: '检索流程', limit: 1, cursor: page1.cursor });
  assert.equal(page2.status, 'ok');
  assert.notEqual(page2.items[0].partId, page1.items[0].partId, 'page 2 is a different row');

  // A fused hybrid page now pages too: a v3 cursor, and page 2 is a new row.
  const hybrid1 = await view(storage).search({ text: '检索流程', limit: 1, mode: 'hybrid' });
  assert.equal(hybrid1.status, 'ok');
  assert.equal(typeof hybrid1.cursor, 'string', 'a fused page has a next-page cursor now');
  assert.match(hybrid1.cursor, /^v3\./, 'the hybrid cursor is a distinct v3.');
  const hybrid2 = await view(storage).search({
    text: '检索流程',
    limit: 1,
    cursor: hybrid1.cursor,
    mode: 'hybrid',
  });
  assert.equal(hybrid2.status, 'ok');
  assert.notEqual(hybrid2.items[0].partId, hybrid1.items[0].partId, 'hybrid page 2 is a new row');
  assert.equal(hybrid2.restarted, undefined, 'a valid v3 cursor continues, it does not restart');

  // A **keyword** cursor handed to hybrid cannot index into a fused ranking: the
  // page restarts and says why (never a silent replay, never a wrong page).
  const crossed = await view(storage).search({
    text: '检索流程',
    limit: 1,
    cursor: page1.cursor,
    mode: 'hybrid',
  });
  assert.equal(crossed.status, 'ok');
  assert.equal(crossed.restarted, true, 'the caller knows to discard what it rendered');
  assert.equal(crossed.reason, 'cursor-unreadable');
  const fresh = await view(storage).search({ text: '检索流程', limit: 1, mode: 'hybrid' });
  assert.deepEqual(crossed.items, fresh.items, 'the restarted page is exactly page 1');

  // A consistently degraded sequence pages **exactly** like keyword mode.
  const { storage: offline } = await openStorage({
    semantic: {
      enabled: true,
      provider: fakeProvider({ dim: DIM, throwOnCall: true }).provider,
      monthlyTokenBudget: 1000,
    },
  });
  await seedAndDrain(offline, [
    partDoc({ id: 'q1', session: 'ses_o', text: '检索流程离线一', seq: 1 }),
    partDoc({ id: 'q2', session: 'ses_o', text: '检索流程离线二内容', seq: 2 }),
  ]);
  // A stored vector, so the reason is `offline` (provider throws) and not `no-vectors`.
  await offline.setPartVector(HOST, 'q1', 'ses_o', 'fake-8d', axis(DIM));
  const kwA = await view(offline).search({ text: '检索流程', limit: 1 });
  const hyA = await view(offline).search({ text: '检索流程', limit: 1, mode: 'hybrid' });
  assert.deepEqual(hyA.degraded, { reason: 'offline' });
  assert.equal(hyA.cursor, kwA.cursor, 'degraded hybrid page 1 carries the keyword cursor');
  const kwB = await view(offline).search({ text: '检索流程', limit: 1, cursor: kwA.cursor });
  const hyB = await view(offline).search({ text: '检索流程', limit: 1, cursor: hyA.cursor, mode: 'hybrid' });
  assert.deepEqual(hyB.degraded, { reason: 'offline' });
  assert.deepEqual(hyB.items, kwB.items, 'degraded hybrid page 2 == keyword page 2');
  assert.equal(hyB.cursor, kwB.cursor, 'and the same continuation');
  console.log(`\n  cursor: hybrid v3 pages; keyword cursor in hybrid → cursor-unreadable; degraded paging == keyword\n`);
});

/* ======================================================================== *
 * 6. stable order
 * ======================================================================== */

test('order: equal RRF scores are ordered by storage_key, whatever the insert order', async () => {
  const DIM = 8;
  const docs = [
    // keyword side: `zz` is the short doc (bm25 rank 1), `mm` the long one (rank 2)
    { id: 'zz', session: 'ses_k', text: '登录流程说明' },
    { id: 'mm', session: 'ses_k', text: '登录流程说明以及很多很多很多补充说明文字内容' },
    // semantic side: `aa` cos 1.0 (rank 1), `bb` cos 0.5 (rank 2); neither matches
    { id: 'aa', session: 'ses_s', text: 'qqq www eee' },
    { id: 'bb', session: 'ses_s', text: 'rrr ttt yyy' },
  ];
  const vectors = new Map([
    ['aa', axis(DIM, 0, 1)],
    ['bb', axis(DIM, 0, 0.5)],
  ]);

  const order = async (permutation) => {
    const fake = fakeProvider({ dim: DIM, vector: axis(DIM) });
    const { storage } = await openStorage({
      semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 10_000 },
    });
    const picked = permutation.map((index) => docs[index]);
    await seedAndDrain(
      storage,
      picked.map((doc, index) => partDoc({ ...doc, seq: index + 1 })),
    );
    for (const [id, vector] of vectors) {
      await storage.setPartVector(HOST, id, 'ses_s', fake.provider.model, vector);
    }
    const page = await view(storage).search({ text: '登录流程说明', limit: 10, mode: 'hybrid' });
    assert.equal(page.status, 'ok');
    return page.items.map((hit) => hit.partId);
  };

  const first = await order([0, 1, 2, 3]);
  const second = await order([3, 0, 2, 1]);
  const third = await order([2, 3, 1, 0]);
  // Ties: aa/zz at 1/61 and bb/mm at 1/62; the code-unit key breaks both.
  assert.deepEqual(first, ['aa', 'zz', 'bb', 'mm'], 'ties ordered by storage_key asc');
  assert.deepEqual(second, first, 'a different insert order gives the same order');
  assert.deepEqual(third, first, 'and a third one too');
  console.log(`\n  stable order across 3 insertion permutations: ${first.join(', ')}\n`);
});

/* ======================================================================== *
 * 7. the cost of the frozen schema, at 200k rows
 * ======================================================================== */

test('cost: at 200k part_vectors the level-② join is a key set, not a table scan (measured)', async () => {
  const DIM = 384;
  const SESSIONS = 400;
  const PARTS = 500;
  const TOP_K = 20;
  const MODEL = 'fake-8d';

  const { storage, path: dbPath } = await openStorage({
    file: true,
    semantic: {
      enabled: true,
      provider: fakeProvider({ dim: DIM, vector: axis(DIM) }).provider,
      monthlyTokenBudget: 1e9,
    },
  });
  const db = storage.executor;
  await seedAndDrain(storage, [partDoc({ id: 'probe', session: 'ses_probe', text: 'cost probe', seq: 1 })]);
  const slot = await slotOf(storage);

  const rng = mulberry32(77);
  const sessionMeans = [];
  storage.pauseSearchIndex('bulk');
  await db.exec('BEGIN');
  for (let s = 0; s < SESSIONS; s += 1) {
    const session = `c${String(s).padStart(4, '0')}`;
    const mean = randomVector(rng, DIM);
    const norm = l2(mean);
    sessionMeans.push({ session, mean, norm });
    const meanBytes = float32Bytes(mean);
    await db.run(
      'INSERT INTO session_vector (host_id, session_id, model, dim, vec, norm, source_count, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [HOST, session, MODEL, DIM, meanBytes, norm, PARTS, NOW],
    );
    for (let p = 0; p < PARTS; p += 1) {
      const id = `${session}:${p}`;
      const doc = partDoc({ id, session, text: `正文 ${id}`, seq: s * PARTS + p });
      await db.run(
        'INSERT INTO parts (storage_key, host_id, host_slot, id, message_id, session_id, part_seq, ' +
          'identity_key, text, doc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [`${HOST}:${id}`, HOST, slot, id, `msg_${id}`, session, p, null, doc.text, JSON.stringify(doc)],
      );
      await db.run(
        'INSERT INTO part_vectors (storage_key, model, dim, vec, norm, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [`${HOST}:${id}`, MODEL, DIM, meanBytes, norm, NOW],
      );
    }
  }
  await db.exec('COMMIT');
  storage.resumeSearchIndex();
  await storage.close();

  const queryVector = sessionMeans[3].mean;
  const provider = {
    model: MODEL,
    dim: DIM,
    async embed(texts) {
      return { vectors: texts.map(() => Float32Array.from(queryVector)), tokens: 5 };
    },
  };
  const driver = new NodeSqlExecutor({ path: dbPath });
  const reopened = track(
    new SqliteStorage({
      executor: driver,
      now,
      onClose: () => driver.close(),
      searchIndex: { debounceMs: 0, yieldMs: 0 },
      semantic: { enabled: true, provider, monthlyTokenBudget: 1e9 },
    }),
  );
  await reopened.open(scope);

  const time = async (run) => {
    const started = process.hrtime.bigint();
    const value = await run();
    return { value, ms: Number(process.hrtime.bigint() - started) / 1e6 };
  };

  // (a) the real path
  const twoLevel = await time(() =>
    view(reopened).search({ text: 'semantic cost probe zzz', limit: 10, mode: 'hybrid' }),
  );
  assert.equal(twoLevel.value.status, 'ok');
  const stats = reopened.semanticQueryStats;

  // (b) what the frozen schema makes it cost: `parts` → `storage_key`s.
  const join = await time(async () => {
    const names = sessionMeans.slice(0, TOP_K).map((entry) => entry.session);
    const holes = names.map(() => '?').join(', ');
    return reopened.executor.all(
      `SELECT storage_key FROM parts WHERE host_id = ? AND session_id IN (${holes})`,
      [HOST, ...names],
    );
  });

  // (c) the alternative the design forbids: every vector row of the host.
  const fullScan = await time(async () => {
    const rows = await reopened.executor.all(
      'SELECT storage_key, vec, norm FROM part_vectors ' +
        'WHERE storage_key >= ? AND storage_key < ? AND model = ?',
      [`${HOST}:`, `${HOST};`, MODEL],
    );
    // Decode + one dot per row is what a naive recall would do with them.
    let hits = 0;
    for (const row of rows) {
      const vector = decodeBytes(row.vec);
      let sum = 0;
      for (let i = 0; i < vector.length; i += 1) sum += vector[i] * queryVector[i];
      if (sum > 1e9) hits += 1;
    }
    return { rows: rows.length, hits };
  });

  assert.equal(stats.scan_sessions, SESSIONS, 'level ① scans the host’s 400 session vectors');
  assert.equal(stats.scan_parts, TOP_K * PARTS, 'level ② resolves 20 sessions × 500 parts');
  assert.equal(stats.scan_part_vectors, TOP_K * PARTS, 'and reads exactly those 10 000 vectors');
  assert.equal(fullScan.value.rows, SESSIONS * PARTS, 'the naive alternative reads all 200 000');
  assert.equal(twoLevel.value.items.length, 10, 'still a page of results');
  assert.equal(twoLevel.value.reason, 'semantic-topk', '400 sessions > K, so the window is bounded');

  // (d) T639 design A: page 2 **recomputes** the same ranking window and slices
  //     [10, 20). This is the number the card asks for: what one more page costs.
  assert.equal(typeof twoLevel.value.cursor, 'string', 'the first page has a v3 cursor to continue');
  const secondPage = await time(() =>
    view(reopened).search({ text: 'semantic cost probe zzz', limit: 10, mode: 'hybrid', cursor: twoLevel.value.cursor }),
  );
  assert.equal(secondPage.value.status, 'ok');
  assert.equal(secondPage.value.restarted, undefined, 'page 2 continues (the inputs did not change)');
  assert.equal(secondPage.value.items.length, 10, 'page 2 is a full page');
  const overlap = secondPage.value.items.filter((hit) => twoLevel.value.items.some((p1) => p1.partId === hit.partId));
  assert.equal(overlap.length, 0, 'page 2 shares no row with page 1');

  console.log(
    `\n  200k part_vectors (${SESSIONS} sessions × ${PARTS} parts, dim ${DIM}):\n` +
      `    two-level search (page 1): ${twoLevel.ms.toFixed(1)} ms ` +
      `(sessions ${stats.scan_sessions}, parts ${stats.scan_parts}, vectors ${stats.scan_part_vectors})\n` +
      `    page 2 (design-A recompute + slice): ${secondPage.ms.toFixed(1)} ms — the per-page cost\n` +
      `    session→key join: ${join.ms.toFixed(1)} ms for ${join.value.length} keys ` +
      `(${join.value.length / PARTS} of ${SESSIONS} sessions)\n` +
      `    full scan + decode + dot: ${fullScan.ms.toFixed(1)} ms for ${fullScan.value.rows} rows ` +
      `(×${(fullScan.ms / Math.max(twoLevel.ms, 0.001)).toFixed(0)} the two-level path)\n`,
  );
});
