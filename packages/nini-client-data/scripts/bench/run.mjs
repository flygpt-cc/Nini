#!/usr/bin/env node
/**
 * `@nini/client-data` read-path benchmark — turns S0's inferred numbers into
 * measurements.
 *
 *   node scripts/bench/run.mjs          (or: pnpm -C packages/nini-client-data bench)
 *
 * What is measured, and against the design's (so far unverified) thresholds:
 *
 *   loadSession          p95 ≤ 50 ms     random session (250 msgs / ~600 parts)
 *   select transcript    p95 ≤ 15 ms     { store:'transcript', session, limit:100 }
 *   select sessions      p95 ≤ 15 ms     200 rows
 *   apply one frame      p95 ≤ 0.3 ms    one `part.delta` through EventApplier.push
 *   fanout broadcast     p95 ≤ 1 ms      20 subscribers, none of them re-selects
 *   fanout re-select     proportional   20 subscribers × one full re-select each
 *   insert part           —              put('parts', [one])
 *   cold open             —              new storage → open() → first loadSession
 *
 * Three storage implementations run: `MemoryStorage` (no I/O), `SqliteStorage`
 * on `node:sqlite` over a **real file** (disk megabytes, the desktop/Tauri
 * shape) and `IndexedDbStorage` on the repo's fake IndexedDB (a JS double —
 * *not* representative of a browser; see the notes in the output).
 *
 * Env overrides (piloting / column selection):
 *   BENCH_IMPLS=memory,sqlite   which columns to run (default: memory,sqlite;
 *                               `idb` must be asked for by name — see below)
 *   BENCH_SAMPLES=N             samples per metric (default 200)
 *   BENCH_MESSAGES=N            shrink the dataset (pilot only)
 *   BENCH_SWAP_GATE=override    proceed even if swap is above the 80% guard
 *   BENCH_NO_FSYNC=1            sqlite: PRAGMA synchronous=OFF (not the default)
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { buildPackage, loadPackage, packageDir } from '../_build.mjs';
import { createFakeIndexedDB } from '../fake-indexeddb.mjs';
import {
  DATASET,
  describeDataset,
  messageId,
  mulberry32,
  partsForMessage,
  seedStorage,
  sessionId,
} from './seed.mjs';
import { THRESHOLDS, bytes, failures, num, renderTable } from './report.mjs';

const SAMPLES = Number(process.env.BENCH_SAMPLES ?? 200);
const COLD_SAMPLES = Number(process.env.BENCH_COLD ?? 20);
/** Pilot-only: shrink the dataset. The acceptance run must leave this unset. */
const MESSAGES = process.env.BENCH_MESSAGES ? Number(process.env.BENCH_MESSAGES) : 0;
const datasetOptions = MESSAGES ? { messages: MESSAGES } : {};
const NOW = '2026-12-10T00:00:00.000Z';
const now = () => NOW;
const scope = { server_id: 'srv_bench', user_id: 'usr_bench', account_key: 'bench0001' };
const ACCOUNT = 'acc_bench';

/** Columns to run. Order is the order they are seeded and measured in. */
const ALL_IMPLS = ['memory', 'sqlite', 'idb'];
/**
 * `idb` (the fake IndexedDB double) is **opt-in**: its unique-index check
 * copies the whole table on every `put`, so a 120k-row seed takes ~80 minutes
 * and its numbers are not browser evidence anyway. Ask for it by name.
 */
const IMPLS = (process.env.BENCH_IMPLS ?? 'memory,sqlite')
  .split(',')
  .map((name) => name.trim().toLowerCase())
  .filter(Boolean);
const want = (name) => IMPLS.includes(name);
for (const name of IMPLS) {
  if (!ALL_IMPLS.includes(name)) throw new Error(`BENCH_IMPLS: unknown column "${name}" (have ${ALL_IMPLS.join(', ')})`);
}

const rows = [];
let peakRss = 0;
const bumpRss = () => {
  const value = process.memoryUsage().rss;
  if (value > peakRss) peakRss = value;
  return value;
};

/* ------------------------------------------------- environment telemetry */

/**
 * `vm_stat` counters, sampled around the run.
 *
 * `sysctl vm.swapusage` is a *high-water* counter — it stays at "used" long
 * after the pages come back — so it is a guard, not a measurement. The
 * **pageout delta during the run** is the direct evidence of thrash: if the
 * kernel writes nothing out while we measure, the read numbers are not being
 * paid for by the swap file.
 */
function vmCounters() {
  const out = execFileSync('vm_stat', { encoding: 'utf8' });
  const grab = (label) => {
    const match = out.match(new RegExp(`${label}:\\s+(\\d+)`));
    return match ? Number(match[1]) : 0;
  };
  const pageSize = Number((out.match(/page size of (\d+) bytes/) ?? [0, 4096])[1]);
  return { pageouts: grab('Pages swapped out') || grab('Pageouts'), pageins: grab('Pageins'), pageSize };
}

function swapUsage() {
  const out = execFileSync('sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8' });
  const mb = (label) => {
    const match = out.match(new RegExp(`${label} = ([\\d.]+)M`));
    return match ? Number(match[1]) : 0;
  };
  const total = mb('total');
  const used = mb('used');
  return { raw: out.trim(), totalMb: total, usedMb: used, ratio: total ? used / total : 0 };
}

const swapBefore = swapUsage();
const vmBefore = vmCounters();
const SWAP_GATE = 0.8;
const swapOverGate = swapBefore.ratio > SWAP_GATE;
const swapOverride = process.env.BENCH_SWAP_GATE === 'override';

/* ------------------------------------------------------------- sqlite col */

/**
 * Compile `src/entries/sqlite-node.ts` (the `@nini/client-data/sqlite` entry)
 * next to the main build. `_build.mjs` only compiles `src/index.ts`, and the
 * SQLite port is a separate entry point, so the bench builds it itself rather
 * than teaching the shared helper about one platform.
 */
