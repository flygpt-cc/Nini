#!/usr/bin/env node
/**
 * 首屏（冷启动）读路径的 p50 与 p95 —— T588「首屏 p95 < 50ms」那条判据，
 * T1203 之后主判据换成中位数（理由见下面「判据」一节）。
 *
 *   node apps/web/scripts/first-paint.test.mjs
 *
 * 定义（唯一口径，别处引用请照抄）：
 *
 *   首屏 = **冷启动**：`new <storage>() → open(scope) → for(HOST0).loadSession(一个会话)`。
 *   一个样本 = 一个全新句柄（open 含建表/pragma/迁移校验）加一次本地读，
 *   **不含网络**（这条路径没有任何网络调用，见 `offline-read.test.mjs`）。
 *
 *   「渲染」不在本测试里：CI 没有浏览器，而渲染之前必须先有的 I/O 就是这一次
 *   本地读；React 组装是纯内存操作，量级与这次读不同，不能混进同一个 p95。
 *
 * 为什么用 `SqliteStorage` 而不是以前的 MemoryStorage：
 *   - `MemoryStorage` 的 `open()` 是空操作，测出来的「首屏」只是 JS 函数调用
 *     （bench 的 `cold open` 在 memory 上是 0.004 ms），不能代表任何产品形态；
 *   - `SqliteStorage` 是桌面/Tauri 的真实后端（`node:sqlite` 打在**真实文件**上），
 *     也是 CI 里唯一能测到真实 I/O + 序列化的实现。
 *
 * 数据集（CI 规模，不是 344k，也不是 bench 的 50k）：
 *   40 sessions × 100 messages = 4,000 messages / 9,600 parts（每会话 100 条
 *   消息 / 240 个 part，和 bench 的 250/600 是同一个量级，只是缩小到秒级）。
 *
 * ---------------------------------------------------------------------------
 * 判据（T1203 改过一次，改的理由与被否掉的写法都在下面）
 * ---------------------------------------------------------------------------
 *
 * 原来的判据是单条 `p95 < 50ms`。它在一个**并行**的 workspace 跑批里会假红：
 * 同 commit 同一台 CI，`@nini/mobile` 与 `@nini/client-data` 正在并行跑，
 * 量到 `p50 4.50 / p95 75.76 / p99 170.17 / max 206.92` —— p50 比预算低 11 倍，
 * p95 是中位数的 17 倍。**中位数是产品，尾数是邻居**：
 *
 *   - 抢占（别的包在抢核 / GC / fsync）只会**随机挑几个样本**拉长，落点是尾；
 *     它不动中位数 —— 实测本机 `load 64` 时 p50 仍是 2.44ms（安静时 2.42ms）；
 *   - 真回归（多一次查询、**丢了索引/plan**）会把**每一个样本**一起推高，
 *     中位数和尾数一起移 —— 实测把 `pushdown` 默认值翻成 `false`（结果不变，
 *     只是退化成「读整个 host 分区再在 JS 里过滤」）后是
 *     `p50 62.85 / p95 78.61`（load 18）与 `p50 199.21 / p95 259.17`（load 134），
 *     p95/p50 只有 1.25–1.3。
 *
 * 所以判据是 **三把尺子，各管一件事**（T1213 改掉了绝对中位数预算）：
 *
 *   1. **p50 < 产品上限 50ms** —— 产品 SLO（`NINI_FIRST_PAINT_BUDGET_MS`，
 *      默认 50；只允许用来证明判据能红，**禁止调大换绿**）。
 *   2. **同一次运行内「大数据集 p50 / 小数据集 p50」< 2.0** —— 主回归判据。
 *      T1203 的绝对预算 `基线 4.5ms × 4 = 18ms` 把「这台机器当时多快」写死了：
 *      更快的机器上晚红/不红，慢 4 倍的 runner 上假红。数据集规模不同，抢占
 *      对两边近似同比例（比值抵消机器快慢），但真回归（丢了 SQL 下推 / 多一次
 *      全分区扫描）只随大数据集增长：实测 `pushdown=false` 时 large/small
 *      p50 比值 ≈ 3.85，正常 ≈ 0.7–1.1（load 300 下同样成立）。
 *      小数据集 = 8 会话 × 100 消息（800 条），大数据集 = 40 × 100（4000 条）；
 *      两次测量在同一进程内交错采样，预热与稳定态断言仍然生效。
 *   3. **p95 < 尾部上限 300ms** —— 只抓「某次读慢到能用肉眼看见」这一类
 *      （锁、一次性全表扫描、某个会话数据形状异常）。它**故意给到 300ms**：
 *      在并行跑批下 CI 实测 p95 是 75.76ms，且独占测量受宿主其他负载影响
 *      （T1213 本机 5 次独占 p95 19–36ms，未稳定 ≤30ms），所以**不**收回 100ms。
 *
 * 明确**不接受**的改法（都等于拿预算换绿）：
 *   - 把 50 改成 200 而不给灵敏度证据；
 *   - 把 p95 的样本「剔除离群值」再算 —— 那会把抢占和真回归一起剔掉。
 *     这里**不剔除任何样本**，尾数的余量就是给抢占的。
 *
 * 预热与稳定态（不是可选项，是这条判据能用的前提）：
 *   - 丢前 10 个样本（默认），并要求丢掉之后仍有 ≥100 个；
 *   - **断言测量进入了稳定态**：后半段 p50 与前半段 p50 相差不超过 3 倍，
 *     否则 exit（报错写着「测量未收敛」，不静默地拿一个还在爬坡的数去判）。
 *   - 丢弃的预热窗口本身**打印出来**（`预热 …`），不藏。
 *
 * 两个百分位定义与 bench 一致（`scripts/bench/report.mjs`，`ceil(p*n)-1`），
 * 所以这里的数和 bench 的数可以直接比。
 *
 * 这条断言必须能红，五条可复现的「红」（都用环境变量，默认值就是判据）：
 *
 *   # 1. 产品上限压到 1ms —— 真实路径 p50 ≈ 2.5–10ms，应当红
 *   NINI_FIRST_PAINT_BUDGET_MS=1 node apps/web/scripts/first-paint.test.mjs
 *
 *   # 2. 在测量区间内注入 60ms 的慢读 —— p50/p95 各 +60ms，产品上限红
 *   #    （证明断言观测的是「那次读」，不是空跑/空库）
 *   NINI_FIRST_PAINT_INJECT_MS=60 node apps/web/scripts/first-paint.test.mjs
 *
 *   # 3. 真回归（T1203 用过的手法）：读路径无 SQL 下推（每个 equals 都退化成
 *   #    读整个 host 分区再在 JS 里过滤，结果完全一致）。ratio 判据红。
 *   NINI_FIRST_PAINT_PUSHDOWN=0 node apps/web/scripts/first-paint.test.mjs
 *
 *   # 4. 尾部污染（= CI 上真正发生的事）：只把每 10 个样本里的 1 个拉长 350ms，
 *   #    中位数不动，尾数被抬到 ~350ms —— p95 尾部上限红，p50 判据绿。
 *   NINI_FIRST_PAINT_STALL_MS=350 NINI_FIRST_PAINT_STALL_EVERY=10 \
 *     node apps/web/scripts/first-paint.test.mjs
 *
 *   # 5. T1213「快机器」对照：数据集整体除以 8（5 会话 / 1 会话），pushdown=false
 *   #    的绝对 p50 会降到旧 18ms 预算以下（绝对判据误判绿），但 large/small
 *   #    比值仍然是 ~3–4（比值判据照样红）：
 *   NINI_FIRST_PAINT_DATASET_DIVISOR=8 NINI_FIRST_PAINT_PUSHDOWN=0 \
 *     node apps/web/scripts/first-paint.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { installWatchdog } from '../../../packages/nini-client-data/scripts/_watchdog.mjs';
import {
  buildPackageWithSqlite,
  loadSqlitePackage,
} from '../../../packages/nini-client-data/scripts/_build-sqlite.mjs';
import { createFakeIndexedDB } from '../../../packages/nini-client-data/scripts/fake-indexeddb.mjs';
import {
  partsForMessage,
  seedStorage,
  sessionId,
} from '../../../packages/nini-client-data/scripts/bench/seed.mjs';

installWatchdog();

/**
 * 产品上限：首屏这一次读必须 < 50ms。`NINI_FIRST_PAINT_BUDGET_MS` 只用于
 * 证明「这条判据能红」（压到 1ms），**不允许**用它把预算调大来换绿。
 */
