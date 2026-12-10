#!/usr/bin/env node
/**
 * 首屏（冷启动）读路径的 p95 —— T588 里「首屏 p95 < 50ms」缺的那条证据。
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
 * 判据：
 *   - 采样 ≥ 100（默认 130），报 p50 / p95 / p99 / max；
 *   - **p95 < 50 ms**；超出即红。
 *
 * 这条断言必须能红，两条可复现的「红」：
 *
 *   # 1. 把预算临时压到 1ms —— 真实路径 p95 ≈ 2.5ms，应当红
 *   NINI_FIRST_PAINT_BUDGET_MS=1 node apps/web/scripts/first-paint.test.mjs
 *
 *   # 2. 在测量区间内注入 60ms 的慢读 —— p95 ≈ 62ms，应当在 50ms 下红
 *   #    （证明断言观测的是「那次读」，不是空跑/空库）
 *   NINI_FIRST_PAINT_INJECT_MS=60 node apps/web/scripts/first-paint.test.mjs
 *
 * 两个环境变量都只影响这一次运行；默认值就是生产判据（130 次 / 50 ms），
 * 改了以后报告里的数字必须一起说明。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

/** 判据：50ms。可由 `NINI_FIRST_PAINT_BUDGET_MS` 覆盖（只用于证明能红）。 */
const BUDGET_MS = Number(process.env.NINI_FIRST_PAINT_BUDGET_MS ?? 50);
/** 红证明：在测量区间里插入的忙等毫秒数（默认 0 = 不注入）。 */
const INJECT_MS = Number(process.env.NINI_FIRST_PAINT_INJECT_MS ?? 0);
/** 采样数；`≥100` 是判据的一部分（见文件头）。 */
const SAMPLES = Number(process.env.NINI_FIRST_PAINT_SAMPLES ?? 130);
/** 假 IndexedDB 那一列又慢又不是浏览器证据，默认不跑（同 bench 的 `BENCH_IMPLS`）。 */
const WITH_IDB = process.env.NINI_FIRST_PAINT_IDB === '1';

/** CI 规模数据集：40 会话 × 100 消息（每会话 240 parts）。 */
const DATASET = Object.freeze({ sessions: 40, messages: 4_000, outbox: 40, batchSize: 500 });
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

/** One sample: fresh handle → open → the single read the first screen needs. */
async function coldFirstPaint(openStorage, sessionIndex) {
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
  `${label}: n=${stats.n} p50 ${stats.p50.toFixed(2)}ms · p95 **${stats.p95.toFixed(2)}ms** · ` +
  `p99 ${stats.p99.toFixed(2)}ms · max ${stats.max.toFixed(2)}ms · mean ${stats.mean.toFixed(2)}ms`;

test('首次读（冷启动 open + loadSession）p95 < 50ms on the CI-sized dataset', async () => {
  assert.ok(
    Number.isInteger(SAMPLES) && SAMPLES >= 100,
    `the gate requires ≥100 samples, got ${SAMPLES}`,
  );
  assert.ok(
    Number.isInteger(DATASET.messages / DATASET.sessions),
    'messages must divide evenly across sessions (seed.mjs assumes it)',
  );

  /* ---------------------------------------------------------------- seed */
  const dbPath = path.join(workDir, 'client-data.db');
  const seededAt = performance.now();
  const seedStorageHandle = pkg.createNodeSqliteStorage({ path: dbPath, now });
  await seedStorageHandle.open(scope);
  const seed = await seedStorage(seedStorageHandle, { host: pkg.HOST0, ...DATASET });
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
      sessions: DATASET.sessions,
      messages: DATASET.messages,
      parts: PARTS_PER_SESSION * DATASET.sessions,
    },
    'the dataset must contain the rows the percentages are computed over',
  );

  /* ------------------------------------------------------------- measure */
  const timings = [];
  for (let i = 0; i < SAMPLES; i += 1) {
    timings.push(
      await coldFirstPaint(() => pkg.createNodeSqliteStorage({ path: dbPath, now }), i % DATASET.sessions),
    );
  }
  const stats = summarize(timings);

  console.log(
    `\n[首屏] 数据集：${JSON.stringify(counts)} · 写入 ${seedMs.toFixed(0)}ms · cursor=${seed.upToSeq}` +
      `（真实文件 ${dbPath}）`,
  );
  console.log(`[首屏] ${summaryLine('SqliteStorage（桌面/Tauri，node:sqlite）', stats)}`);
  console.log(
    `[首屏] 判据 p95 < ${BUDGET_MS}ms` +
      (INJECT_MS > 0 ? ` · 已注入 ${INJECT_MS}ms 慢读（红证明）` : '') +
      `\n`,
  );

  assert.ok(
    stats.p95 < BUDGET_MS,
    `首屏 p95 ${stats.p95.toFixed(2)}ms 未达 <${BUDGET_MS}ms ` +
      `（n=${stats.n}，p50 ${stats.p50.toFixed(2)} / p99 ${stats.p99.toFixed(2)} / max ${stats.max.toFixed(2)}）`,
  );

  /* -------------------------------------------- 假 IndexedDB：只记录，不判 */
  if (WITH_IDB) {
    const factory = createFakeIndexedDB();
    const databaseName = 'first-paint-idb';
    const openIdb = () => new pkg.IndexedDbStorage({ factory, databaseName, now });
    const idbSeed = openIdb();
    await idbSeed.open(scope);
    await seedStorage(idbSeed, { host: pkg.HOST0, ...DATASET });
    await idbSeed.close();
    const idbTimings = [];
    for (let i = 0; i < SAMPLES; i += 1) {
      idbTimings.push(await coldFirstPaint(openIdb, i % DATASET.sessions));
    }
    const idbStats = summarize(idbTimings);
    console.log(`[首屏] ${summaryLine('IndexedDbStorage（fake-indexeddb 替身）', idbStats)}`);
    console.log(
      '[首屏] 注意：fake IndexedDB 是纯 JS 替身（无真实 I/O、无进程间结构化克隆），' +
        '这一行只能做相对比较，不构成浏览器证据，所以不参与判据。\n',
    );
  }
});