function buildSqliteEntry() {
  const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-client-data-sqlite-'));
  execFileSync(
    path.join(packageDir, '..', '..', 'node_modules', '.bin', 'tsc'),
    [
      path.join(packageDir, 'src/entries/sqlite-node.ts'),
      '--outDir',
      outDir,
      '--module',
      'commonjs',
      '--moduleResolution',
      'node10',
      '--target',
      'es2022',
      '--lib',
      'es2022,dom',
      '--skipLibCheck',
      '--noCheck',
      '--ignoreDeprecations',
      '6.0',
      '--ignoreConfig',
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  return outDir;
}

/**
 * Raw-SQL probes on the same file the `SqliteStorage` column used.
 *
 * `SqliteStorage.loadSession` reads the **whole** store and filters in JS (see
 * `#scan` in `src/infrastructure/storage-sqlite.ts`), so the schema's
 * `parts_host_session` index cannot help it. These two probes measure what the
 * index is actually worth, so "the index exists" and "the index is used" stop
 * being the same claim.
 */
async function sqliteIndexProbes(dbPath, sessionIdToRead) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  // Same column list `SqliteStorage` reads (`PART_READ_COLUMNS`), so the two
  // probes differ only in the WHERE clause: index range vs full host scan.
  const COLUMNS = 'doc, id, storage_key, host_id, identity_key, text, state, tool, alias_ids';
  const indexed = db.prepare(`SELECT ${COLUMNS} FROM parts WHERE host_id = ? AND session_id = ?`);
  const full = db.prepare(`SELECT ${COLUMNS} FROM parts WHERE host_id = ?`);
  const measure = (stmt, ...params) => {
    const timings = [];
    let count = 0;
    for (let i = 0; i < 50; i += 1) {
      const started = performance.now();
      count = stmt.all(...params).length;
      timings.push(performance.now() - started);
    }
    const stats = summarize(timings);
    return { samples: timings.length, rows: count, ...stats };
  };
  const indexedStats = measure(indexed, 'host0', sessionIdToRead);
  const fullStats = measure(full, 'host0');
  const plan = db
    .prepare('EXPLAIN QUERY PLAN SELECT id FROM parts WHERE host_id = ? AND session_id = ?')
    .all('host0', sessionIdToRead)
    .map((row) => row.detail);
  db.close();
  return { indexedStats, fullStats, plan };
}

/* ---------------------------------------------------------------- json out */

/**
 * The baseline directory — **committed** (34 files at the time of writing).
 * Only a real measurement run lands here: a `valid: true`/`valid: false`
 * envelope from `writeResultFiles()`. A run the swap guard refused writes to
 * `writeBlockedFile()` below instead, because it is not a baseline and nothing
 * (no script, no doc) parses a `kind: 'blocked'` file out of this directory.
 */
const RESULTS_DIR = path.join(packageDir, 'scripts/bench/results');

function writeResultFiles(label, payload, markdown) {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const written = [];
  for (const [impl, column] of Object.entries(payload.columns)) {
    const file = path.join(RESULTS_DIR, `${label}-${impl}.json`);
    writeFileSync(file, `${JSON.stringify({
      ...payload.envelope,
      impl,
      metrics: column.metrics,
      seed: column.seed,
      totals: column.totals,
    }, null, 2)}\n`);
    written.push(file);
  }
  const combined = path.join(RESULTS_DIR, `${label}-all.json`);
  writeFileSync(combined, `${JSON.stringify(payload, null, 2)}\n`);
  written.push(combined);
  if (markdown) {
    const report = path.join(RESULTS_DIR, `${label}-report.md`);
    writeFileSync(report, `${markdown}\n`);
    written.push(report);
  }
  return written;
}

/**
 * Why a refused run is recorded **outside the repository**: `RESULTS_DIR` is
 * tracked, so a blocked run used to add an untracked `kind: 'blocked'` file and
 * dirty `git status` on any machine that ran the bench while memory was tight.
 * The record still exists (the swap snapshot is evidence for "why no numbers"),
 * it just goes to the OS temp dir and its absolute path is printed.
 */
function writeBlockedFile(payload) {
  const dir = path.join(os.tmpdir(), 'nini-bench-blocked');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-all.json`);
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
  return file;
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: sorted[sorted.length - 1],
    mean: sum / sorted.length,
  };
}

/** Async metric: the sample covers the whole awaited operation. */
async function measureAsync(metric, impl, samples, fn, target) {
  const timings = new Array(samples);
  for (let i = 0; i < samples; i += 1) {
    const started = performance.now();
    const result = fn(i);
    if (result && typeof result.then === 'function') await result;
    timings[i] = performance.now() - started;
    if ((i & 15) === 0) bumpRss();
  }
  const stats = summarize(timings);
  rows.push({ metric, impl, samples, target, ...stats });
  return stats;
}

/** Sync metric: no promise settlement is counted (µs-scale work). */
function measureSync(metric, impl, samples, fn, target) {
  const timings = new Array(samples);
  for (let i = 0; i < samples; i += 1) {
    const started = performance.now();
    fn(i);
    timings[i] = performance.now() - started;
  }
  const stats = summarize(timings);
  rows.push({ metric, impl, samples, target, ...stats });
  return stats;
}

async function timed(fn) {
  const started = performance.now();
  const value = await fn();
  return { ms: performance.now() - started, value };
}

function walkVisible(bundle) {
  return {
    messages: bundle?.messages?.length ?? 0,
    parts: bundle?.parts?.length ?? 0,
    hasSession: Boolean(bundle?.session),
  };
}

/** Expected parts of one session (the per-message plan is deterministic). */
function expectedParts(sessionIndex) {
  const per = dataset.rows.messages / dataset.rows.sessions;
  let total = 0;
  for (let i = 0; i < per; i += 1) {
    total += partsForMessage(sessionIndex * per + i).length;
  }
  return total;
}

/* ------------------------------------------------------------------- main */

const overallStart = performance.now();

/**
 * Fingerprint of the `src/` tree under test.
 *
 * Slice 2c (`parts.identity_key`) was being edited by another session while
 * this bench ran, so every number here is only meaningful together with the
 * hash of the code that produced it. Walked from disk (not `git`) so the same
 * function works in a frozen snapshot copy.
 */
function srcFingerprint() {
  const root = path.join(packageDir, 'src');
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(root);
  files.sort();
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(path.relative(root, file));
    hash.update(readFileSync(file));
  }
  return hash.digest('hex').slice(0, 16);
}

function headSha() {
  try {
    return `HEAD \`${execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: path.resolve(packageDir, '..', '..'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()}\``;
  } catch {
    return 'team 快照副本';
  }
}