const PRODUCT_BUDGET_MS = Number(process.env.NINI_FIRST_PAINT_BUDGET_MS ?? 50);

/**
 * T1213: the old machine-calibrated absolute budget
 * (`BASELINE_P50_MS 4.5 × P50_FACTOR 4 = 18ms`) is gone — it encoded how fast
 * the box happened to be (4× slower runner = false red, faster box = late/no
 * red).  The relative criterion below compares two dataset sizes measured in
 * the same run; the ratio cancels machine speed.  `PRODUCT_BUDGET_MS` (50ms)
 * stays as the product cap and is NOT allowed to be raised to buy green.
 */
const RATIO_LIMIT = Number(process.env.NINI_FIRST_PAINT_RATIO_LIMIT ?? 2.0);
/** 红证明：无 SQL 下推（`pushdown: false`）—— 真回归手法（T1203）。 */
const PUSHDOWN = process.env.NINI_FIRST_PAINT_PUSHDOWN === '0' ? false : undefined;
/**
 * T1213 快机器对照：把两个数据集整体除以 N（只允许能整除 40/8 的数）。
 * 用来证明「更快的环境里绝对判据会误判绿，比值判据不会」。
 */
const DATASET_DIVISOR = Number(process.env.NINI_FIRST_PAINT_DATASET_DIVISOR ?? 1);

