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
 *   diff fanout          p95 ≤ 1 ms      one part mutation → 20 subscribers
 *   insert part           —              put('parts', [one])
 *   cold open             —              new storage → open() → first loadSession
 *
 * Both storage implementations run: `MemoryStorage` (the ceiling — no I/O) and
 * `IndexedDbStorage` on the repo's fake IndexedDB (the floor — and, being a JS
 * double, *not* representative of a browser; see the notes in the output).
 *
 * Env overrides exist for piloting only; the acceptance run uses the defaults
 * (200 samples, 20 cold opens).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import { buildPackage, loadPackage, packageDir } from '../_build.mjs';
import { createFakeIndexedDB } from '../fake-indexeddb.mjs';
import {
  DATASET,
  HOST,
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

const rows = [];
let peakRss = 0;
const bumpRss = () => {
  const value = process.memoryUsage().rss;
  if (value > peakRss) peakRss = value;
  return value;
};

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

  return { counts, shape };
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

  // --- diff fanout: observers are not implemented in this slice, so 20
  // `subscribe()`s stand in. Each callback re-selects (no incremental diff).
  const unsubs = [];
  for (let i = 1; i <= 20; i += 1) {
    unsubs.push(
      engine.subscribe({ store: 'transcript', where: { session_id: target }, limit: i * 10 }, () => {}),
    );
  }
  let fanoutBump = 0;
  await measureAsync(
    'diff fanout (20 observers)',
    impl,
    SAMPLES,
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
    THRESHOLDS['diff fanout (20 observers)'],
  );
  for (const unsub of unsubs) unsub();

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

progress('seeding MemoryStorage…');
const memory = new MemoryStorage({ now });
await memory.open(scope);
const onStore = (name, info) => progress(`    ${name}: ${info.rows} 行 / ${info.batches} 批 / ${num(info.ms)} ms`);
const memorySeed = await seedStorage(memory, { host: HOST0, onStore, ...datasetOptions });
const memoryIdentity = memory.stats;
assertCleanIdentity('MemoryStorage', memoryIdentity);
bumpRss();
seedReport('MemoryStorage', memorySeed);
memLine('after MemoryStorage seed');
const memoryView = memory.for(HOST0);
const memoryCounts = {
  sessions: await memoryView.count('sessions'),
  messages: await memoryView.count('messages'),
  parts: await memoryView.count('parts'),
  outbox: await memoryView.count('outbox'),
};
progress(`MemoryStorage rows: ${JSON.stringify(memoryCounts)}`);

const memoryShape = await storageReadMetrics(
  'MemoryStorage',
  memoryView,
  async (session) => {
    const storage = new MemoryStorage({ now });
    await storage.open(scope);
    await storage.for(HOST0).loadSession(session);
  },
  memoryCounts,
);

memLine('before MemoryStorage query metrics');
const memoryQuery = await queryMetrics('MemoryStorage', memoryView);
memLine('after MemoryStorage query metrics');
await memory.close();
bumpRss();

/* ------------------------------------------------------- IndexedDbStorage */

progress('seeding IndexedDbStorage (fake IndexedDB)…');
const factory = createFakeIndexedDB();
const databaseName = 'bench-client-data-50k';
const idb = new IndexedDbStorage({ factory, databaseName, now });
await idb.open(scope);
const idbSeed = await seedStorage(idb, { host: HOST0, onStore, ...datasetOptions });
const idbIdentity = idb.stats;
assertCleanIdentity('IndexedDbStorage (fake)', idbIdentity);
bumpRss();
seedReport('IndexedDbStorage (fake)', idbSeed);
memLine('after IndexedDbStorage seed');
const idbView = idb.for(HOST0);
const idbCounts = {
  sessions: await idbView.count('sessions'),
  messages: await idbView.count('messages'),
  parts: await idbView.count('parts'),
  outbox: await idbView.count('outbox'),
};
progress(`IndexedDbStorage rows: ${JSON.stringify(idbCounts)}`);
if (JSON.stringify(idbCounts) !== JSON.stringify(memoryCounts)) {
  throw new Error(`dataset mismatch between implementations: ${JSON.stringify({ memoryCounts, idbCounts })}`);
}

const idbShape = await storageReadMetrics(
  'IndexedDbStorage (fake)',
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
const idbQuery = await queryMetrics('IndexedDbStorage (fake)', idbView);
memLine('after IndexedDbStorage query metrics');
await idb.close();
bumpRss();

/* ---------------------------------------------------------------- report */

say('## 2. 写入耗时（两种实现，同一份数据集）');
say();
for (const line of seedLines) say(line);
say(
  `parts 身份（slice 2c \`identity_key\`）：合并 ${idbIdentity.part_identity_merged_total} 行 / 降级 ${idbIdentity.part_identity_degraded_total} 行 ` +
    `(MemoryStorage ${memoryIdentity.part_identity_merged_total} / ${memoryIdentity.part_identity_degraded_total})，` +
    '必须全为 0，否则说明数据集里的 parts 会互相合并、120k 行根本不成立。',
);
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
const memoryLoad = loadRow('MemoryStorage');
const idbLoad = loadRow('IndexedDbStorage (fake)');

say('## 5. `loadSession` 5 万行结论');
say();
say(
  `- MemoryStorage（上限）: p50 ${num(memoryLoad.p50)} ms · p95 **${num(memoryLoad.p95)} ms** · p99 ${num(memoryLoad.p99)} ms · max ${num(memoryLoad.max)} ms → ` +
    `${memoryLoad.p95 <= 50 ? '达标' : '不达标'}（阈值 50 ms）。`,
);
say(
  `- IndexedDbStorage（fake 下限）: p50 ${num(idbLoad.p50)} ms · p95 **${num(idbLoad.p95)} ms** · p99 ${num(idbLoad.p99)} ms · max ${num(idbLoad.max)} ms → ` +
    `${idbLoad.p95 <= 50 ? '达标' : `不达标（×${(idbLoad.p95 / 50).toFixed(1)}）`}。`,
);
say();

say('## 6. 口径与偏差（读结论前必须看）');
say();
say(
  '1. **fake IndexedDB 不代表浏览器**：`scripts/fake-indexeddb.mjs` 是纯 JS 替身，无真实 I/O、无跨进程序列化，`getAll()` 只做内存 `structuredClone`。' +
    '它给出的数字只能做**相对比较**，真实浏览器通常更慢（结构化克隆 + 进程间传输）。',
);
say(
  '2. `loadSession` / `count` 的实现是**整库 `getAll()` + JS 过滤**（`storage-indexeddb.ts` 没有用 `host_session` 索引或 key range），' +
    '因此成本是 O(全库行数) 而不是 O(单 session 行数)。5 万行下这一点决定了结果量级。',
);
say(
  '3. `select` / `apply` / `diff fanout` 跑在 `QueryEngine` 的内存镜像上（`select` 是同步的），**与存储后端无关**；' +
    '两列之所以都测，是为了各自独立复现，不代表后端有影响。`select transcript` 每轮先 `apply` 一条仿事件把版本号顶掉，测的是"事件到达后重算"路径（缓存命中路径单列一行）。',
);
say(
  '4. `diff fanout` 用 20 个 `subscribe()` 代替尚未实现的 observer diff；回调里是完整 `select` 重算，**不是增量 diff**。' +
    '所以这一行测的是"当前实现的通知扇出成本"，不是设计设想的 diff 成本。',
);
say(
  '5. `EventApplier.push` 不落盘（约定由调用方 `commitEvents`），`apply one frame` 只含校验 + 去重 + 投影，' +
    '不含写库；两种实现的数字因此应几乎相同。',
);
say(
  '6. `cold open` 在 MemoryStorage 上是 `new MemoryStorage() → open() → loadSession()`，但内存层没有持久层，' +
    '空库上首次 `loadSession` 立即返回 `undefined`，所以该行只反映 `open()` 的成本，**不可与 IndexedDB 冷开对比**。',
);
say(
  `7. 采样数：常规指标 ${SAMPLES} 次；cold open ${COLD_SAMPLES} 次（冷启动类）。全部指标为单进程、单线程、串行采样，未做 JIT 预热剔除。`,
);
say(
  '8. 第 2 节的写入耗时里最贵的一段不是数据量，而是 slice 2c 的 `parts.identity_key` 查重：`MemoryStorage.#findPart` 每次 `put` 全表扫描 `parts`（O(n²)），' +
    'fake IndexedDB 的唯一索引校验同样是全表扫描（每次 `put` 复制整张表）。12 万 parts 因此是分钟级种子，而真实浏览器的唯一索引是 O(log n)、不会这样。' +
    '**这两点不是本 bench 要评的目标指标**，但 `insert part`（单行 put）那一行确实含一次 O(n) 查重，读的时候要知道。',
);
say(
  '9. 被测 `src/` 在运行时含 slice 2c 的未提交改动（`parts.identity_key` / `select parts` 游标），且当时有另一个会话在并发编辑；' +
    '第 7 节给出了代码指纹与运行前后是否变化。数字只对那个指纹成立。',
);
say();

say('## 7. 运行成本');
say();
say(`- 单次运行总耗时（含 tsc 构建、两次全量写入、全部采样）: **${num(totalMs / 1_000)} s**`);
say(`- 进程 RSS 峰值: **${bytes(peakRss)}**`);
const srcAfter = srcFingerprint();
say(
  `- 被测 \`src/\` 指纹: \`${srcBefore}\`（${headSha()}，工作树含 slice 2c 未提交改动）` +
    (srcAfter === srcBefore ? ' · 运行期间未变化' : ` · **运行期间被改动为 \`${srcAfter}\`，本轮数字对应旧状态**`),
);
say(`- hydrate: MemoryStorage ${num(memoryQuery.hydrateMs)} ms / IndexedDbStorage ${num(idbQuery.hydrateMs)} ms`);
say(
  `- 校验：loadSession(${target}) = ${memoryShape.shape.messages} msgs / ${memoryShape.shape.parts} parts；` +
    `transcript page = ${memoryQuery.pageShape.canonical} canonical + ${memoryQuery.pageShape.pending} pending`,
);
say();

rmSync(outDir, { recursive: true, force: true });
process.exitCode = 0;