const srcBefore = srcFingerprint();
const outDir = buildPackage();
const pkg = await loadPackage(outDir);
const { EventApplier, HOST0, IndexedDbStorage, MemoryStorage, QueryEngine } = pkg;

const dataset = describeDataset(datasetOptions);

const pickSession = (() => {
  const rng = mulberry32(0xabcdef);
  return () => sessionId(Math.floor(rng() * dataset.rows.sessions));
})();

const target = sessionId(7); // 250 messages, ~600 parts
const otherSession = sessionId(8);
const targetFirstMessage = messageId(7 * (dataset.rows.messages / dataset.rows.sessions));
const insertPart = (impl, i) => ({
  id: `bench_ins_${impl}:0`,
  message_id: targetFirstMessage,
  session_id: 'ses_bench',
  type: 'text',
  text: 'benchmark single-row insert '.padEnd(320, '.'),
  created_at: NOW,
  updated_at: NOW,
  last_delta_seq: 0,
  account_id: ACCOUNT,
  rev: i + 1,
  server_seq: i + 1,
  deleted: 0,
});

const chunks = [];
const say = (line = '') => {
  chunks.push(line);
  process.stdout.write(`${line}\n`);
};
const progress = (line) => process.stderr.write(`${line}\n`);
const memLine = (label) => {
  const usage = process.memoryUsage();
  bumpRss();
  progress(
    `  [mem] ${label}: rss=${bytes(usage.rss)} heapUsed=${bytes(usage.heapUsed)} external=${bytes(usage.external)}`,
  );
};

/** A merged/degraded part would mean the dataset is not 120k distinct rows. */
function assertCleanIdentity(impl, stats) {
  if (stats.part_identity_merged_total !== 0 || stats.part_identity_degraded_total !== 0) {
    throw new Error(
      `${impl}: parts collided during seeding (merged=${stats.part_identity_merged_total}, degraded=${stats.part_identity_degraded_total}) — the dataset's row counts are a lie`,
    );
  }
}

const seedLines = [];
const seedReport = (impl, result) => {
  seedLines.push(
    `- **${impl}** 写入 ${result.upToSeq} 行耗时 **${num(result.elapsedMs)} ms**` +
      Object.entries(result.stores)
        .map(
          ([store, info]) =>
            `\n  - \`${store}\`: ${info.rows} 行 / ${info.batches} 批 / ${num(info.ms)} ms`,
        )
        .join(''),
  );
};

async function storageReadMetrics(impl, view, openCold, counts) {
  // --- loadSession
  const firstId = pickSession();
  const firstBundle = await view.loadSession(firstId);
  const shape = walkVisible(firstBundle);
  const expectedMessages = dataset.rows.messages / dataset.rows.sessions;
  if (shape.messages !== expectedMessages) {
    throw new Error(`${impl}: loadSession returned ${shape.messages} messages, expected ${expectedMessages}`);
  }
  if (shape.parts !== expectedParts(Number(firstId.slice(4)))) {
    throw new Error(`${impl}: loadSession returned ${shape.parts} parts, expected ${expectedParts(Number(firstId.slice(4)))}`);
  }
  progress(`  ${impl}: loadSession shape ok (${shape.messages} msgs / ${shape.parts} parts of ${firstId})`);

  const loadStats = await measureAsync(
    'loadSession (1 session)',
    impl,
    SAMPLES,
    () => view.loadSession(pickSession()),
    THRESHOLDS['loadSession (1 session)'],
  );
  progress(`  ${impl}: loadSession p50=${num(loadStats.p50)}ms p95=${num(loadStats.p95)}ms`);

  // --- insert part
  await measureAsync(
    'insert part (1 row put)',
    impl,
    SAMPLES,
    (i) => view.put('parts', [insertPart(impl.toLowerCase().replace(/\W+/g, '_'), i)]),
    THRESHOLDS['insert part (1 row put)'],
  );

  // --- cold open
  await measureAsync(
    'cold open (open + first loadSession)',
    impl,
    COLD_SAMPLES,
    () => openCold(pickSession()),
    THRESHOLDS['cold open (open + first loadSession)'],
  );

  return { counts, shape, sessionId: firstId, expected: { messages: expectedMessages, parts: expectedParts(Number(firstId.slice(4))) } };
}