/**
 * 尾部上限（p95）。**不是产品 SLO**，只抓「某次读慢到能看见」。
 * CI 并行跑批实测 75.76ms，这里给 4 倍余量：抢占的落点在尾，尾数必须留余量。
 * T1213 实测：本机独占 5 次运行 p95 19–36ms（宿主 load 200–300 时），无法证明
 * 100ms 有稳定余量，所以保持 300ms 不收回。
 */
const TAIL_BUDGET_MS = Number(process.env.NINI_FIRST_PAINT_TAIL_MS ?? 300);

/** 丢掉的预热样本数（见文件头「预热与稳定态」）。 */
const WARMUP = Number(process.env.NINI_FIRST_PAINT_WARMUP ?? 10);
/** 红证明：在测量区间里插入的忙等毫秒数（默认 0 = 不注入）。 */
const INJECT_MS = Number(process.env.NINI_FIRST_PAINT_INJECT_MS ?? 0);
/**
 * 红证明（尾部污染）：每 `STALL_EVERY` 个样本再额外多花 `STALL_MS`。
 *
 * 它模拟的是**抢占**的形状（随机几个样本被拉长），不是产品路径。用途只有一个：
 * 证明「尾数被拉长时中位数不动」—— 旧判据（`p95 < 50`）在这种情形下会红，
 * 而这正是 CI 上发生的事（p50 4.50 / p95 75.76）。默认 0 = 不注入。
 *
 *   NINI_FIRST_PAINT_STALL_MS=70 NINI_FIRST_PAINT_STALL_EVERY=10 \
 *     node apps/web/scripts/first-paint.test.mjs
 */
const STALL_MS = Number(process.env.NINI_FIRST_PAINT_STALL_MS ?? 0);
const STALL_EVERY = Number(process.env.NINI_FIRST_PAINT_STALL_EVERY ?? 10);
/** 采样数；`≥100` 是判据的一部分（见文件头）。 */
const SAMPLES = Number(process.env.NINI_FIRST_PAINT_SAMPLES ?? 130);
/** 假 IndexedDB 那一列又慢又不是浏览器证据，默认不跑（同 bench 的 `BENCH_IMPLS`）。 */
const WITH_IDB = process.env.NINI_FIRST_PAINT_IDB === '1';
/** 稳定态：前后半段中位数允许的倍差。超过即判定「没收敛」，exit。 */
const STEADY_TOLERANCE = 3;
/** 诊断窗口数：p95 按窗口切开打印，用来看「尾数是局部被抢还是整体变慢」。 */
const WINDOWS = 5;

/** CI 规模数据集：40 会话 × 100 消息（每会话 240 parts）。 */
const DATASET = Object.freeze({ sessions: 40, messages: 4_000, outbox: 40, batchSize: 500 });
/** T1213 对照小数据集：8 会话 × 100 消息（大数据集的 1/5）。 */
const SMALL_DATASET = Object.freeze({ sessions: 8, messages: 800, outbox: 8, batchSize: 500 });
function scaledDataset(base) {
  return Object.freeze({
    ...base,
    sessions: base.sessions / DATASET_DIVISOR,
    messages: base.messages / DATASET_DIVISOR,
    outbox: base.outbox / DATASET_DIVISOR,
  });
}
const LARGE = scaledDataset(DATASET);
const SMALL = scaledDataset(SMALL_DATASET);
const LARGE_LABEL = 'large 40×100';
const SMALL_LABEL = 'small 8×100';
const MESSAGES_PER_SESSION = DATASET.messages / DATASET.sessions;
/**
 * Parts per session, from the seed's own plan (`partsForMessage`: 1 text, a
 * reasoning part on 2 of 5 messages, 2 tool parts on every even message). The
 * plan repeats every 10 message indices and a session starts on a multiple of
 * 100, so every session has the same 240 parts.
 */
const PARTS_PER_SESSION = Array.from({ length: MESSAGES_PER_SESSION }, (_, index) =>
  partsForMessage(index),
).reduce((total, parts) => total + parts.length, 0);

const NOW = '2026-12-10T00:00:00.000Z';
const now = () => NOW;
const scope = { server_id: 'srv_first_paint', user_id: 'web', account_key: 'firstpaint' };

/**
 * Percentile, exactly the bench's definition (`scripts/bench/report.mjs` uses
 * `ceil(p*n)-1`) so a number here and a number there mean the same thing.
 */
function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    n: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: sorted[sorted.length - 1],
    mean: sum / sorted.length,
  };
}

/** p95 of each of `count` contiguous windows — diagnostic only, never a gate. */
function windowP95(samples, count) {
  const size = Math.floor(samples.length / count);
  const windows = [];
  for (let index = 0; index < count; index += 1) {
    const slice = samples.slice(index * size, (index + 1) * size);
    if (slice.length > 0) windows.push(summarize(slice).p95);
  }
  return windows;
}

/** One sample: fresh handle → open → the single read the first screen needs. */
async function coldFirstPaint(openStorage, sessionIndex, stallMs = 0) {
  const started = performance.now();
  const storage = openStorage();
  await storage.open(scope);
  const bundle = await storage.for(pkg.HOST0).loadSession(sessionId(sessionIndex));
  await storage.close();
  // Prove the measurement covers a **real** read: an empty/failed bundle would
  // otherwise be fast and green, which is the failure mode this gate exists for.
  assert.ok(bundle, 'the measured read returned no bundle');
  assert.equal(bundle.messages.length, MESSAGES_PER_SESSION);
  assert.equal(bundle.parts.length, PARTS_PER_SESSION);
  if (INJECT_MS > 0) {
    // A deliberately slow "read" — only to prove the assertion observes this
    // measured region (see the header's red #2). It sits **inside** the timed
    // window, which is the whole point.
    const until = performance.now() + INJECT_MS;
    while (performance.now() < until);
  }
  if (stallMs > 0) {
    // Tail-only contamination (see `STALL_MS`): a few samples get long, the
    // median does not move. Inside the timed window on purpose.
    const until = performance.now() + stallMs;
    while (performance.now() < until);
  }
  return performance.now() - started;
}