async function queryMetrics(impl, view) {
  const engine = new QueryEngine({ storage: view });
  const hydrate = await timed(() => engine.hydrate());
  progress(`  ${impl}: hydrate ${num(hydrate.ms)}ms, ${engine.stats.documents} docs mirrored`);

  // --- select transcript: bump the version so every sample recomputes instead
  // of returning the cached page (production hits this path on every event).
  let bump = 0;
  const transcriptPage = engine.select({ store: 'transcript', where: { session_id: target }, limit: 100 });
  const pageShape = { canonical: transcriptPage.canonical_count, pending: transcriptPage.pending_count };
  await measureAsync(
    'select transcript (limit 100)',
    impl,
    SAMPLES,
    () => {
      bump += 1;
      engine.apply([
        {
          store: 'messages',
          key: 'bench_bump_msg',
          op: 'put',
          doc: { id: 'bench_bump_msg', session_id: otherSession, created_at: NOW, updated_at: NOW, rev: bump },
        },
      ]);
      return engine.select({ store: 'transcript', where: { session_id: target }, limit: 100 });
    },
    THRESHOLDS['select transcript (limit 100)'],
  );

  // Cached hit, for contrast: the same spec without an intervening event.
  const cachedStats = await measureAsync(
    'select transcript (limit 100, cached)',
    impl,
    SAMPLES,
    () => engine.select({ store: 'transcript', where: { session_id: target }, limit: 100 }),
    null,
  );
  progress(`  ${impl}: cached select p50=${num(cachedStats.p50)}ms`);

  // --- select sessions (200 rows)
  const sessionBump = { id: sessionId(0), title: 'session 0', status: 'idle', updated_at: NOW, pinned_at: null };
  await measureAsync(
    'select sessions (200 rows)',
    impl,
    SAMPLES,
    (i) => {
      engine.apply([{ store: 'sessions', key: sessionId(0), op: 'put', doc: { ...sessionBump, rev: 10_000 + i } }]);
      return engine.select({ store: 'sessions', limit: 200 });
    },
    THRESHOLDS['select sessions (200 rows)'],
  );

  // --- apply one frame (EventApplier has no storage dependency: it only
  // projects a frame into mutations; the caller commits them).
  const applier = new EventApplier({
    host: HOST0,
    accountId: ACCOUNT,
    resolveDoc: (store, key) => engine.get(store, key),
  });
  let seq = 0;
  const applyStats = measureSync(
    'apply one frame (part.delta)',
    impl,
    SAMPLES,
    () => {
      seq += 1;
      const result = applier.push({
        type: 'part.delta',
        seq,
        session: target,
        data: { part_id: `bench_delta_${seq}`, message_id: targetFirstMessage, delta: 'abc' },
      });
      if (result.kind !== 'applied') throw new Error(`apply one frame: unexpected ${result.kind}`);
    },
    THRESHOLDS['apply one frame (part.delta)'],
  );
  progress(`  ${impl}: apply frame p50=${num(applyStats.p50)}ms`);

  // --- fanout. Two different questions, deliberately two rows:
  //
  //   1. "one broadcast, 20 subscribers" — what the design's ≤1 ms is about.
  //      The cost *inherent* to notifying 20 observers: 20 signature probes
  //      plus the dispatch loop. `subscribe()` computes the spec's version
  //      signature and `flushNotifications()` skips any spec whose signature is
  //      unchanged (§9.1 "unaffected specs are never notified"), so subscribers
  //      whose narrow spec is untouched never reach `select()` at all. The
  //      mutation below lands in `otherSession`, which none of the 20 specs
  //      watch: this is the number the 1 ms threshold is meaningful for.
  //
  //   2. "20 subscribers that all re-select" — the current implementation's
  //      worst case, kept as evidence rather than deleted: `subscribe()`'s own
  //      callback always calls `select(spec)` (see `src/application/query-engine.ts`
  //      `subscribe`), so a subscription that shares a spec with 19 others pays
  //      20 full re-computes per event. Its threshold is proportional to the
  //      measured `select transcript` p95 (20 × p95 × 1.5) instead of an
  //      absolute 1 ms, because it is by construction 20 selects.
  const narrowUnsubs = [];
  for (let i = 1; i <= 20; i += 1) {
    narrowUnsubs.push(engine.subscribe({ store: 'transcript', where: { session_id: sessionId(100 + i) }, limit: 100 }, () => {}));
  }
  let narrowBump = 0;
  // Nothing is bound to the result: `measureAsync` already appends the samples
  // to `rows` (that is what the report reads), exactly like the `20x` variant
  // below. The binding this replaced was never read anywhere.
  await measureAsync(
    'fanout broadcast (20 subs, no spec change)',
    impl,
    SAMPLES,
    () => {
      narrowBump += 1;
      engine.apply([
        {
          store: 'parts',
          key: `${targetFirstMessage}:9`,
          op: 'put',
          doc: {
            id: `${targetFirstMessage}:9`,
            message_id: targetFirstMessage,
            session_id: target,
            type: 'text',
            text: `fanout ${narrowBump}`.padEnd(240, '.'),
            created_at: NOW,
            updated_at: NOW,
            last_delta_seq: narrowBump,
          },
        },
      ]);
      engine.flushNotifications();
    },
    THRESHOLDS['fanout broadcast (20 subs, no spec change)'],
  );
  for (const unsub of narrowUnsubs) unsub();

  const wideUnsubs = [];
  for (let i = 1; i <= 20; i += 1) {
    wideUnsubs.push(engine.subscribe({ store: 'transcript', where: { session_id: target }, limit: i * 10 }, () => {}));
  }
  const selectTarget = rows.find((row) => row.metric === 'select transcript (limit 100)' && row.impl === impl);
  /**
   * Tolerance on the proportional threshold. Both sides of this ratio are
   * p95s, and the bench's own run-to-run p95 spread is 13–17% (two 50k runs on
   * identical code: 673 and 808 ms for the same cell), so a factor of exactly
   * 1.0 would flag noise. 1.5 absorbs the measurement, nothing more: the row
   * still fails if fanout grows past ~30 equivalent selects, which is the
   * signal it exists for.
   */
  const FANOUT_RESELECT_FACTOR = 1.5;
  const fanoutTarget = selectTarget ? selectTarget.p95 * 20 * FANOUT_RESELECT_FACTOR : null;
  let fanoutBump = 0;
  await measureAsync(
    'fanout via full re-select (20x)',
    impl,
    Math.min(SAMPLES, 50),
    () => {
      fanoutBump += 1;
      engine.apply([
        {
          store: 'parts',
          key: `${targetFirstMessage}:9`,
          op: 'put',
          doc: {
            id: `${targetFirstMessage}:9`,
            message_id: targetFirstMessage,
            session_id: target,
            type: 'text',
            text: `fanout ${fanoutBump}`.padEnd(240, '.'),
            created_at: NOW,
            updated_at: NOW,
            last_delta_seq: fanoutBump,
          },
        },
      ]);
      engine.flushNotifications();
    },
    fanoutTarget,
  );
  for (const unsub of wideUnsubs) unsub();

  const mirroredDocs = engine.stats.documents;
  engine.clear();
  return { hydrateMs: hydrate.ms, mirroredDocs, pageShape };
}

/* ---------------------------------------------------------- MemoryStorage */

say('## 1. 数据集');
say();
say(
  `固定 seed \`0x${DATASET.seed.toString(16)}\`：${dataset.rows.sessions} sessions / ` +
    `${dataset.rows.messages.toLocaleString('en-US')} messages / ` +
    `${dataset.rows.parts.toLocaleString('en-US')} parts / ${dataset.rows.outbox.toLocaleString('en-US')} outbox。`,
);
say();
say('`part.text` 长度分布（数据集实测，非估算）：');
say();
const text = dataset.text;
say(
  `n=${text.count.toLocaleString('en-US')} · 总量 **${bytes(text.bytes)}** · mean **${text.mean.toFixed(0)} B** · ` +
    `p50 ${text.p50} B · p95 ${text.p95} B · p99 ${text.p99} B · max ${bytes(text.max)}`,
);
say();
say('| 长度档 | 行数 | 占比 | 字节 |');
say('| --- | ---: | ---: | ---: |');
for (const bucket of text.buckets) {
  say(`| ${bucket.label} | ${bucket.count.toLocaleString('en-US')} | ${(bucket.share * 100).toFixed(1)}% | ${bytes(bucket.bytes)} |`);
}
say();
say(
  `parts 类型构成（每种类型都满足 slice 2c 的 \`identity_key\` 唯一性：text/reasoning 每消息至多一条，tool 每条带独立 \`call_id\`）：` +
    dataset.partsByType.map((entry) => `\`${entry.type}\` ${entry.rows.toLocaleString('en-US')} 行 / 均 ${(entry.bytes / entry.rows).toFixed(0)} B`).join(' · ') +
    '。',
);
say();