const buildDir = buildPackageWithSqlite();
const pkg = await loadSqlitePackage(buildDir);
const workDir = mkdtempSync(path.join(os.tmpdir(), 'nini-first-paint-'));

test.after(() => {
  rmSync(workDir, { recursive: true, force: true });
  rmSync(buildDir, { recursive: true, force: true });
});

const summaryLine = (label, stats) =>
  `${label}: n=${stats.n} p50 ${stats.p50.toFixed(2)}ms · p95 ${stats.p95.toFixed(2)}ms · ` +
  `p99 ${stats.p99.toFixed(2)}ms · max ${stats.max.toFixed(2)}ms · mean ${stats.mean.toFixed(2)}ms`;

/**
 * T1213: production path uses `createNodeSqliteStorage`; `NINI_FIRST_PAINT_PUSHDOWN=0`
 * builds the same `SqliteStorage` with `pushdown: false` (red proof — the real
 * regression shape, results identical, only the read path degrades).
 */
function openStorageFor(dbPath) {
  if (PUSHDOWN === undefined) return pkg.createNodeSqliteStorage({ path: dbPath, now });
  const executor = new pkg.NodeSqlExecutor({ path: dbPath });
  return new pkg.SqliteStorage({
    executor,
    now,
    pushdown: PUSHDOWN,
    onClose: () => executor.close(),
  });
}