/* ------------------------------------------------------------- the columns */

const MEMORY = 'MemoryStorage';
const SQLITE = 'SqliteStorage (node:sqlite, file)';
const IDB = 'IndexedDbStorage (fake)';
const columns = {};
let memoryCounts = null;

if (swapOverGate && !swapOverride) {
  // `vm.swapusage` is a high-water counter, so this is a blunt guard: it can
  // trip on a machine that is no longer thrashing. Overriding it is a **recorded
  // decision** — the report always prints both the guard value and the Pageouts
  // delta that actually decides whether the read numbers are trustworthy.
  progress(
    `blocked: swap ${(swapBefore.ratio * 100).toFixed(1)}% > 80% guard (${swapBefore.usedMb.toFixed(0)}/${swapBefore.totalMb.toFixed(0)} MB). ` +
      'Set BENCH_SWAP_GATE=override to run anyway (Pageouts delta still decides validity).',
  );
  const blockedFile = writeBlockedFile({
    envelope: {
      kind: 'blocked',
      reason: 'swap over guard',
      swap: swapBefore,
      guard: SWAP_GATE,
      hint: 'BENCH_SWAP_GATE=override',
    },
    columns: {},
  });
  progress(`blocked record (not a baseline, outside the repo): ${blockedFile}`);
  rmSync(outDir, { recursive: true, force: true });
  process.exit(3);
}

const onStore = (name, info) => progress(`    ${name}: ${info.rows} 行 / ${info.batches} 批 / ${num(info.ms)} ms`);

if (want('memory')) {
  progress('seeding MemoryStorage…');
  const memory = new MemoryStorage({ now });
  await memory.open(scope);
  const memorySeed = await seedStorage(memory, { host: HOST0, onStore, ...datasetOptions });
  const memoryIdentity = memory.stats;
  assertCleanIdentity(MEMORY, memoryIdentity);
  bumpRss();
  seedReport(MEMORY, memorySeed);
  memLine('after MemoryStorage seed');
  const memoryView = memory.for(HOST0);
  memoryCounts = {
    sessions: await memoryView.count('sessions'),
    messages: await memoryView.count('messages'),
    parts: await memoryView.count('parts'),
    outbox: await memoryView.count('outbox'),
  };
  progress(`MemoryStorage rows: ${JSON.stringify(memoryCounts)}`);

  const memoryShape = await storageReadMetrics(
    MEMORY,
    memoryView,
    async (session) => {
      const storage = new MemoryStorage({ now });
      await storage.open(scope);
      await storage.for(HOST0).loadSession(session);
    },
    memoryCounts,
  );

  memLine('before MemoryStorage query metrics');
  const memoryQuery = await queryMetrics(MEMORY, memoryView);
  memLine('after MemoryStorage query metrics');
  await memory.close();
  bumpRss();
  columns.memory = {
    name: MEMORY,
    seed: memorySeed,
    counts: memoryCounts,
    shape: memoryShape,
    query: memoryQuery,
    identity: memoryIdentity,
  };
}

/* --------------------------------------------------------------- sqlite */

if (want('sqlite')) {
  progress('building the sqlite entry…');
  const sqliteOut = buildSqliteEntry();
  const sqlite = await import(pathToFileURL(path.join(sqliteOut, 'entries/sqlite-node.js')).href);
  const { createNodeSqliteStorage } = sqlite;

  // A **real file** on the temp dir: `:memory:` would skip the pager, the WAL
  // and the page cache, which is exactly what a desktop install pays for.
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'nini-bench-sqlite-'));
  const dbPath = path.join(workDir, 'client-data.db');
  progress(`sqlite file: ${dbPath}`);

  const stoppedAt = async function stopped(stage, error) {
    throw new Error(`SqliteStorage failed at ${stage}: ${error && error.message ? error.message : error}`);
  };

  // No initialisers: the `try` below either assigns all seven before the single
  // read (`columns.sqlite` after the `finally`) or throws out of the block, so a
  // placeholder would only ever be dead — and a dead `0` for `fileBytes` is how
  // a truncated measurement could look like a real one.
  let sqliteSeed;
  let sqliteCounts;
  let sqliteShape;
  let sqliteQuery;
  let sqliteIdentity;
  let fileBytes;
  let walBytes;
  const seedStarted = performance.now();
  try {
    const storage = createNodeSqliteStorage({ path: dbPath, now });
    await storage.open(scope).catch((error) => stoppedAt('open()', error));
    // ≤500 rows per batch, one transaction per batch — the storage's own batch
    // semantics, not 120k single-row puts.
    sqliteSeed = await seedStorage(storage, { host: HOST0, batchSize: 500, onStore, ...datasetOptions }).catch(
      (error) => stoppedAt('seedStorage()', error),
    );
    sqliteIdentity = storage.stats;
    bumpRss();
    seedReport(SQLITE, sqliteSeed);
    memLine('after SqliteStorage seed');
    const view = storage.for(HOST0);
    sqliteCounts = {
      sessions: await view.count('sessions'),
      messages: await view.count('messages'),
      parts: await view.count('parts'),
      outbox: await view.count('outbox'),
    };
    progress(`SqliteStorage rows: ${JSON.stringify(sqliteCounts)}`);
    if (memoryCounts && JSON.stringify(sqliteCounts) !== JSON.stringify(memoryCounts)) {
      throw new Error(`dataset mismatch: ${JSON.stringify({ memoryCounts, sqliteCounts })}`);
    }
    fileBytes = statSync(dbPath).size;
    walBytes = existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0;

    sqliteShape = await storageReadMetrics(
      SQLITE,
      view,
      async (session) => {
        // Cold open on a fresh *connection* over the same populated file — the
        // shape a desktop app pays at launch.
        const fresh = createNodeSqliteStorage({ path: dbPath, now });
        await fresh.open(scope);
        await fresh.for(HOST0).loadSession(session);
        await fresh.close();
      },
      sqliteCounts,
    );

    memLine('before SqliteStorage query metrics');
    sqliteQuery = await queryMetrics(SQLITE, view);
    memLine('after SqliteStorage query metrics');

    progress('probing the parts index directly (read-only, same file)…');
    sqliteQuery.probes = await sqliteIndexProbes(dbPath, target);
    progress(
      `  indexed parts query: rows=${sqliteQuery.probes.indexedStats.rows} p95=${num(sqliteQuery.probes.indexedStats.p95)}ms · ` +
        `full parts scan: rows=${sqliteQuery.probes.fullStats.rows} p95=${num(sqliteQuery.probes.fullStats.p95)}ms · ` +
        `plan=${sqliteQuery.probes.plan.join(' / ')}`,
    );
    await storage.close();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(sqliteOut, { recursive: true, force: true });
  }
  columns.sqlite = {
    name: SQLITE,
    seed: sqliteSeed,
    counts: sqliteCounts,
    shape: sqliteShape,
    query: sqliteQuery,
    identity: sqliteIdentity,
    files: { dbBytes: fileBytes, walBytes, seedWallMs: performance.now() - seedStarted },
  };
}

/* ------------------------------------------------------- IndexedDbStorage */

if (want('idb')) {
  progress('seeding IndexedDbStorage (fake IndexedDB)…');
  const factory = createFakeIndexedDB();
  const databaseName = 'bench-client-data-50k';
  const idb = new IndexedDbStorage({ factory, databaseName, now });
  await idb.open(scope);
  const idbSeed = await seedStorage(idb, { host: HOST0, onStore, ...datasetOptions });
  const idbIdentity = idb.stats;
  assertCleanIdentity(IDB, idbIdentity);
  bumpRss();
  seedReport(IDB, idbSeed);
  memLine('after IndexedDbStorage seed');
  const idbView = idb.for(HOST0);
  const idbCounts = {
    sessions: await idbView.count('sessions'),
    messages: await idbView.count('messages'),
    parts: await idbView.count('parts'),
    outbox: await idbView.count('outbox'),
  };
  progress(`IndexedDbStorage rows: ${JSON.stringify(idbCounts)}`);
  if (memoryCounts && JSON.stringify(idbCounts) !== JSON.stringify(memoryCounts)) {
    throw new Error(`dataset mismatch between implementations: ${JSON.stringify({ memoryCounts, idbCounts })}`);
  }

  const idbShape = await storageReadMetrics(
    IDB,
    idbView,
    async (session) => {
      const storage = new IndexedDbStorage({ factory, databaseName, now });
      await storage.open(scope);
      await storage.for(HOST0).loadSession(session);
      await storage.close();
    },
    idbCounts,
  );

  memLine('before IndexedDbStorage query metrics');
  const idbQuery = await queryMetrics(IDB, idbView);
  memLine('after IndexedDbStorage query metrics');
  await idb.close();
  bumpRss();
  columns.idb = {
    name: IDB,
    seed: idbSeed,
    counts: idbCounts,
    shape: idbShape,
    query: idbQuery,
    identity: idbIdentity,
  };
}

/* ---------------------------------------------------------------- report */

say('## 2. 写入耗时（同一份数据集）');
say();
for (const line of seedLines) say(line);
const identityLines = Object.values(columns)
  .filter((column) => column.identity)
  .map(
    (column) =>
      `${column.name} 合并 ${column.identity.part_identity_merged_total} / 降级 ${column.identity.part_identity_degraded_total}`,
  );
say(
  `parts 身份（slice 2c \`identity_key\`）：${identityLines.join(' · ')}，` +
    '必须全为 0，否则说明数据集里的 parts 会互相合并、120k 行根本不成立。',
);
if (columns.sqlite?.files) {
  say(
    `SqliteStorage 落盘：\`client-data.db\` ${bytes(columns.sqlite.files.dbBytes)}` +
      (columns.sqlite.files.walBytes ? ` + WAL ${bytes(columns.sqlite.files.walBytes)}` : '') +
      `（临时目录下的真实文件，跑完删除）。`,
  );
}
say();

const totalMs = performance.now() - overallStart;

say('## 3. 结果表（p50 / p95 / p99 / max，单位 ms）');
say();
say(renderTable(rows));
say();

const misses = failures(rows);
say('## 4. 不达标明细（按 p95 与阈值之比排序）');
say();
if (misses.length === 0) {
  say('无。所有带阈值的指标 p95 均达标。');
} else {
  say('| 指标 | 实现 | p95 | 阈值 | 超出 | 倍数 |');
  say('| --- | --- | ---: | ---: | ---: | ---: |');
  for (const miss of misses) {
    say(
      `| ${miss.metric} | ${miss.impl} | ${num(miss.p95)} | ${num(miss.target)} | +${num(miss.over)} | ×${miss.factor.toFixed(1)} |`,
    );
  }
}
say();

const loadRow = (impl) => rows.find((row) => row.metric === 'loadSession (1 session)' && row.impl === impl);