test('首次读（冷启动 open + loadSession）：p50 < 产品上限、large/small 比值 < 2、p95 < 尾部上限', async () => {
  assert.ok(
    Number.isInteger(SAMPLES) && SAMPLES >= 100,
    `the gate requires ≥100 samples, got ${SAMPLES}`,
  );
  assert.ok(
    Number.isInteger(WARMUP) && WARMUP >= 0 && SAMPLES - WARMUP >= 100,
    `warmup must leave ≥100 measured samples: SAMPLES=${SAMPLES} WARMUP=${WARMUP}`,
  );
  assert.ok(
    Number.isInteger(MESSAGES_PER_SESSION) && Number.isInteger(PARTS_PER_SESSION),
    'messages must divide evenly across sessions (seed.mjs assumes it)',
  );
  assert.ok(
    Number.isInteger(DATASET_DIVISOR) &&
      DATASET_DIVISOR >= 1 &&
      Number.isInteger(DATASET.sessions / DATASET_DIVISOR) &&
      DATASET.sessions / DATASET_DIVISOR >= 1 &&
      Number.isInteger(SMALL_DATASET.sessions / DATASET_DIVISOR) &&
      SMALL_DATASET.sessions / DATASET_DIVISOR >= 1,
    `DATASET_DIVISOR must divide both datasets evenly: ${DATASET_DIVISOR}`,
  );

  async function measureDataset(label, dataset, dbPath) {
    /* ------------------------------------------------------------ seed */
    const seededAt = performance.now();
    const seedStorageHandle = openStorageFor(dbPath);
    await seedStorageHandle.open(scope);
    const seed = await seedStorage(seedStorageHandle, { host: pkg.HOST0, ...dataset });
    const view = seedStorageHandle.for(pkg.HOST0);
    const counts = {
      sessions: await view.count('sessions'),
      messages: await view.count('messages'),
      parts: await view.count('parts'),
    };
    await seedStorageHandle.close();
    const seedMs = performance.now() - seededAt;

    assert.deepEqual(
      counts,
      {
        sessions: dataset.sessions,
        messages: dataset.messages,
        parts: PARTS_PER_SESSION * dataset.sessions,
      },
      `${label}: the dataset must contain the rows the percentages are computed over`,
    );

    /* --------------------------------------------------------- measure */
    const timings = [];
    for (let i = 0; i < SAMPLES; i += 1) {
      const stallMs = STALL_MS > 0 && STALL_EVERY > 0 && (i + 1) % STALL_EVERY === 0 ? STALL_MS : 0;
      timings.push(
        await coldFirstPaint(() => openStorageFor(dbPath), i % dataset.sessions, stallMs),
      );
    }

    /* --------------------------------------------- warmup → steady state */
    const warmupStats = summarize(timings.slice(0, WARMUP));
    const measured = timings.slice(WARMUP);
    const stats = summarize(measured);
    const half = Math.floor(measured.length / 2);
    const firstHalf = summarize(measured.slice(0, half));
    const secondHalf = summarize(measured.slice(half));
    const drift = Math.max(firstHalf.p50, secondHalf.p50) / Math.min(firstHalf.p50, secondHalf.p50);
    const windows = windowP95(measured, WINDOWS);
    const tailRatio = stats.p95 / stats.p50;

    console.log(
      `\n[首屏][${label}] 数据集：${JSON.stringify(counts)} · 写入 ${seedMs.toFixed(0)}ms · cursor=${seed.upToSeq}` +
        `（真实文件 ${dbPath}）`,
    );
    console.log(
      `[首屏][${label}] 预热：丢前 ${WARMUP}/${SAMPLES} 个样本 · p50 ${warmupStats.p50.toFixed(2)}ms · ` +
        `p95 ${warmupStats.p95.toFixed(2)}ms · max ${warmupStats.max.toFixed(2)}ms`,
    );
    console.log(
      `[首屏][${label}] ${summaryLine('SqliteStorage（桌面/Tauri，node:sqlite）', stats)}`,
    );
    console.log(
      `[首屏][${label}] 形状：p95/p50 ${tailRatio.toFixed(2)}× · 窗口（${WINDOWS} × ~${Math.floor(measured.length / WINDOWS)}）` +
        ` p95 ${windows.map((value) => value.toFixed(1)).join(' / ')} ms · ` +
        `稳定态 前半 ${firstHalf.p50.toFixed(2)} / 后半 ${secondHalf.p50.toFixed(2)}（差 ${drift.toFixed(2)}×）`,
    );
    return {
      counts,
      seed,
      seedMs,
      warmupStats,
      measured,
      stats,
      firstHalf,
      secondHalf,
      drift,
      windows,
      tailRatio,
    };
  }

  const largeResult = await measureDataset(
    LARGE_LABEL,
    LARGE,
    path.join(workDir, 'client-data-large.db'),
  );
  const smallResult = await measureDataset(
    SMALL_LABEL,
    SMALL,
    path.join(workDir, 'client-data-small.db'),
  );
  const results = { large: largeResult, small: smallResult };
  const ratio = results.large.stats.p50 / results.small.stats.p50;

  console.log(
    `[首屏] 判据：p50 < 产品上限 ${PRODUCT_BUDGET_MS}ms` +
      ` · large/small p50 比值 ${ratio.toFixed(2)} < ${RATIO_LIMIT}` +
      `（${results.large.stats.p50.toFixed(2)}ms / ${results.small.stats.p50.toFixed(2)}ms）` +
      ` · p95 < ${TAIL_BUDGET_MS}ms（尾部上限，非 SLO）` +
      (PUSHDOWN === false ? ' · pushdown=false（红证明）' : '') +
      (INJECT_MS > 0 ? ` · 已注入 ${INJECT_MS}ms 慢读（红证明）` : '') +
      (STALL_MS > 0
        ? ` · 已注入尾部抖动 ${STALL_MS}ms × ~${Math.floor(SAMPLES / STALL_EVERY)} 个样本（红证明）`
        : '') +
      (DATASET_DIVISOR !== 1 ? ` · 数据集 ÷${DATASET_DIVISOR}（快机器对照）` : '') +
      `\n`,
  );

  for (const [label, result] of Object.entries(results)) {
    const { stats, firstHalf, secondHalf, drift } = result;

    /* ------------------------------------------------------- 稳定态断言 */
    // 没收敛就 exit：一个还在爬坡（或自身在退化）的测量，判绿判红都不算数。
    assert.ok(
      drift <= STEADY_TOLERANCE,
      `${label}: 测量未收敛：前半段 p50 ${firstHalf.p50.toFixed(2)}ms / 后半段 ${secondHalf.p50.toFixed(2)}ms ` +
        `（差 ${drift.toFixed(2)}× > ${STEADY_TOLERANCE}×）。这不是产品结论，是这台机器/这个进程` +
        '在跑批里不稳定 —— 先看 load，再看是不是有别的包在并行抢占。',
    );

    /* ------------------------------------------------------- 产品上限 */
    assert.ok(
      stats.p50 < PRODUCT_BUDGET_MS,
      `${label}: 首屏中位数 p50 ${stats.p50.toFixed(2)}ms 未达 <${PRODUCT_BUDGET_MS}ms 产品上限` +
        `（n=${stats.n}，p95 ${stats.p95.toFixed(2)} / p99 ${stats.p99.toFixed(2)} / max ${stats.max.toFixed(2)}）。` +
        '这条是产品 SLO，不是按机器重标的基线。',
    );

    /* -------------------------------------------------------- 尾部判据 */
    assert.ok(
      stats.p95 < TAIL_BUDGET_MS,
      `${label}: 首屏 p95 ${stats.p95.toFixed(2)}ms 未达 <${TAIL_BUDGET_MS}ms（n=${stats.n}，` +
        `p50 ${stats.p50.toFixed(2)} / p99 ${stats.p99.toFixed(2)} / max ${stats.max.toFixed(2)}）。` +
        '中位数正常而 p95 越过上限说明「有一部分读特别慢」（锁/一次性全表扫描/某个会话形状异常），' +
        '不是普通抢占 —— 普通抢占在这个预算下有 4 倍余量。',
    );
  }

  /* ------------------------------------------------------ 相对回归判据 */
  // 同一次运行内 large / small 两个数据集比较：机器快慢、当前负载近似抵消，
  // 真回归（丢了 SQL 下推 / 多一次全分区扫描）只把大数据集推高。
  assert.ok(
    ratio < RATIO_LIMIT,
    `首屏 large/small p50 比值 ${ratio.toFixed(2)} 未达 <${RATIO_LIMIT.toFixed(2)}` +
      `（large ${results.large.stats.p50.toFixed(2)}ms / small ${results.small.stats.p50.toFixed(2)}ms，` +
      `n=${results.large.stats.n}/${results.small.stats.n}）。` +
      '数据集规模不同，抢占近似同比例抵消；比值随大数据集增长基本等于读路径真的退化了：' +
      '检查是不是丢了 SQL 下推（`pushdown`）、多了查询、或索引/plan 变了。',
  );

  /* ---------------------------------------------- 窗口与形状：只打印，不判 */
  // 窗口 p95 与 p95/p50 是给人看的诊断：抢占的尾数是**局部**的（某些窗口高、
  // 某些窗口干净），真回归是**整体**的（每个窗口一起高，且 p95/p50 接近 1）。
  // 把它们写成断言就又要回到「拿预算换绿」，所以只打印。

  /* -------------------------------------------- 假 IndexedDB：只记录，不判 */
  if (WITH_IDB) {
    const factory = createFakeIndexedDB();
    const databaseName = 'first-paint-idb';
    const openIdb = () => new pkg.IndexedDbStorage({ factory, databaseName, now });
    const dbPathIdb = path.join(workDir, 'client-data-idb');
    const idbSeed = openIdb();
    await idbSeed.open(scope);
    await seedStorage(idbSeed, { host: pkg.HOST0, ...LARGE });
    await idbSeed.close();
    const idbTimings = [];
    for (let i = 0; i < SAMPLES; i += 1) {
      idbTimings.push(await coldFirstPaint(openIdb, i % LARGE.sessions));
    }
    const idbStats = summarize(idbTimings.slice(WARMUP));
    console.log(
      `[首屏] ${summaryLine(`IndexedDbStorage（fake-indexeddb 替身，${dbPathIdb}）`, idbStats)}`,
    );
    console.log(
      '[首屏] 注意：fake IndexedDB 是纯 JS 替身（无真实 I/O、无进程间结构化克隆），' +
        '这一行只能做相对比较，不构成浏览器证据，所以不参与判据。\n',
    );
  }
});