say(
  `## 5. \`loadSession\` 结论（${dataset.rows.messages.toLocaleString('en-US')} messages / ` +
    `${dataset.rows.parts.toLocaleString('en-US')} parts）`,
);
say();
for (const column of Object.values(columns)) {
  const row = loadRow(column.name);
  if (!row) continue;
  say(
    `- **${column.name}**: p50 ${num(row.p50)} ms · p95 **${num(row.p95)} ms** · p99 ${num(row.p99)} ms · max ${num(row.max)} ms → ` +
      `${row.p95 <= 50 ? '达标' : `不达标（×${(row.p95 / 50).toFixed(1)}）`}（阈值 50 ms）。`,
  );
}
say();
if (columns.sqlite?.query?.probes) {
  const { indexedStats, fullStats, plan } = columns.sqlite.query.probes;
  say('索引是否被读路径用上（同一个库文件、只读连接、50 次采样）：');
  say();
  say(`| 查询 | 返回行数 | p50 | p95 | 依据 |`);
  say('| --- | ---: | ---: | ---: | --- |');
  say(
    `| \`WHERE host_id=? AND session_id=?\` | ${indexedStats.rows} | ${num(indexedStats.p50)} | ${num(indexedStats.p95)} | ${plan.join(' / ')} |`,
  );
  say(`| \`WHERE host_id=?\`（全表） | ${fullStats.rows} | ${num(fullStats.p50)} | ${num(fullStats.p95)} | SCAN parts |`);
  say();
  say(
    `结论：\`parts_host_session\` 索引本身是好的（索引查询 p95 ${num(indexedStats.p95)} ms 拿到一个 session 的 ${indexedStats.rows} 行），` +
      `但 \`SqliteStorage.#loadSession\` 走的是 \`#scan\` → \`#select\`（\`SELECT ... FROM parts WHERE host_id=?\` 全表 + JS 过滤），` +
      `所以它测到的 ${num(loadRow(SQLITE)?.p95)} ms 是**读路径**的成本（O(全库) + 每次把 ${fullStats.rows} 行含 text 反序列化），` +
      '不是 schema 的成本。换成键控查询后这一格会掉到毫秒级——那是 `src/` 的改动，不在本轮范围内。',
  );
  say();
}

say('## 6. 口径与偏差（读结论前必须看）');
say();
say(
  '1. **fake IndexedDB 不代表浏览器**：`scripts/fake-indexeddb.mjs` 是纯 JS 替身，无真实 I/O、无跨进程序列化，`getAll()` 只做内存 `structuredClone`。' +
    '它给出的数字只能做**相对比较**，真实浏览器通常更慢（结构化克隆 + 进程间传输）。上一轮实测它的唯一索引校验每次 `put` 复制整张表，' +
    '120k 行种子写掉 4,848 s，且同机换页让同一段内存代码两行差 7.38 vs 20.7 ms —— **这一列本轮默认不跑**（`BENCH_IMPLS` 里可显式打开）。',
);
say(
  '2. `loadSession` / `count` 在 **Memory 与 SQLite 两列上都是整库读取 + JS 过滤**：Memory 是 `#scan` 扫内存数组，' +
    'SQLite 是 `SELECT ... WHERE host_id=?` 全表 + `matchesQuery`。因此两列的成本都是 O(全库行数) 而不是 O(单 session 行数)，' +
    '差别只在「读内存」还是「读 SQLite 行并反序列化」。这不是 schema 的性质，是访问路径的性质（见第 5 节的索引探针）。',
);
say(
  '3. `select` / `apply` / `fanout` 跑在 `QueryEngine` 的内存镜像上（`select` 是同步的），**与存储后端无关**；' +
    '各列都测是为了各自独立复现，不代表后端有影响。`select transcript` 每轮先 `apply` 一条仿事件把版本号顶掉，测的是"事件到达后重算"路径（缓存命中路径单列一行）。',
);
say(
  '4. `fanout` 拆成两行，这是对上一轮那个"假指标"的修正：\n' +
    '   - `fanout broadcast (20 subs, no spec change)`：20 个订阅方都带**窄 spec**（各自只看一个 session），事件落在别的 session 上时 ' +
    '`flushNotifications()` 只做 20 次版本签名比对，**没有一个订阅方走到 `select()`**——这才是「一次广播的固有开销」，1 ms 阈值对这一行才成立。\n' +
    '   - `fanout via full re-select (20x)`：保留全量重算的现状作为证据。`subscribe()` 内的回调固定调用 `select(spec)`（见 `query-engine.ts`），' +
    '20 个共享同一 spec 的订阅方每条事件要重算 20 次，**这就是「订阅方必须带窄 spec」的证据**。它的阈值不是绝对值而是比例：' +
    '`20 × p95(select transcript) × 1.5`，超出说明扇出比「20 次等价的 select」还贵。',
);
say(
  '5. `EventApplier.push` 不落盘（约定由调用方 `commitEvents`），`apply one frame` 只含校验 + 去重 + 投影，' +
    '不含写库；各列的数字因此应几乎相同。',
);
say(
  '6. `cold open`：MemoryStorage 上只反映 `open()` 的成本（无持久层），**不可与 SQLite 冷开对比**；' +
    'SQLite 的 `cold open` 是「新连接 → `open()`（建表/迁移校验 + pragma）→ 首次 `loadSession`」，用的是已经装满数据的同一个库文件。',
);
say(
  `7. 采样数：常规指标 ${SAMPLES} 次；cold open ${COLD_SAMPLES} 次；\`fanout via full re-select\` 取 ${Math.min(SAMPLES, 50)} 次（单次本身就是 20 个 select）。` +
    '全部指标为单进程、单线程、串行采样，未做 JIT 预热剔除。',
);
say(
  '8. 写入耗时里最贵的一段不是数据量，而是 slice 2c 的 `parts.identity_key` 查重：`MemoryStorage.#findPart` 每次 `put` 全表扫描 `parts`（O(n²)）；' +
    'fake IDB 的唯一索引校验同样是全表扫描（每次 `put` 复制整张表）。`SqliteStorage` 的查重是**每 500 个身份一次批量 probe**，所以它的种子是秒级。' +
    '`insert part`（单行 put）那一行仍含一次身份查询 + 一次事务提交（WAL），读的时候要知道。',
);
say(
  '9. 环境护栏：`sysctl vm.swapusage` 是**高水位**计数（页回收后不会回退），所以它只当护栏；' +
    '真正判断有没有被换页污染的是 `vm_stat` 的 `Pageouts` 增量（见第 7 节）。',
);
say();

say('## 7. 运行成本与环境护栏');
say();
say(`- 单次运行总耗时（含 tsc 构建、各列全量写入、全部采样）: **${num(totalMs / 1_000)} s**`);
say(`- 进程 RSS 峰值: **${bytes(peakRss)}**`);
const srcAfter = srcFingerprint();
say(
  `- 被测 \`src/\` 指纹: \`${srcBefore}\`（${headSha()}）` +
    (srcAfter === srcBefore ? ' · 运行期间未变化' : ` · **运行期间被改动为 \`${srcAfter}\`，本轮数字对应旧状态**`),
);
const hydrateLines = Object.values(columns)
  .map((column) => `${column.name} ${num(column.query.hydrateMs)} ms`)
  .join(' / ');
say(`- hydrate: ${hydrateLines}`);
const checkLines = Object.values(columns)
  .map(
    (column) =>
      `${column.name}: loadSession(${column.shape.sessionId}) = ${column.shape.shape.messages} msgs / ${column.shape.shape.parts} parts` +
      `（应为 ${column.shape.expected.messages} / ${column.shape.expected.parts}）`,
  )
  .join('；');
say(`- 校验：${checkLines}`);
for (const column of Object.values(columns)) {
  const { canonical, pending } = column.query.pageShape;
  say(`  - ${column.name}: transcript page = ${canonical} canonical + ${pending} pending`);
}
const swapAfter = swapUsage();
const vmAfter = vmCounters();
const pageoutDelta = vmAfter.pageouts - vmBefore.pageouts;
const pageinDelta = vmAfter.pageins - vmBefore.pageins;
const pageoutBytes = pageoutDelta * (vmAfter.pageSize || 4096);
const legit = pageoutBytes < 64 * 1024 * 1024;
say(
  `- swap（护栏，高水位）: 开跑 **${(swapBefore.ratio * 100).toFixed(1)}%**（${swapBefore.usedMb.toFixed(0)}/${swapBefore.totalMb.toFixed(0)} MB，阈值 80%）` +
    ` → 收尾 ${(swapAfter.ratio * 100).toFixed(1)}%（${swapAfter.usedMb.toFixed(0)}/${swapAfter.totalMb.toFixed(0)} MB）` +
    (swapOverGate ? ` · **超过护栏**（${swapOverride ? 'BENCH_SWAP_GATE=override 显式放行' : '按规则不应开跑'}）` : ' · 护栏内'),
);
say(
  `- 换页实测（判污染的直接证据）: Pageouts +${pageoutDelta} 页（≈${bytes(pageoutBytes)}）· Pageins +${pageinDelta} 页 → ` +
    `${legit ? '**未被换页污染**' : '**存在换页，读指标不可信**'}`,
);
say();

/* -------------------------------------------------------------- json out */

const { DatabaseSync } = await import('node:sqlite');
const meta = new DatabaseSync(':memory:');
const sqliteVersion = meta.prepare('SELECT sqlite_version() AS v').get().v;
const compileOptions = meta
  .prepare('PRAGMA compile_options')
  .all()
  .map((row) => row.compile_options);
meta.close();

const label = new Date().toISOString().replace(/[:.]/g, '-');
const envelope = {
  kind: 'bench',
  label,
  ranAt: new Date().toISOString(),
  impls: IMPLS,
  samples: { metrics: SAMPLES, coldOpen: COLD_SAMPLES, fanoutReselect: Math.min(SAMPLES, 50) },
  dataset: {
    seed: `0x${DATASET.seed.toString(16)}`,
    fingerprint: createHash('sha256')
      .update(JSON.stringify({ rows: dataset.rows, text: { ...dataset.text, buckets: undefined } }))
      .digest('hex')
      .slice(0, 16),
    rows: dataset.rows,
    text: {
      count: dataset.text.count,
      bytes: dataset.text.bytes,
      mean: Number(dataset.text.mean.toFixed(1)),
      p50: dataset.text.p50,
      p95: dataset.text.p95,
      p99: dataset.text.p99,
      max: dataset.text.max,
    },
    partsByType: dataset.partsByType,
  },
  runtime: {
    node: process.version,
    v8: process.versions.v8,
    sqlite: sqliteVersion,
    enableFts5: compileOptions.includes('ENABLE_FTS5'),
    compileOptions,
    platform: process.platform,
    arch: process.arch,
    cpu: os.cpus()[0]?.model?.trim(),
    cores: os.cpus().length,
    totalMemBytes: os.totalmem(),
  },
  environment: {
    swapBefore,
    swapAfter,
    swapGuard: SWAP_GATE,
    swapOverGuard: swapOverGate,
    swapOverride,
    pageouts: pageoutDelta,
    pageins: pageinDelta,
    pageoutBytes,
    valid: legit && srcAfter === srcBefore,
    invalidReason: [
      ...(legit ? [] : ['pageouts during the run: read numbers paid for by swap']),
      ...(srcAfter === srcBefore ? [] : [`src/ changed during the run: ${srcBefore} → ${srcAfter}`]),
    ],
  },
  src: { fingerprint: srcBefore, head: headSha() },
  totalMs: Math.round(totalMs),
  peakRssBytes: peakRss,
  thresholds: THRESHOLDS,
};

const payload = {
  envelope,
  columns: Object.fromEntries(
    Object.entries(columns).map(([key, column]) => [
      key,
      {
        metrics: rows
          .filter((row) => row.impl === column.name)
          .map((row) => ({
            metric: row.metric,
            n: row.samples,
            p50: Number(row.p50.toFixed(4)),
            p95: Number(row.p95.toFixed(4)),
            p99: Number(row.p99.toFixed(4)),
            max: Number(row.max.toFixed(4)),
            mean: Number(row.mean.toFixed(4)),
            target: row.target === null || row.target === undefined ? null : Number(row.target.toFixed(4)),
            passed: row.target === null || row.target === undefined ? null : row.p95 <= row.target,
          })),
        seed: {
          elapsedMs: Number(column.seed.elapsedMs.toFixed(1)),
          upToSeq: column.seed.upToSeq,
          stores: column.seed.stores,
        },
        totals: {
          fileBytes: column.files?.dbBytes ?? null,
          walBytes: column.files?.walBytes ?? null,
          hydrateMs: Number(column.query.hydrateMs.toFixed(1)),
          mirroredDocs: column.query.mirroredDocs,
          rows: column.counts,
          probes: column.query.probes ?? null,
        },
      },
    ]),
  ),
};

const files = writeResultFiles(label, payload, chunks.join('\n'));
say(`JSON / 报告产物（\`${path.relative(path.resolve(packageDir, '..', '..'), RESULTS_DIR)}/\`）：`);
for (const file of files) say(`- \`${path.relative(path.resolve(packageDir, '..', '..'), file)}\``);
say();
progress(`wrote ${files.length} result files under ${RESULTS_DIR}`);

rmSync(outDir, { recursive: true, force: true });
process.exitCode = envelope.environment.valid ? 0 : 2;
